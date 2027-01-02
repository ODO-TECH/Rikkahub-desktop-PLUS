import { normalizeToLF, stripBom } from '../tools/edit-diff';

export const HASHLINE_TAG_RE = /^[0-9a-f]{4}$/i;

export type HashlineFileOp = { kind: 'remove' } | { kind: 'move'; destination: string };

export type HashlineOperation =
  | { kind: 'replace'; start: number; end: number; body?: string[]; register?: string }
  | { kind: 'insert-before'; line: number; body?: string[]; register?: string }
  | { kind: 'insert-after'; line: number | '$'; body?: string[]; register?: string }
  | { kind: 'cut'; start: number; end: number; register?: string }
  | { kind: 'replace-block'; line: number; body?: string[]; register?: string }
  | { kind: 'insert-after-block'; line: number; body?: string[]; register?: string }
  | { kind: 'cut-block'; line: number; register?: string };

export interface HashlinePatchSection { path: string; tag: string; operations: HashlineOperation[]; fileOp?: HashlineFileOp }
export interface HashlineSnapshot { path: string; tag: string; text: string; lines: string[]; visibleLines: Set<number> }
export interface HashlineApplyContext { registers: Map<string, string[]>; anonymous?: string[] }

export class HashlineError extends Error {
  readonly effectState = 'none' as const;
  constructor(readonly code: string, message: string) {
    super(message + ' (effectState: none)');
    this.name = 'HashlineError';
  }
}

const snapshots = new Map<string, HashlineSnapshot>();
// OMP named registers persist across calls; anonymous CUTs are scoped to one edit call.
const namedRegisters = new Map<string, string[]>();
function fail(code: string, message: string): never { throw new HashlineError(code, message); }

function rotl32(value: number, bits: number): number { return ((value << bits) | (value >>> (32 - bits))) >>> 0; }
function xxh32Round(acc: number, input: number): number {
  acc = (acc + Math.imul(input, 0x85ebca77)) >>> 0;
  return Math.imul(rotl32(acc, 13), 0x9e3779b1) >>> 0;
}
function xxh32(bytes: Uint8Array): number {
  const p1 = 0x9e3779b1; const p2 = 0x85ebca77; const p3 = 0xc2b2ae3d; const p4 = 0x27d4eb2f; const p5 = 0x165667b1;
  let index = 0; let hash: number;
  const read32 = (offset: number): number => ((bytes[offset] ?? 0) | ((bytes[offset + 1] ?? 0) << 8) | ((bytes[offset + 2] ?? 0) << 16) | ((bytes[offset + 3] ?? 0) << 24)) >>> 0;
  if (bytes.length >= 16) {
    let v1 = (p1 + p2) >>> 0; let v2 = p2 >>> 0; let v3 = 0; let v4 = (-p1) >>> 0;
    while (index <= bytes.length - 16) { v1 = xxh32Round(v1, read32(index)); index += 4; v2 = xxh32Round(v2, read32(index)); index += 4; v3 = xxh32Round(v3, read32(index)); index += 4; v4 = xxh32Round(v4, read32(index)); index += 4; }
    hash = (rotl32(v1, 1) + rotl32(v2, 7) + rotl32(v3, 12) + rotl32(v4, 18)) >>> 0;
  } else hash = p5;
  hash = (hash + bytes.length) >>> 0;
  while (index <= bytes.length - 4) { hash = (hash + Math.imul(read32(index), p3)) >>> 0; hash = Math.imul(rotl32(hash, 17), p4) >>> 0; index += 4; }
  while (index < bytes.length) { hash = (hash + Math.imul(bytes[index], p5)) >>> 0; hash = Math.imul(rotl32(hash, 11), p1) >>> 0; index += 1; }
  hash ^= hash >>> 15; hash = Math.imul(hash, p2) >>> 0; hash ^= hash >>> 13; hash = Math.imul(hash, p3) >>> 0; hash ^= hash >>> 16;
  return hash >>> 0;
}

