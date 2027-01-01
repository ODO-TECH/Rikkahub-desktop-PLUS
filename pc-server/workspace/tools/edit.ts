import { constants } from 'node:fs';
import { access as fsAccess, mkdir as fsMkdir, readFile as fsReadFile, rename as fsRename, unlink as fsUnlink, writeFile as fsWriteFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { detectLineEnding, generateDiffString, generateUnifiedPatch, restoreLineEndings, stripBom } from './edit-diff';
import { withFileMutationQueues } from './file-mutation-queue';
import { resolveToCwd } from './path-utils';
import { applyHashlinePatch, computeHashlineTag, forgetHashlineSnapshot, getHashlineSnapshot, HashlineError, parseHashlinePatch, recordHashlineSnapshot, snapshotMatchesText, type HashlineApplyContext, type HashlineFileOp } from '../ops/hashline';
import type { WorkspaceToolDefinition } from './types';

export interface EditToolInput { input: string; expectedRevision?: string; dryRun?: boolean }
export interface EditToolDetails { diff: string; patch: string; firstChangedLine?: number; hashlineTag?: string; changedFiles?: string[] }

export interface EditOperations {
  readFile: (absolutePath: string) => Promise<Buffer>;
  writeFile: (absolutePath: string, content: string) => Promise<void>;
  access: (absolutePath: string) => Promise<void>;
  removeFile?: (absolutePath: string) => Promise<void>;
  moveFile?: (sourcePath: string, destinationPath: string) => Promise<void>;
}
const defaultEditOperations: EditOperations = {
  readFile: (path) => fsReadFile(path),
  writeFile: (path, content) => fsWriteFile(path, content, 'utf-8'),
  access: (path) => fsAccess(path, constants.R_OK | constants.W_OK),
  removeFile: (path) => fsUnlink(path),
  moveFile: async (source, destination) => {
    await fsMkdir(dirname(destination), { recursive: true });
    await fsRename(source, destination);
  },
};
export interface EditToolOptions { operations?: EditOperations }

const EDIT_SCHEMA = {
  type: 'object',
  properties: {
    input: {
      type: 'string',
      description: 'OMP Hashline patch. Existing files must use [PATH#TAG] and PUT/CUT operations. Syntax blocks use N* or >N*; REM deletes a file and MV moves it after edits.',
    },
  },
  required: ['input'],
} as const;

export function prepareEditArguments(input: unknown): EditToolInput {
  if (input && typeof input === 'object' && typeof (input as Record<string, unknown>).input === 'string') {
    const args = input as Record<string, unknown>;
    return { input: args.input as string, ...(typeof args.expectedRevision === 'string' ? { expectedRevision: args.expectedRevision } : {}), ...(args.dryRun === true ? { dryRun: true } : {}) };
  }
  throw new HashlineError('hashline_required', 'edit requires a Hashline input string; oldText/newText and legacy edits are disabled.');
}

function renderHashlineSnapshot(path: string, tag: string, text: string): string {
  return `[${path}#${tag}]\n` + text.split('\n').map((line, index) => `${index + 1}:${line}`).join('\n');
}

function pathKey(path: string): string {
  return process.platform === 'win32' ? path.toLowerCase() : path;
}

function errorDetail(error: unknown): string {
  if (error instanceof Error) {
    const code = 'code' in error ? `Error code: ${(error as Error & { code?: string }).code}` : '';
    return code || error.message;
  }
  return String(error);
}

function isNotFoundError(error: unknown): boolean {
  if (error && typeof error === 'object' && 'code' in error && ((error as { code?: string }).code === 'ENOENT' || (error as { code?: string }).code === 'ENOTDIR')) return true;
  const message = error instanceof Error ? error.message : String(error);
  return /\b(?:ENOENT|ENOTDIR)\b|no such file/i.test(message);
}

interface EditTarget { section: ReturnType<typeof parseHashlinePatch>[number]; absolutePath: string; destinationPath?: string; displayDestination?: string }
interface PreparedEdit extends EditTarget {
  rawContent: string;
  snapshot: ReturnType<typeof getHashlineSnapshot>;
  applied: ReturnType<typeof applyHashlinePatch>;
  finalContent: string;
  destinationExisted: boolean;
  rawDestination?: string;
}

export function createEditTool(cwd: string, options?: EditToolOptions): WorkspaceToolDefinition<EditToolInput, EditToolDetails | undefined> {
  const ops = options?.operations ?? defaultEditOperations;
  return {
    name: 'edit',
    description: 'Apply an OMP Hashline patch to existing files. Start each file with [PATH#TAG] from the latest read. Use PUT/CUT with original line numbers, N* for syntax blocks, REM to delete and MV DEST to move after editing; do not use oldText/newText or fuzzy replacements.',
    parameters: EDIT_SCHEMA as unknown as Record<string, unknown>,
    async execute(rawInput, signal?) {
      const input = prepareEditArguments(rawInput);
      const sections = parseHashlinePatch(input.input);
      const targets: EditTarget[] = [];
      const sourceKeys = new Set<string>();
      for (const section of sections) {
        const absolutePath = resolveToCwd(section.path, cwd);
        const key = pathKey(absolutePath);
        if (sourceKeys.has(key)) throw new HashlineError('hashline_duplicate_path', `The patch contains the file ${section.path} more than once.`);
        sourceKeys.add(key);
        const target: EditTarget = { section, absolutePath };
        if (section.fileOp?.kind === 'move') {
          const destinationPath = resolveToCwd(section.fileOp.destination, cwd);
          if (pathKey(destinationPath) === key) throw new HashlineError('hashline_invalid_operation', `MV destination must differ from the source path: ${section.path}.`);
          target.destinationPath = destinationPath;
          target.displayDestination = section.fileOp.destination;
        }
        targets.push(target);
      }
      const destinationKeys = new Map<string, string>();
      for (const target of targets) {
        if (!target.destinationPath) continue;
        const destinationKey = pathKey(target.destinationPath);
        if (sourceKeys.has(destinationKey)) throw new HashlineError('hashline_duplicate_path', `MV destination ${target.displayDestination} conflicts with a file in the same patch.`);
        const previous = destinationKeys.get(destinationKey);
        if (previous) throw new HashlineError('hashline_duplicate_path', `MV destination ${target.displayDestination} is also the destination of ${previous}.`);
        destinationKeys.set(destinationKey, target.section.path);
      }
      const lockPaths = targets.flatMap((target) => target.destinationPath ? [target.absolutePath, target.destinationPath] : [target.absolutePath]);
      return withFileMutationQueues(lockPaths, async () => {
        if (signal?.aborted) throw new Error('Operation aborted');
        const applyContext: HashlineApplyContext = { registers: new Map() };
        const prepared: PreparedEdit[] = [];
        // Phase 1: validate every section and compute every result in memory. Nothing is written yet.
        for (const target of targets) {
          if (signal?.aborted) throw new Error('Operation aborted');
          const fileOp = target.section.fileOp;
          if (fileOp?.kind === 'remove' && !ops.removeFile) throw new HashlineError('hashline_unsupported_operation', 'This workspace does not support file removal for REM.');
          if (fileOp?.kind === 'move' && !ops.moveFile) throw new HashlineError('hashline_unsupported_operation', 'This workspace does not support file moves for MV.');
          try { await ops.access(target.absolutePath); } catch (error: unknown) {
            throw new HashlineError('hashline_file_unavailable', `Could not edit file: ${target.section.path}. ${errorDetail(error)}.`);
          }
          const buffer = await ops.readFile(target.absolutePath);
          if (signal?.aborted) throw new Error('Operation aborted');
          const rawContent = buffer.toString('utf-8');
          const snapshot = getHashlineSnapshot(target.absolutePath, target.section.tag);
          if (!snapshotMatchesText(snapshot, rawContent)) throw new HashlineError('hashline_stale_snapshot', `The file ${target.section.path} changed after the latest read. Re-read it before editing.`);
          const applied = applyHashlinePatch(snapshot, target.section, applyContext);
          let destinationExisted = false;
          let rawDestination: string | undefined;
          if (fileOp?.kind === 'move' && target.destinationPath) {
            try {
              await ops.access(target.destinationPath);
              destinationExisted = true;
            } catch (error: unknown) {
              if (!isNotFoundError(error)) throw new HashlineError('hashline_file_unavailable', `Could not access MV destination: ${target.displayDestination}. ${errorDetail(error)}.`);
            }
            if (destinationExisted) {
              try {
                rawDestination = (await ops.readFile(target.destinationPath)).toString('utf-8');
              } catch (error: unknown) {
                throw new HashlineError('hashline_file_unavailable', `Could not read existing MV destination: ${target.displayDestination}. ${errorDetail(error)}.`);
              }
            }
          }
          const { bom, text: contentWithoutBom } = stripBom(rawContent);
          const finalContent = fileOp?.kind === 'remove' ? '' : bom + restoreLineEndings(applied.text, detectLineEnding(contentWithoutBom));
          prepared.push({ ...target, rawContent, snapshot, applied, finalContent, destinationExisted, ...(rawDestination !== undefined ? { rawDestination } : {}) });
        }
        if (signal?.aborted) throw new Error('Operation aborted');
        // Phase 2: all sections validated; apply through operations (the edit contract may turn this into a dry run).
        // On an I/O failure, best-effort restore every mutation already performed in this batch.
        const rollbacks: Array<() => Promise<void>> = [];
        try {
          for (const entry of prepared) {
            const fileOp = entry.applied.fileOp;
            if (fileOp?.kind === 'remove') {
              const removeFile = ops.removeFile;
              if (!removeFile) throw new HashlineError('hashline_unsupported_operation', 'This workspace does not support file removal for REM.');
              await removeFile(entry.absolutePath);
              rollbacks.push(async () => { await ops.writeFile(entry.absolutePath, entry.rawContent); });
            } else if (fileOp?.kind === 'move') {
              const moveFile = ops.moveFile; const destinationPath = entry.destinationPath;
              if (!moveFile || !destinationPath) throw new HashlineError('hashline_unsupported_operation', 'This workspace does not support file moves for MV.');
              await ops.writeFile(entry.absolutePath, entry.finalContent);
              rollbacks.push(async () => { await ops.writeFile(entry.absolutePath, entry.rawContent); });
              await moveFile(entry.absolutePath, destinationPath);
              rollbacks.push(async () => {
                if (entry.destinationExisted) await ops.writeFile(destinationPath, entry.rawDestination ?? '');
                else if (ops.removeFile) await ops.removeFile(destinationPath);
                else throw new Error('removeFile operation is not available');
              });
            } else {
              await ops.writeFile(entry.absolutePath, entry.finalContent);
              rollbacks.push(async () => { await ops.writeFile(entry.absolutePath, entry.rawContent); });
            }
          }
        } catch (error) {
          for (const rollback of rollbacks.reverse()) {
            try { await rollback(); } catch { /* best-effort rollback */ }
          }
          throw error;
        }
        const results: Array<{ path: string; summary: string; text: string; diff: string; patch: string; firstChangedLine: number; tag: string; deleted?: boolean; fileOp?: HashlineFileOp }> = [];
        for (const entry of prepared) {
          const { section, absolutePath, snapshot, applied } = entry;
          const fileOp = applied.fileOp;
          const isRemove = fileOp?.kind === 'remove';
          const isMove = fileOp?.kind === 'move';
          const resultPath = isMove ? entry.displayDestination ?? entry.destinationPath ?? section.path : section.path;
          if (!input.dryRun) {
            if (isRemove) {
              try { await ops.access(absolutePath); } catch { forgetHashlineSnapshot(absolutePath); }
            } else if (isMove && entry.destinationPath) {
              let sourceStillExists = false;
              try { await ops.access(absolutePath); sourceStillExists = true; } catch { /* source moved (or dry-run skipped) */ }
              if (!sourceStillExists) {
                try {
                  const persisted = await ops.readFile(entry.destinationPath);
                  const persistedText = persisted.toString('utf-8');
                  const persistedMatches = snapshotMatchesText({ ...snapshot, text: applied.text }, persistedText);
                  if (persistedMatches) {
                    recordHashlineSnapshot(entry.destinationPath, persistedText, 1, applied.text.split('\n').length);
                    forgetHashlineSnapshot(absolutePath);
                  }
                } catch { /* destination verification is best-effort */ }
              }
            } else {
              const persisted = await ops.readFile(absolutePath);
              const persistedText = persisted.toString('utf-8');
              const persistedMatches = snapshotMatchesText({ ...snapshot, text: applied.text }, persistedText);
              if (persistedMatches) recordHashlineSnapshot(absolutePath, persistedText, 1, applied.text.split('\n').length);
            }
          }
          const freshTag = computeHashlineTag(applied.text);
          const diffResult = generateDiffString(snapshot.text, applied.text);
          const patch = generateUnifiedPatch(resultPath, snapshot.text, applied.text);
          const prefix = input.dryRun ? (isRemove ? 'Would delete' : isMove ? 'Would move' : 'Would apply') : (isRemove ? 'Successfully deleted' : isMove ? 'Successfully moved' : 'Successfully applied Hashline patch to');
          const summary = isRemove
            ? `${prefix} ${resultPath}.`
            : isMove
              ? `${prefix} ${section.path} to ${resultPath}.`
              : `${prefix} ${resultPath}.`;
          const snapshotText = isRemove ? '' : renderHashlineSnapshot(resultPath, freshTag, applied.text);
          results.push({ path: resultPath, summary, text: snapshotText, diff: diffResult.diff, patch, firstChangedLine: applied.changedStart, tag: isRemove ? '' : freshTag, ...(isRemove ? { deleted: true } : {}), ...(fileOp ? { fileOp } : {}) });
        }
        const changedFiles = results.map((result) => result.path);
        const text = results.map((result) => result.text ? `${result.summary}\n${result.text}` : result.summary).join('\n');
        return {
          content: [{ type: 'text' as const, text }],
          details: {
            diff: results.map((result) => result.diff).join('\n'),
            patch: results.map((result) => result.patch).join('\n'),
            firstChangedLine: results[0]?.firstChangedLine,
            hashlineTag: [...results].reverse().find((result) => result.tag)?.tag,
            changedFiles,
          },
        };
      });
    },
  };
}
