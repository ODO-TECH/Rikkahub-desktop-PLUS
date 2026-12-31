// workspace/sandbox/config.ts — 云沙箱连接配置(E2B / 千问 AI 平台)与错误模型
import { createHash } from "node:crypto";

export type SandboxDialect = "E2B" | "QWEN";

export interface SandboxConnectionConfig {
  apiUrl: string;
  domain: string;
  apiKey: string;
  template: string;
  workspaceDir: string;
  idleTimeoutSeconds: number;
  autoPause: boolean;
  publicAccess: boolean;
  dialect: SandboxDialect;
  /** 配置内容指纹:沙箱会话靠它识别“设置被改过”。 */
  revision: string;
}

export const DEFAULT_SANDBOX_WORKSPACE_DIR = "/home/user";
export const DEFAULT_SANDBOX_IDLE_SECONDS = 300;

export class SandboxException extends Error {
  constructor(message: string) { super(message); this.name = "SandboxException"; }
}
export class SandboxAuthException extends SandboxException {
  constructor(readonly code: number, readonly detail: string) {
    super(`Sandbox service rejected the API key (HTTP ${code}): ${detail}`); this.name = "SandboxAuthException";
  }
}
export class SandboxRequestException extends SandboxException {
  constructor(readonly code: number, readonly detail: string) {
    super(`Sandbox service request failed (HTTP ${code}): ${detail}`); this.name = "SandboxRequestException";
  }
}
export class SandboxRedirectException extends SandboxException {
  constructor(readonly code: number, readonly target: string) {
    super(`Sandbox service redirected the request to ${target} (HTTP ${code}). Redirects are not followed to keep credentials safe. Check the API URL and sandbox domain.`);
    this.name = "SandboxRedirectException";
  }
}
export class SandboxAddressException extends SandboxException {
  constructor(readonly address: string) {
    super(`Invalid sandbox address: ${address}`); this.name = "SandboxAddressException";
  }
}
export class SandboxNotFoundException extends SandboxException {
  constructor(readonly sandboxId: string) {
    super(`Sandbox not found: ${sandboxId}`); this.name = "SandboxNotFoundException";
  }
}
export class SandboxLostException extends SandboxException {
  constructor() {
    super("The previous sandbox no longer exists (it expired or was deleted) and all files in it are gone. Nothing was executed. The next call starts in a new, empty sandbox, so recreate any files you need.");
    this.name = "SandboxLostException";
  }
}
export class SandboxBusyException extends SandboxException {
  constructor() {
    super("A command or file operation is still running in the sandbox"); this.name = "SandboxBusyException";
  }
}
export class SandboxUnavailableException extends SandboxException {
  constructor(detail: string) {
    super(`Sandbox is not reachable: ${detail}`); this.name = "SandboxUnavailableException";
  }
}
export class EnvdNotFoundException extends SandboxException {
  constructor(detail: string) {
    super(detail || "Not found"); this.name = "EnvdNotFoundException";
  }
}
export class SandboxConfigError extends Error {
  constructor(message: string) { super(message); this.name = "SandboxConfigError"; }
}
export class SandboxLockedException extends SandboxException {
  constructor() {
    super("Reset the sandbox before changing its service, template or pause behavior");
    this.name = "SandboxLockedException";
  }
}

export type SandboxStatus = "RUNNING" | "PAUSED" | "LOST";

export function sandboxMayBePaused(error: unknown): boolean {
  return error instanceof SandboxUnavailableException
    || (error instanceof SandboxRequestException && error.code === 500);
}

export interface SandboxInput {
  apiUrl?: unknown; domain?: unknown; apiKey?: unknown; template?: unknown;
  workspaceDir?: unknown; idleTimeoutSeconds?: unknown; autoPause?: unknown;
  publicAccess?: unknown; dialect?: unknown;
}

export function normalizeSandboxWorkspaceDir(raw: unknown): string {
  const dir = String(raw ?? "").trim().replace(/\/+$/, "") || "/";
  if (!dir.startsWith("/")) throw new SandboxConfigError("Working directory must be an absolute path");
  return dir;
}