export function normalizeHashlineText(raw: string): string { return normalizeToLF(stripBom(raw).text); }
export function computeHashlineTag(text: string): string {
  return (xxh32(Buffer.from(normalizeHashlineText(text), 'utf8')) & 0xffff).toString(16).toUpperCase().padStart(4, '0');
}
export function recordHashlineSnapshot(path: string, text: string, visibleStart: number, visibleEnd: number): HashlineSnapshot {
  const normalized = normalizeHashlineText(text); const lines = normalized.split('\n');
  const snapshot: HashlineSnapshot = { path, tag: computeHashlineTag(normalized), text: normalized, lines, visibleLines: new Set() };
  for (let line = visibleStart; line <= visibleEnd; line += 1) snapshot.visibleLines.add(line);
  snapshots.set(path, snapshot); return snapshot;
}
export function getHashlineSnapshot(path: string, tag: string): HashlineSnapshot {
  const snapshot = snapshots.get(path);
  if (!snapshot) fail('hashline_snapshot_missing', `No current read snapshot for ${path}#${tag}. Re-read the file before editing.`);
  if (snapshot.tag.toLowerCase() !== tag.toLowerCase()) fail('hashline_stale_tag', `Snapshot tag ${tag} is stale; current tag is ${snapshot.tag}. Re-read the file before editing.`);
  return snapshot;
}
export function snapshotMatchesText(snapshot: HashlineSnapshot, text: string): boolean { return snapshot.text === normalizeHashlineText(text); }
export function forgetHashlineSnapshot(path: string): void { snapshots.delete(path); }
export function clearHashlineSnapshots(): void { snapshots.clear(); namedRegisters.clear(); }

export function formatHashlineRead(path: string, text: string, startLine: number, displayedText: string): { text: string; tag: string } {
  const display = normalizeHashlineText(displayedText);
  const snapshotEnd = startLine + display.split('\n').length - 1;
  const stored = recordHashlineSnapshot(path, text, startLine, snapshotEnd);
  const body = display.split('\n').map((line, index) => `${startLine + index}:${line}`).join('\n');
  return { text: `[${path}#${stored.tag}]\n${body}`, tag: stored.tag };
}

function parseLineRange(value: string, operation: string): { start: number; end: number } {
  const match = /^(\d+)(?:\.=|\.\.)(\d+)$/.exec(value) ?? /^(\d+)$/.exec(value);
  if (!match) fail('hashline_invalid_range', `Invalid ${operation} range '${value}'.`);
  const start = Number(match[1]); const end = match[2] ? Number(match[2]) : start;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start) fail('hashline_invalid_range', `Invalid ${operation} range '${value}'.`);
  return { start, end };
}
function parseBlockLine(value: string, operation: string): number {
  const match = /^(\d+)\*$/.exec(value);
  if (!match) fail('hashline_invalid_range', `Invalid ${operation} syntax-block target '${value}'.`);
  const line = Number(match[1]);
  if (!Number.isSafeInteger(line) || line < 1) fail('hashline_invalid_range', `Invalid ${operation} syntax-block target '${value}'.`);
  return line;
}
function splitRegister(spec: string): { target: string; register?: string } {
  const match = /^(.*?)(?:\s+@([A-Za-z][A-Za-z0-9_-]*))?$/.exec(spec);
  return { target: match?.[1] ?? spec, register: match?.[2] };
}
function parseTarget(target: string, kind: 'put' | 'cut'): HashlineOperation {
  const parsed = splitRegister(target.trim()); const value = parsed.target; const register = parsed.register;
  if (kind === 'cut') {
    if (value.endsWith('*')) return { kind: 'cut-block', line: parseBlockLine(value, 'CUT'), ...(register ? { register } : {}) };
    return { kind: 'cut', ...parseLineRange(value, 'CUT'), ...(register ? { register } : {}) };
  }
  if (value === '>$') return { kind: 'insert-after', line: '$', ...(register ? { register } : {}) };
  const before = /^<(\d+)$/.exec(value); if (before) return { kind: 'insert-before', line: Number(before[1]), ...(register ? { register } : {}) };
  const after = /^>(\d+)$/.exec(value); if (after) return { kind: 'insert-after', line: Number(after[1]), ...(register ? { register } : {}) };
  const afterBlock = /^>(\d+)\*$/.exec(value); if (afterBlock) return { kind: 'insert-after-block', line: Number(afterBlock[1]), ...(register ? { register } : {}) };
  if (value.endsWith('*')) return { kind: 'replace-block', line: parseBlockLine(value, 'PUT'), ...(register ? { register } : {}) };
  return { kind: 'replace', ...parseLineRange(value, 'PUT'), ...(register ? { register } : {}) };
}

