// workspace/sandbox/envd.ts — sandbox 内部 envd HTTP/Connect-RPC 客户端(文件与命令)
import {
  EnvdNotFoundException, SandboxException, SandboxRedirectException, SandboxRequestException,
  SandboxUnavailableException, type SandboxConnectionConfig,
} from "./config";
import type { E2bSandbox } from "./api";

export const SANDBOX_MAX_OUTPUT_CHARS = 128 * 1024;
const MAX_OUTPUT_BYTES = SANDBOX_MAX_OUTPUT_CHARS * 4;
const MAX_MESSAGE_BYTES = 16 * 1024 * 1024;
const END_STREAM_FLAG = 2;
const KEEPALIVE_SECONDS = 50;
const SERVER_TIMEOUT_MARGIN_MS = 15_000;
const KILL_TIMEOUT_MS = 10_000;
const STDIN_CHUNK_BYTES = 256 * 1024;
const LEGACY_USER = "user";
const COMMAND_ENVS: Record<string, string> = { CI: "true", NO_COLOR: "1", PAGER: "cat" };
const PROCESS_GROUP_WRAPPER = [
  "/bin/sh",
  "-c",
  "read -r _ _ _ _ pgrp _ < /proc/$$/stat; if [ \"$pgrp\" != \"$$\" ] && command -v setsid >/dev/null 2>&1; then exec setsid \"$@\"; fi; exec \"$@\"",
  "sh",
];

export interface EnvdEntry {
  name: string;
  path: string;
  isDirectory: boolean;
  size: number;
  modifiedAt: number;
}

export interface EnvdExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  output: string;
  timedOut: boolean;
  truncated: boolean;
  pid: number | null;
}

export interface EnvdExecOptions {
  stdin?: Uint8Array;
  onData?: (chunk: Buffer) => void;
  signal?: AbortSignal;
}

class OutputBuffer {
  private chunks: Buffer[] = [];
  private size = 0;
  overflow = false;

  append(chunk: Buffer): void {
    const accepted = Math.min(chunk.length, MAX_OUTPUT_BYTES - this.size);
    if (accepted > 0) {
      this.chunks.push(chunk.subarray(0, accepted));
      this.size += accepted;
    }
    if (accepted < chunk.length) this.overflow = true;
  }

  bytes(): Buffer { return Buffer.concat(this.chunks, this.size); }
  text(): string { return this.bytes().toString("utf8"); }
}

function isOlderVersion(version: string, expected: number[]): boolean {
  const trimmed = version.trim().replace(/^v/, "").split("-")[0];
  if (!trimmed) return false;
  const parts: number[] = [];
  for (const piece of trimmed.split(".")) {
    if (!/^\d+$/.test(piece)) return false;
    parts.push(Number(piece));
  }
  for (let i = 0; i < expected.length; i += 1) {
    const actual = parts[i] ?? 0;
    if (actual !== expected[i]) return actual < expected[i];
  }
  return false;
}

function errorString(value: unknown): string {
  return typeof value === "string" ? value : value === null || value === undefined ? "" : String(value);
}

export class E2bEnvd {
  readonly sandboxHost: string;
  private readonly baseUrl: string;
  private readonly legacyUser: boolean;

  constructor(config: SandboxConnectionConfig, private readonly sandbox: E2bSandbox) {
    const domain = (sandbox.domain ?? "").trim() || config.domain;
    if (!domain) throw new SandboxException("Sandbox service did not return the sandbox domain");
    this.sandboxHost = `${sandbox.sandboxID}.${domain}`;
    const scheme = config.apiUrl.startsWith("http://") ? "http" : "https";
    this.baseUrl = `${scheme}://49983-${this.sandboxHost}`;
    this.legacyUser = isOlderVersion(sandbox.envdVersion ?? "", [0, 4, 0]);
  }

  private authHeaders(): Record<string, string> {
    const headers: Record<string, string> = {};
    if (this.sandbox.envdAccessToken) headers["X-Access-Token"] = this.sandbox.envdAccessToken;
    if (this.legacyUser) {
      headers.Authorization = `Basic ${Buffer.from(`${LEGACY_USER}:`).toString("base64")}`;
    }
    return headers;
  }