function sandboxRevision(config: Omit<SandboxConnectionConfig, "revision">): string {
  const payload = JSON.stringify([
    config.apiUrl, config.domain, config.apiKey, config.template, config.workspaceDir,
    config.idleTimeoutSeconds, config.autoPause, config.publicAccess, config.dialect,
  ]);
  return createHash("sha256").update(payload).digest("hex").slice(0, 16);
}

export function normalizeSandboxConfig(input: SandboxInput): SandboxConnectionConfig {
  const apiUrl = String(input.apiUrl ?? "").trim().replace(/\/+$/, "");
  if (!apiUrl) throw new SandboxConfigError("Sandbox API URL is required");
  let parsed: URL;
  try { parsed = new URL(apiUrl); } catch { throw new SandboxConfigError(`Invalid sandbox API URL: ${apiUrl}`); }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new SandboxConfigError(`Invalid sandbox API URL: ${apiUrl}`);
  }
  const domain = String(input.domain ?? "").trim().replace(/^https?:\/\//, "").replace(/\/+$/, "");
  if (!domain) throw new SandboxConfigError("Sandbox domain is required");
  const apiKey = String(input.apiKey ?? "").trim();
  if (!apiKey) throw new SandboxConfigError("Sandbox API key is required");
  const template = String(input.template ?? "").trim();
  if (!template) throw new SandboxConfigError("Sandbox template is required");
  const workspaceDir = normalizeSandboxWorkspaceDir(input.workspaceDir === undefined || input.workspaceDir === null || String(input.workspaceDir).trim() === "" ? DEFAULT_SANDBOX_WORKSPACE_DIR : input.workspaceDir);
  const rawIdle = Number(input.idleTimeoutSeconds ?? DEFAULT_SANDBOX_IDLE_SECONDS);
  const idleTimeoutSeconds = Number.isFinite(rawIdle) ? Math.max(1, Math.round(rawIdle)) : DEFAULT_SANDBOX_IDLE_SECONDS;
  const dialect: SandboxDialect = String(input.dialect ?? "E2B").toUpperCase() === "QWEN" ? "QWEN" : "E2B";
  const base = {
    apiUrl, domain, apiKey, template, workspaceDir, idleTimeoutSeconds,
    autoPause: input.autoPause === undefined ? true : Boolean(input.autoPause),
    publicAccess: input.publicAccess === undefined ? false : Boolean(input.publicAccess),
    dialect,
  };
  return { ...base, revision: sandboxRevision(base) };
}

export function sandboxConfigFromRow(raw: unknown): SandboxConnectionConfig | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw) as SandboxInput;
    return normalizeSandboxConfig(parsed);
  } catch {
    return null;
  }
}

export function serializeSandboxConfig(config: SandboxConnectionConfig): string {
  return JSON.stringify({
    apiUrl: config.apiUrl, domain: config.domain, apiKey: config.apiKey, template: config.template,
    workspaceDir: config.workspaceDir, idleTimeoutSeconds: config.idleTimeoutSeconds,
    autoPause: config.autoPause, publicAccess: config.publicAccess, dialect: config.dialect,
  });
}

export function sandboxConfigsEqual(a: SandboxConnectionConfig | null, b: SandboxConnectionConfig | null): boolean {
  return Boolean(a && b && a.revision === b.revision);
}

/** 沙箱身份字段是否相同(不含 workspaceDir / 超时 / apiKey):这些字段一旦变了,
 *  现有沙箱实例无法继续复用,必须先重置沙箱(与安卓 sameSandboxAs 语义一致)。
 *  dialect 对应服务商(E2B / 千问),也必须算进身份。 */
export function sameSandboxAs(a: SandboxConnectionConfig | null, b: SandboxConnectionConfig | null): boolean {
  if (!a || !b) return false;
  return a.apiUrl === b.apiUrl
    && a.domain === b.domain
    && a.template === b.template
    && a.autoPause === b.autoPause
    && a.publicAccess === b.publicAccess
    && a.dialect === b.dialect;
}