function isCutOperation(operation: HashlineOperation): boolean { return operation.kind === 'cut' || operation.kind === 'cut-block'; }

function parseFileOpLine(line: string): HashlineFileOp | undefined {
  const trimmed = line.trim();
  if (trimmed === 'REM') return { kind: 'remove' };
  if (/^REM(?:\s|:)/.test(trimmed)) fail('hashline_invalid_operation', 'REM takes no body or arguments.');
  const match = /^MV(?:\s+(.*))?$/.exec(trimmed);
  if (!match) {
    if (/^MV\S/.test(trimmed)) fail('hashline_invalid_operation', `Invalid Hashline file operation '${trimmed}'.`);
    return undefined;
  }
  let destination = (match[1] ?? '').trim();
  if ((destination.startsWith('"') && destination.endsWith('"')) || (destination.startsWith("'") && destination.endsWith("'"))) {
    destination = destination.slice(1, -1);
  }
  if (!destination) fail('hashline_invalid_operation', 'MV requires a destination path.');
  return { kind: 'move', destination };
}

export function parseHashlinePatch(input: string): HashlinePatchSection[] {
  const text = input.replace(/^\s*\*\*\* Begin Patch\s*\n?/, '').replace(/\n?\s*\*\*\* End Patch\s*$/, '');
  const linesList = text.split(/\r?\n/); const sections: HashlinePatchSection[] = []; let current: HashlinePatchSection | null = null;
  let index = 0;
  while (index < linesList.length) {
    const line = linesList[index]; if (!line.trim()) { index += 1; continue; }
    const header = /^\[([^\]\n]+)#([0-9a-f]{4})\]$/i.exec(line.trim());
    if (header) { current = { path: header[1], tag: header[2].toUpperCase(), operations: [] }; sections.push(current); index += 1; continue; }
    if (!current) fail('hashline_missing_header', 'Hashline edit must start with [PATH#TAG].');
    const trimmed = line.trim();
    if (/^(?:REM|MV)(?:\s|$)/.test(trimmed)) {
      if (current.fileOp) fail('hashline_multiple_file_ops', 'Only one file-level op (`REM` or `MV`) per section. Merge them under one header.');
      const fileOp = parseFileOpLine(line);
      if (fileOp) {
        if (fileOp.kind === 'remove' && !current.operations.every(isCutOperation)) fail('hashline_invalid_operation', 'REM accepts no body; only CUT operations may accompany REM.');
        current.fileOp = fileOp; index += 1; continue;
      }
    }
    if (current.fileOp) fail('hashline_invalid_operation', 'REM and MV must be the last line of their section; no operations or body lines may follow.');
    const cut = /^CUT\s+(.+?)\s*$/.exec(line);
    if (cut) { current.operations.push(parseTarget(cut[1], 'cut')); index += 1; continue; }
    const put = /^PUT\s+(.+?)\s*(:)?$/.exec(line);
    if (!put) fail('hashline_invalid_operation', `Invalid Hashline operation '${line}'.`);
    const operation = parseTarget(put[1], 'put'); const hasBody = put[2] === ':';
    if (hasBody) {
      const body: string[] = []; while (index + 1 < linesList.length && linesList[index + 1].startsWith('+')) { index += 1; body.push(linesList[index].slice(1)); }
      if (body.length === 0) fail('hashline_empty_body', 'PUT requires + body lines; use CUT to delete lines.');
      if (operation.register) fail('hashline_invalid_operation', 'A register paste cannot include a PUT body.');
      if (operation.kind === 'cut' || operation.kind === 'cut-block') fail('hashline_invalid_operation', 'A CUT operation cannot have a body.');
      operation.body = body;
    }
    current.operations.push(operation); index += 1;
  }
  if (sections.length === 0) fail('hashline_missing_header', 'Hashline edit must contain at least one [PATH#TAG] section.');
  return sections;
}