  private filesUrl(path: string): string {
    const url = new URL(`${this.baseUrl}/files`);
    url.searchParams.set("path", path);
    if (this.legacyUser) url.searchParams.set("username", LEGACY_USER);
    return url.toString();
  }

  private rpcUrl(service: string, method: string): string {
    return `${this.baseUrl}/${encodeURIComponent(service)}/${encodeURIComponent(method)}`;
  }

  private async fetchChecked(url: string, init: RequestInit): Promise<Response> {
    let response: Response;
    try {
      response = await fetch(url, { ...init, redirect: "manual" });
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") throw error;
      const message = error instanceof Error ? error.message : String(error);
      throw new SandboxUnavailableException(message);
    }
    if (response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400)) {
      throw new SandboxRedirectException(response.status, response.headers.get("location") ?? "(unknown location)");
    }
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      let detail = text;
      try {
        const parsed = JSON.parse(text) as { message?: unknown };
        if (typeof parsed?.message === "string") detail = parsed.message;
      } catch { /* raw */ }
      detail = detail.trim().slice(0, 500) || "no details";
      if (response.status === 502) throw new SandboxUnavailableException(detail);
      if (response.status === 404) throw new EnvdNotFoundException(detail);
      throw new SandboxRequestException(response.status, detail);
    }
    return response;
  }

  async download(path: string, signal?: AbortSignal): Promise<Buffer> {
    const response = await this.fetchChecked(this.filesUrl(path), {
      method: "GET", headers: this.authHeaders(), signal,
    });
    return Buffer.from(await response.arrayBuffer());
  }

  async upload(path: string, data: Buffer | Uint8Array, signal?: AbortSignal): Promise<void> {
    const form = new FormData();
    const name = path.split("/").filter(Boolean).pop() ?? "file";
    form.append("file", new Blob([data as unknown as BlobPart]), name);
    const response = await this.fetchChecked(this.filesUrl(path), {
      method: "POST", headers: this.authHeaders(), body: form, signal,
    });
    await response.body?.cancel();
  }

  async rpc(service: string, method: string, message: Record<string, unknown>): Promise<Record<string, unknown>> {
    const response = await this.fetchChecked(this.rpcUrl(service, method), {
      method: "POST",
      headers: { ...this.authHeaders(), "Connect-Protocol-Version": "1", "Content-Type": "application/json" },
      body: JSON.stringify(message),
      signal: AbortSignal.timeout(60_000),
    });
    const text = await response.text();
    try { return (JSON.parse(text) as Record<string, unknown>) ?? {}; } catch { return {}; }
  }

  private toEntry(raw: unknown): EnvdEntry {
    const entry = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
    const modified = typeof entry.modifiedTime === "string" ? Date.parse(entry.modifiedTime) : NaN;
    return {
      name: errorString(entry.name),
      path: errorString(entry.path),
      isDirectory: entry.type === "FILE_TYPE_DIRECTORY",
      size: Number(errorString(entry.size)) || 0,
      modifiedAt: Number.isFinite(modified) ? modified : 0,
    };
  }

  async stat(path: string): Promise<EnvdEntry | null> {
    try {
      const result = await this.rpc("filesystem.Filesystem", "Stat", { path });
      if (!result.entry) return null;
      return this.toEntry(result.entry);
    } catch (error) {
      if (error instanceof EnvdNotFoundException) return null;
      throw error;
    }
  }

  async listDir(path: string, depth = 1): Promise<EnvdEntry[]> {
    const result = await this.rpc("filesystem.Filesystem", "ListDir", { path, depth });
    const entries = Array.isArray(result.entries) ? result.entries : [];
    return entries.map((entry) => this.toEntry(entry));
  }

  async makeDir(path: string): Promise<void> {
    await this.rpc("filesystem.Filesystem", "MakeDir", { path });
  }

  async remove(path: string): Promise<void> {
    await this.rpc("filesystem.Filesystem", "Remove", { path });
  }

  private buildEnvelope(message: Record<string, unknown>): Uint8Array {
    const payload = Buffer.from(JSON.stringify(message), "utf8");
    const envelope = Buffer.alloc(5 + payload.length);
    envelope[0] = 0;
    envelope.writeUInt32BE(payload.length, 1);
    payload.copy(envelope, 5);
    return envelope;
  }

  private async startStream(
    args: string[],
    timeoutMillis: number,
    envs: Record<string, string>,
    options: { stdin?: Uint8Array; onData?: (chunk: Buffer) => void; signal?: AbortSignal },
    killOnTimeout: boolean,
  ): Promise<EnvdExecResult> {
    if (!args.length) throw new SandboxException("No command specified");
    const message: Record<string, unknown> = {
      process: {
        cmd: args[0],
        args: args.slice(1),
        envs: { ...envs, SANDBOX_HOST: this.sandboxHost },
      },
      stdin: options.stdin !== undefined,
    };
    const controller = new AbortController();
    let timedOut = false;
    let pid: number | null = null;
    let exitCode: number | null = null;
    let streamEnded = false;
    const stdout = new OutputBuffer();
    const stderr = new OutputBuffer();

    const kill = (): void => {
      if (pid !== null) void this.killGroup(pid).catch(() => {});
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
      controller.abort();
    }, Math.max(1, timeoutMillis));
    const onAbort = (): void => {
      kill();
      controller.abort();
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });

    let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    try {
      if (options.signal?.aborted) throw new Error("aborted");
      const response = await this.fetchChecked(this.rpcUrl("process.Process", "Start"), {
        method: "POST",
        headers: {
          ...this.authHeaders(),
          "Connect-Protocol-Version": "1",
          "Connect-Timeout-Ms": String(timeoutMillis + SERVER_TIMEOUT_MARGIN_MS),
          "Keepalive-Ping-Interval": String(KEEPALIVE_SECONDS),
          "Accept-Encoding": "identity",
          "Content-Type": "application/connect+json",
        },
        body: this.buildEnvelope(message) as unknown as BodyInit,
        signal: controller.signal,
      });
      if (!response.body) throw new SandboxException("Sandbox did not start the command");
      reader = response.body.getReader();
      let pending = Buffer.alloc(0);

      const handleMessage = async (raw: Record<string, unknown>): Promise<boolean> => {
        const event = raw.event as Record<string, unknown> | undefined;
        if (!event) return true;
        const start = event.start as Record<string, unknown> | undefined;
        if (start) {
          const rawPid = start.pid;
          pid = typeof rawPid === "number" ? rawPid : Number(rawPid) || 0;
          if (pid === 0) pid = null;
          if (pid !== null && options.stdin) {
            // 不读取 stdin 的命令写入可能阻塞: 独立后台发送
            void this.sendStdin(pid, options.stdin).catch(() => {});
          }
        }
        const data = event.data as Record<string, unknown> | undefined;
        if (data) {
          if (typeof data.stdout === "string" && data.stdout) {
            const chunk = Buffer.from(data.stdout, "base64");
            stdout.append(chunk);
            options.onData?.(chunk);
          }
          if (typeof data.stderr === "string" && data.stderr) {
            const chunk = Buffer.from(data.stderr, "base64");
            stderr.append(chunk);
            options.onData?.(chunk);
          }
        }
        const end = event.end as Record<string, unknown> | undefined;
        if (end) {
          const codeValue = end.exitCode;
          exitCode = typeof codeValue === "number" ? codeValue : Number(codeValue) || 0;
        }
        return true;
      };

      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        if (value && value.length) pending = Buffer.concat([pending, Buffer.from(value)]);
        while (pending.length >= 5) {
          const flags = pending[0];
          const size = pending.readUInt32BE(1);
          if (size < 0 || size > MAX_MESSAGE_BYTES) throw new SandboxException("Unexpected response from the sandbox");
          if (pending.length < 5 + size) break;
          const payload = pending.subarray(5, 5 + size);
          pending = pending.subarray(5 + size);
          let parsed: Record<string, unknown>;
          try { parsed = JSON.parse(payload.toString("utf8")) as Record<string, unknown>; } catch { parsed = {}; }
          const endStream = (flags & END_STREAM_FLAG) !== 0;
          if (endStream) {
            const err = parsed.error as Record<string, unknown> | undefined;
            if (err) {
              const code = errorString(err.code);
              const detail = errorString(err.message) || code || "unknown error";
              if (code === "not_found") throw new EnvdNotFoundException(detail);
              throw new SandboxException(`Sandbox command failed: ${detail}`);
            }
            streamEnded = true;
            break;
          }
          if (!(await handleMessage(parsed))) return this.result(-1, stdout, stderr, timedOut, pid);
        }
        if (streamEnded) break;
      }
      if (!streamEnded) {
        if (timedOut) return this.result(-1, stdout, stderr, true, pid);
        throw new SandboxException("Sandbox closed the connection before the command finished");
      }
      if (exitCode === null) throw new SandboxException("Sandbox closed the connection before the command finished");
      return this.result(exitCode, stdout, stderr, timedOut, pid);
    } catch (error) {
      if (timedOut) return this.result(-1, stdout, stderr, true, pid);
      if (options.signal?.aborted) throw new Error("aborted");
      if (error instanceof Error && error.name === "AbortError") {
        if (timedOut) return this.result(-1, stdout, stderr, true, pid);
        throw new Error("aborted");
      }
      if (error instanceof DOMException && error.name === "AbortError") {
        if (timedOut) return this.result(-1, stdout, stderr, true, pid);
        throw new Error("aborted");
      }
      if (error instanceof SandboxException) {
        // 流在收到响应后意外中断: 对齐上游文案
        if (/fetch|network|socket|closed|terminated/i.test(error.message) && pid !== null) {
          throw new SandboxException("Lost the connection to the sandbox. The command may still be running");
        }
        throw error;
      }
      const text = error instanceof Error ? error.message : String(error);
      if (/aborted|abort/i.test(text) && !timedOut) throw new Error("aborted");
      if (pid !== null) throw new SandboxException("Lost the connection to the sandbox. The command may still be running");
      throw new SandboxUnavailableException(text);
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      try { await reader?.cancel(); } catch { /* ignore */ }
      try { controller.abort(); } catch { /* ignore */ }
    }
  }

  private result(exitCode: number, stdout: OutputBuffer, stderr: OutputBuffer, timedOut: boolean, pid: number | null): EnvdExecResult {
    const out = stdout.text();
    const err = stderr.text();
    const combined = out + err;
    const truncated = stdout.overflow || stderr.overflow || out.length > SANDBOX_MAX_OUTPUT_CHARS || err.length > SANDBOX_MAX_OUTPUT_CHARS || combined.length > SANDBOX_MAX_OUTPUT_CHARS;
    const slice = (text: string): string => text.slice(0, SANDBOX_MAX_OUTPUT_CHARS);
    return {
      exitCode, stdout: slice(out), stderr: slice(err), output: slice(combined),
      timedOut, truncated, pid,
    };
  }

  async exec(args: string[], timeoutMillis: number, options: EnvdExecOptions = {}): Promise<EnvdExecResult> {
    const wrapped = [...PROCESS_GROUP_WRAPPER, ...args];
    return this.startStream(wrapped, timeoutMillis, COMMAND_ENVS, options, true);
  }

  private async sendStdin(pid: number, stdin: Uint8Array): Promise<void> {
    for (let offset = 0; offset < stdin.length; offset += STDIN_CHUNK_BYTES) {
      const chunk = stdin.subarray(offset, Math.min(offset + STDIN_CHUNK_BYTES, stdin.length));
      await this.rpc("process.Process", "SendInput", {
        process: { pid }, input: { stdin: Buffer.from(chunk).toString("base64") },
      });
    }
    await this.rpc("process.Process", "CloseStdin", { process: { pid } });
  }

  async sendSignal(pid: number, signal = "SIGNAL_SIGKILL"): Promise<void> {
    await this.rpc("process.Process", "SendSignal", { process: { pid }, signal });
  }

  private async killGroup(pid: number): Promise<void> {
    const script = "kill -KILL \"-$1\" 2>/dev/null || kill -KILL \"$1\"";
    const args = ["/bin/sh", "-c", script, "sh", String(pid)];
    await this.startStream(args, KILL_TIMEOUT_MS, COMMAND_ENVS, {}, false).catch(() => {});
  }
}
