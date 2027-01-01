// workspace/sandbox/ops.ts — 云沙箱文件/命令操作(供 pi read/write/edit/bash 复用)
import { randomUUID } from "node:crypto";
import { posix } from "node:path";
import type { BashOperations } from "../tools/bash";
import type { EditOperations } from "../tools/edit";
import type { ReadOperations } from "../tools/read";
import type { WriteOperations } from "../tools/write";
import type { SandboxConnectionConfig } from "./config";
import { useSandbox } from "./sessions";

const READ_TIMEOUT_MILLIS = 60_000;
const WRITE_TIMEOUT_MILLIS = 120_000;
const DEFAULT_OP_TIMEOUT_MILLIS = 30_000;
const MAX_WRITE_BYTES = 2 * 1024 * 1024;

export interface SandboxOpsContext {
  workspaceId: string;
  config: SandboxConnectionConfig;
  /** 沙箱内工作区根目录(POSIX 绝对路径) */
  root: string;
}

const IMAGE_MIME: Record<string, string> = {
  jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", gif: "image/gif",
  webp: "image/webp", bmp: "image/bmp",
};

/** 工具内核在宿主上做 path 解析(Windows 下会把 /home/user 变成 D:\\home\\user),
 *  这里把宿主解析结果映射回沙箱 POSIX 路径, 并做工作区根边界校验。 */
export function sandboxPathFromTool(hostPath: string, root: string): string {
  let normalized = hostPath.replace(/\\/g, "/").replace(/^[A-Za-z]:/, "");
  if (!normalized.startsWith("/")) normalized = `/${normalized}`;
  normalized = posix.normalize(normalized);
  const normalizedRoot = posix.normalize(root.length > 1 ? root.replace(/\/+$/, "") : root);
  assertInsideSandboxRoot(normalized, normalizedRoot);
  return normalized;
}

export function assertInsideSandboxRoot(path: string, root: string): void {
  if (root === "/") return;
  if (path === root || path.startsWith(`${root}/`)) return;
  throw new Error(`Path is outside the workspace: ${path}`);
}

function mapPath(context: SandboxOpsContext, hostPath: string): string {
  return sandboxPathFromTool(hostPath, context.root);
}