export interface BlockSpan { start: number; end: number }
interface BraceScanState { quote: string | null; blockComment: boolean }

function scanBraces(line: string, state: BraceScanState): { depth: number; opened: boolean } {
  let depth = 0; let opened = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!; const next = line[i + 1];
    if (state.blockComment) { if (ch === '*' && next === '/') { state.blockComment = false; i += 1; } continue; }
    if (state.quote) { if (ch === '\\') { i += 1; continue; } if (ch === state.quote) state.quote = null; continue; }
    if (ch === '/' && next === '/') break;
    if (ch === '/' && next === '*') { state.blockComment = true; i += 1; continue; }
    if (ch === "'" || ch === '"' || ch === '`') { state.quote = ch; continue; }
    if (ch === '{') { depth += 1; opened = true; }
    else if (ch === '}') depth -= 1;
  }
  return { depth, opened };
}

const HEADING_RE = /^\s{0,3}(#{1,6})(?:\s+|$)/;
const INDENT_LANGS = /\.(?:py|pyi|yml|yaml|toml|rb|nim|coffee)$/i;

function leadingWhitespaceLength(line: string): number { return /^\s*/.exec(line)?.[0].length ?? 0; }

function trimBlockEnd(lines: string[], start: number, end: number): number {
  let trimmed = end;
  while (trimmed > start && !(lines[trimmed - 1] ?? '').trim()) trimmed -= 1;
  return trimmed;
}

function findMarkdownBlock(lines: string[], line: number): BlockSpan | undefined {
  const anchor = lines[line - 1] ?? '';
  const heading = HEADING_RE.exec(anchor);
  if (heading) {
    const level = heading[1]!.length;
    let end = lines.length;
    for (let number = line + 1; number <= lines.length; number += 1) {
      const next = HEADING_RE.exec(lines[number - 1] ?? '');
      if (next && next[1]!.length <= level) { end = number - 1; break; }
    }
    end = trimBlockEnd(lines, line, end);
    return { start: line, end: Math.max(line, end) };
  }
  const list = /^(\s*)(?:[-*+]|\d+[.)])\s+/.exec(anchor);
  if (list) {
    const indent = list[1]!.length;
    let end = lines.length; let last = line;
    for (let number = line + 1; number <= lines.length; number += 1) {
      const text = lines[number - 1] ?? '';
      if (!text.trim()) continue;
      const currentIndent = leadingWhitespaceLength(text);
      if (currentIndent <= indent) { end = number - 1; break; }
      last = number;
    }
    if (end === lines.length) end = last;
    end = trimBlockEnd(lines, line, end);
    return { start: line, end: Math.max(line, end) };
  }
  return undefined;
}

function findBraceBlock(lines: string[], line: number): BlockSpan | undefined {
  const anchor = lines[line - 1] ?? '';
  const trimmed = anchor.trim();
  if (/^[}\])]/.test(trimmed)) return undefined;
  const state: BraceScanState = { quote: null, blockComment: false };
  let depth = 0; let opened = false;
  const first = scanBraces(anchor, state);
  depth += first.depth; opened = first.opened;
  if (!opened) {
    let nextLine = line + 1;
    while (nextLine <= lines.length && !(lines[nextLine - 1] ?? '').trim()) nextLine += 1;
    if (nextLine > lines.length || !(lines[nextLine - 1] ?? '').trim().startsWith('{')) return undefined;
    for (let number = nextLine; number <= lines.length; number += 1) {
      const scanned = scanBraces(lines[number - 1] ?? '', state);
      depth += scanned.depth; opened = opened || scanned.opened;
      if (!opened) return undefined;
      if (depth === 0) return { start: line, end: number };
    }
    return undefined;
  }
  if (depth === 0) return { start: line, end: line };
  for (let number = line + 1; number <= lines.length; number += 1) {
    const scanned = scanBraces(lines[number - 1] ?? '', state);
    depth += scanned.depth;
    if (depth === 0) return { start: line, end: number };
  }
  return undefined;
}

function findIndentBlock(path: string, lines: string[], line: number): BlockSpan | undefined {
  if (!INDENT_LANGS.test(path)) return undefined;
  const anchor = lines[line - 1] ?? '';
  if (!/:\s*(?:#.*)?$/.test(anchor)) return undefined;
  const indent = leadingWhitespaceLength(anchor);
  let end = line;
  for (let number = line + 1; number <= lines.length; number += 1) {
    const text = lines[number - 1] ?? '';
    if (!text.trim()) continue;
    if (leadingWhitespaceLength(text) <= indent) break;
    end = number;
  }
  return { start: line, end };
}

export function resolveSyntaxBlock(path: string, lines: string[], line: number): BlockSpan | undefined {
  if (!Number.isSafeInteger(line) || line < 1 || line > lines.length) return undefined;
  const anchor = lines[line - 1] ?? '';
  if (!anchor.trim()) return undefined;
  const markdown = /\.(?:md|markdown|mdx)$/i.test(path);
  if (markdown) {
    const md = findMarkdownBlock(lines, line);
    if (md) return md;
  }
  const braces = findBraceBlock(lines, line);
  if (braces) return braces;
  return findIndentBlock(path, lines, line);
}

function requireSyntaxBlock(snapshot: HashlineSnapshot, line: number): BlockSpan {
  const span = resolveSyntaxBlock(snapshot.path, snapshot.lines, line);
  if (!span) fail('hashline_block_unresolved', `Line ${line} in ${snapshot.path} does not start a resolvable multi-line syntax block. Use an explicit line range instead.`);
  if (span.start === span.end) fail('hashline_block_single_line', `Line ${line} in ${snapshot.path} is a single-line block; block operations require a multi-line block. Use an explicit line range instead.`);
  return span;
}

function bodyFor(operation: HashlineOperation, context: HashlineApplyContext): string[] {
  if (operation.kind === 'cut' || operation.kind === 'cut-block') return [];
  if (operation.body) return [...operation.body];
  if (operation.register) {
    const body = context.registers.get(operation.register) ?? namedRegisters.get(operation.register) ?? (operation.register === '_' ? context.anonymous : undefined);
    if (!body) fail('hashline_missing_register', `Unknown CUT register @${operation.register}.`);
    return [...body];
  }
  if (!context.anonymous) fail('hashline_missing_register', 'PUT paste requires a prior CUT capture in the same call (or a named @register).');
  return [...context.anonymous];
}
function validateAnchor(snapshot: HashlineSnapshot, line: number, maxLine: number): void {
  if (!Number.isSafeInteger(line) || line < 1 || line > maxLine) fail('hashline_line_out_of_range', `Line ${line} is outside the current snapshot.`);
  if (!snapshot.visibleLines.has(line)) fail('hashline_line_unseen', `Line ${line} was not displayed by the latest read. Re-read it before editing.`);
}
function validateRangeVisible(snapshot: HashlineSnapshot, start: number, end: number): void {
  for (let line = start; line <= end; line += 1) validateAnchor(snapshot, line, snapshot.lines.length);
}

export interface AppliedHashlinePatch { text: string; changedStart: number; changedEnd: number; tag: string; fileOp?: HashlineFileOp }
export function applyHashlinePatch(snapshot: HashlineSnapshot, section: HashlinePatchSection, context?: HashlineApplyContext): AppliedHashlinePatch {
  if (snapshot.tag.toLowerCase() !== section.tag.toLowerCase()) fail('hashline_stale_tag', `Snapshot tag ${section.tag} is stale; current tag is ${snapshot.tag}. Re-read the file.`);
  const state = context ?? { registers: new Map<string, string[]>() };
  const lines = [...snapshot.lines];
  const changes: Array<{ start: number; end: number; body: string[] }> = []; let changedStart = Number.POSITIVE_INFINITY; let changedEnd = 0;
  for (const operation of section.operations) {
    if (operation.kind === 'cut' || operation.kind === 'cut-block') {
      const start = operation.kind === 'cut' ? operation.start : requireSyntaxBlock(snapshot, operation.line).start;
      const end = operation.kind === 'cut' ? operation.end : requireSyntaxBlock(snapshot, operation.line).end;
      validateRangeVisible(snapshot, start, end);
      const captured = lines.slice(start - 1, end);
      if (operation.register) { state.registers.set(operation.register, captured); namedRegisters.set(operation.register, captured); }
      else state.anonymous = captured;
      changes.push({ start: start - 1, end, body: [] }); changedStart = Math.min(changedStart, start); changedEnd = Math.max(changedEnd, end); continue;
    }
    const body = bodyFor(operation, state);
    if (operation.kind === 'replace') {
      validateRangeVisible(snapshot, operation.start, operation.end);
      changes.push({ start: operation.start - 1, end: operation.end, body }); changedStart = Math.min(changedStart, operation.start); changedEnd = Math.max(changedEnd, operation.end);
    } else if (operation.kind === 'replace-block') {
      const span = requireSyntaxBlock(snapshot, operation.line);
      validateRangeVisible(snapshot, span.start, span.end);
      changes.push({ start: span.start - 1, end: span.end, body }); changedStart = Math.min(changedStart, span.start); changedEnd = Math.max(changedEnd, span.end);
    } else if (operation.kind === 'insert-before') {
      validateAnchor(snapshot, operation.line, lines.length); changes.push({ start: operation.line - 1, end: operation.line - 1, body }); changedStart = Math.min(changedStart, operation.line); changedEnd = Math.max(changedEnd, operation.line + body.length);
    } else if (operation.kind === 'insert-after') {
      if (operation.line === '$') { if (!snapshot.visibleLines.has(lines.length)) fail('hashline_line_unseen', 'The file tail was not displayed by the latest read. Re-read it before appending.'); } else validateAnchor(snapshot, operation.line, lines.length);
      const at = operation.line === '$' ? lines.length : operation.line; changes.push({ start: at, end: at, body }); changedStart = Math.min(changedStart, at + 1); changedEnd = Math.max(changedEnd, at + body.length);
    } else {
      const detected = resolveSyntaxBlock(snapshot.path, snapshot.lines, operation.line);
      if (detected && detected.start === detected.end) fail('hashline_block_single_line', `Line ${operation.line} in ${snapshot.path} is a single-line block; block operations require a multi-line block. Use an explicit line range instead.`);
      const at = detected ? detected.end : operation.line;
      if (detected) validateRangeVisible(snapshot, detected.start, detected.end); else validateAnchor(snapshot, operation.line, lines.length);
      changes.push({ start: at, end: at, body }); changedStart = Math.min(changedStart, at + 1); changedEnd = Math.max(changedEnd, at + body.length);
    }
  }
  const fileOp = section.fileOp;
  if (changes.length === 0 && !fileOp) fail('hashline_empty_patch', 'Hashline edit contains no operations.');
  if (changes.length === 0 && fileOp?.kind === 'move') return { text: snapshot.text, changedStart: 1, changedEnd: 0, tag: computeHashlineTag(snapshot.text), fileOp };
  if (fileOp?.kind === 'remove') return { text: '', changedStart: 1, changedEnd: snapshot.lines.length, tag: computeHashlineTag(''), fileOp };
  const sorted = [...changes].sort((a, b) => a.start - b.start || a.end - b.end);
  for (let index = 1; index < sorted.length; index += 1) { const previous = sorted[index - 1]!; const current = sorted[index]!; if (current.start < previous.end || (current.start === current.end && previous.start === previous.end && current.start === previous.start)) fail('hashline_overlapping_edits', 'Hashline operations overlap or target the same insertion gap.'); }
  for (const change of [...changes].sort((a, b) => b.start - a.start || b.end - a.end)) lines.splice(change.start, change.end - change.start, ...change.body);
  const resultText = lines.join('\n'); return { text: resultText, changedStart, changedEnd: Math.max(changedStart, changedEnd), tag: computeHashlineTag(resultText), ...(fileOp ? { fileOp } : {}) };
}