async function statPath(context: SandboxOpsContext, path: string) {
  return useSandbox(context.workspaceId, context.config, READ_TIMEOUT_MILLIS, ({ envd }) => envd.stat(path));
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function createReadOps(context: SandboxOpsContext): ReadOperations {
  return {
    async readFile(hostPath: string): Promise<Buffer> {
      const path = mapPath(context, hostPath);
      return useSandbox(context.workspaceId, context.config, READ_TIMEOUT_MILLIS, async ({ envd }) => {
        const info = await envd.stat(path);
        if (!info) throw new Error(`ENOENT: no such file or directory, open '${path}'`);
        if (info.isDirectory) throw new Error(`EISDIR: illegal operation on a directory, read '${path}'`);
        return envd.download(path);
      });
    },
    async access(hostPath: string): Promise<void> {
      const path = mapPath(context, hostPath);
      const info = await statPath(context, path);
      if (!info) throw new Error(`ENOENT: no such file or directory, access '${path}'`);
      if (info.isDirectory) throw new Error(`EISDIR: illegal operation on a directory, read '${path}'`);
    },
    async detectImageMimeType(hostPath: string): Promise<string | null> {
      const path = mapPath(context, hostPath);
      const ext = posix.extname(path).slice(1).toLowerCase();
      return IMAGE_MIME[ext] ?? null;
    },
  };
}

async function writeBytes(context: SandboxOpsContext, path: string, data: Buffer): Promise<void> {
  if (data.length > MAX_WRITE_BYTES) {
    throw new Error(`File is too large to write through the sandbox (limit 2 MB): ${path}`);
  }
  const temp = `/tmp/.rikkahub-${randomUUID()}`;
  const parent = posix.dirname(path);
  const script = [
    "if [ \"$3\" != true ] && [ -e \"$2\" ]; then code=73; else",
    "  mkdir -p -- \"$4\" && cat -- \"$1\" > \"$2\"; code=$?;",
    "fi;",
    "rm -f -- \"$1\"; exit $code",
  ].join(" ");
  await useSandbox(context.workspaceId, context.config, WRITE_TIMEOUT_MILLIS, async ({ envd }) => {
    await envd.upload(temp, data);
    const result = await envd.exec(
      ["/bin/sh", "-c", script, "sh", temp, path, "true", parent],
      WRITE_TIMEOUT_MILLIS,
    );
    if (result.exitCode !== 0) {
      throw new Error(`Failed to write ${path}: ${result.output.trim() || `exit code ${result.exitCode}`}`);
    }
  });
}

function createWriteOps(context: SandboxOpsContext): WriteOperations {
  return {
    async writeFile(hostPath: string, content: string): Promise<void> {
      const path = mapPath(context, hostPath);
      await writeBytes(context, path, Buffer.from(content, "utf8"));
    },
    async mkdir(hostPath: string): Promise<void> {
      const path = mapPath(context, hostPath);
      await useSandbox(context.workspaceId, context.config, DEFAULT_OP_TIMEOUT_MILLIS, async ({ envd }) => {
        const result = await envd.exec(["/bin/sh", "-c", "mkdir -p -- \"$1\"", "sh", path], DEFAULT_OP_TIMEOUT_MILLIS);
        if (result.exitCode !== 0) throw new Error(`Failed to create directory ${path}: ${result.output.trim()}`);
      });
    },
  };
}

function createEditOps(context: SandboxOpsContext): EditOperations {
  const readOps = createReadOps(context);
  const writeOps = createWriteOps(context);
  return {
    readFile: (hostPath: string) => readOps.readFile(hostPath),
    access: (hostPath: string) => readOps.access(hostPath),
    writeFile: (hostPath: string, content: string) => writeOps.writeFile(hostPath, content),
    async removeFile(hostPath: string): Promise<void> {
      const path = mapPath(context, hostPath);
      await useSandbox(context.workspaceId, context.config, DEFAULT_OP_TIMEOUT_MILLIS, async ({ envd }) => {
        const result = await envd.exec(["/bin/sh", "-c", "rm -f -- \"$1\"", "sh", path], DEFAULT_OP_TIMEOUT_MILLIS);
        if (result.exitCode !== 0) throw new Error(`Failed to remove ${path}: ${result.output.trim() || `exit code ${result.exitCode}`}`);
      });
    },
    async moveFile(hostPath: string, destinationHostPath: string): Promise<void> {
      const source = mapPath(context, hostPath);
      const destination = mapPath(context, destinationHostPath);
      const parent = posix.dirname(destination);
      await useSandbox(context.workspaceId, context.config, DEFAULT_OP_TIMEOUT_MILLIS, async ({ envd }) => {
        const result = await envd.exec(["/bin/sh", "-c", "mkdir -p -- \"$2\" && mv -- \"$1\" \"$3\"", "sh", source, parent, destination], DEFAULT_OP_TIMEOUT_MILLIS);
        if (result.exitCode !== 0) throw new Error(`Failed to move ${source} to ${destination}: ${result.output.trim() || `exit code ${result.exitCode}`}`);
      });
    },
  };
}

function createBashOps(context: SandboxOpsContext): BashOperations {
  return {
    async exec(command, cwd, { onData, signal, timeout }) {
      if (signal?.aborted) throw new Error("aborted");
      const workingDir = posix.resolve(context.root, cwd || context.root);
      assertInsideSandboxRoot(workingDir, context.root);
      const timeoutMs = timeout !== undefined ? Math.round(timeout * 1000) : undefined;
      const operationMillis = (timeoutMs ?? 30 * 60 * 1000) + 30_000;
      try {
        const result = await useSandbox(context.workspaceId, context.config, operationMillis, ({ envd }) => {
          const script = "mkdir -p -- \"$1\" && cd -- \"$2\" && eval \"$3\"";
          const args = ["/bin/bash", "-l", "-c", script, "rikkahub", context.root, workingDir, command];
          return envd.exec(args, timeoutMs ?? 30 * 60 * 1000, { onData, signal });
        });
        if (signal?.aborted) throw new Error("aborted");
        if (result.timedOut) throw new Error(`timeout:${timeout}`);
        return { exitCode: result.exitCode };
      } catch (error) {
        if (signal?.aborted) throw new Error("aborted");
        if (error instanceof Error && error.message === "aborted") throw error;
        throw new Error(messageOf(error));
      }
    },
  };
}

export { createReadOps, createWriteOps, createEditOps, createBashOps };
export function createSandboxReadOperations(context: SandboxOpsContext): ReadOperations { return createReadOps(context); }
export function createSandboxWriteOperations(context: SandboxOpsContext): WriteOperations { return createWriteOps(context); }
export function createSandboxEditOperations(context: SandboxOpsContext): EditOperations { return createEditOps(context); }
export function createSandboxBashOperations(context: SandboxOpsContext): BashOperations { return createBashOps(context); }
