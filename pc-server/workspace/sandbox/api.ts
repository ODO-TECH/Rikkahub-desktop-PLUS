// workspace/sandbox/api.ts — E2B / 千问 AI 平台控制面客户端(不跟随重定向, 防止凭据外泄)
import {
  SandboxAddressException, SandboxAuthException, SandboxException,
  SandboxNotFoundException, SandboxRedirectException, SandboxRequestException,
  SandboxUnavailableException, type SandboxConnectionConfig, type SandboxDialect, type SandboxStatus,
} from "./config";

export interface E2bSandbox {
  sandboxID: string;
  envdVersion: string;
  envdAccessToken: string | null;
  domain: string | null;
}

const CALL_TIMEOUT_MS = 60_000;
const MAX_ERROR_LENGTH = 500;

function errorDetail(text: string): string {
  let message: string | null = null;
  try {
    const parsed = JSON.parse(text) as { message?: unknown; error?: unknown };
    const rawMessage = typeof parsed?.message === "string" ? parsed.message : typeof parsed?.error === "string" ? parsed.error : null;
    if (rawMessage) message = rawMessage;
  } catch { /* 非 JSON, 取原文 */ }
  return (message ?? text).trim().slice(0, MAX_ERROR_LENGTH) || "no details";
}

function h1(value: unknown): string {
  return typeof value === "string" ? value : value === null || value === undefined ? "" : String(value);
}

function parseSandbox(raw: unknown): E2bSandbox {
  const body = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const sandboxID = h1(body.sandboxID ?? body.sandboxId ?? body.sandbox_id);
  if (!sandboxID) throw new SandboxException("Sandbox service returned no sandbox ID");
  const token = body.envdAccessToken ?? body.envd_access_token;
  const domain = body.domain;
  return {
    sandboxID,
    envdVersion: h1(body.envdVersion ?? body.envd_version),
    envdAccessToken: typeof token === "string" && token ? token : null,
    domain: typeof domain === "string" && domain.trim() ? domain.trim() : null,
  };
}

async function safeFetch(url: string, init: RequestInit): Promise<Response> {
  let response: Response;
  try {
    response = await fetch(url, { ...init, redirect: "manual" });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new SandboxUnavailableException(message);
  }
  if (response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400)) {
    const target = response.headers.get("location") ?? "(unknown location)";
    throw new SandboxRedirectException(response.status, target);
  }
  return response;
}

export class E2bApi {
  private readonly baseUrl: string;
  private readonly dialect: SandboxDialect;

  constructor(private readonly config: SandboxConnectionConfig) {
    let parsed: URL;
    try { parsed = new URL(config.apiUrl); } catch { throw new SandboxAddressException(config.apiUrl); }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new SandboxAddressException(config.apiUrl);
    this.baseUrl = config.apiUrl.replace(/\/+$/, "");
    this.dialect = config.dialect;
  }

  private url(...segments: string[]): string {
    return `${this.baseUrl}/${segments.map((part) => encodeURIComponent(part)).join("/")}`;
  }

  private lifecycleUrl(...segments: string[]): string {
    return this.dialect === "E2B" ? this.url("v2", ...segments) : this.url(...segments);
  }

  private headers(extra?: Record<string, string>): Record<string, string> {
    const headers: Record<string, string> = { ...(extra ?? {}) };
    if (this.dialect === "QWEN") headers.Authorization = `Bearer ${this.config.apiKey}`;
    else headers["X-API-KEY"] = this.config.apiKey;
    return headers;
  }

  private async request(url: string, init: { method: string; body?: unknown; allowStatus?: number[] }): Promise<Response> {
    const headers = this.headers(init.body !== undefined ? { "Content-Type": "application/json" } : undefined);
    const response = await safeFetch(url, {
      method: init.method,
      headers,
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
      signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
    });
    if (init.allowStatus?.includes(response.status)) return response;
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      const detail = errorDetail(text);
      if (response.status === 401 || response.status === 403) throw new SandboxAuthException(response.status, detail);
      throw new SandboxRequestException(response.status, detail);
    }
    return response;
  }

  /** 只读检查地址与 API Key, 不创建 sandbox */
  async verify(): Promise<void> {
    const response = await this.request(`${this.url("v2", "sandboxes")}?limit=1`, { method: "GET" });
    await response.body?.cancel();
  }

  async create(timeoutSeconds: number): Promise<E2bSandbox> {
    const body: Record<string, unknown> = {
      templateID: this.config.template,
      timeout: timeoutSeconds,
      autoPause: this.config.autoPause,
      network: { allowPublicTraffic: this.config.publicAccess },
      metadata: { app: "rikkahub" },
    };
    if (this.dialect === "QWEN") body.secure = true;
    const response = await this.request(this.lifecycleUrl("sandboxes"), { method: "POST", body });
    return parseSandbox(await response.json().catch(() => null));
  }

  async connect(sandboxId: string, timeoutSeconds: number): Promise<E2bSandbox> {
    const response = await this.request(this.lifecycleUrl("sandboxes", sandboxId, "connect"), {
      method: "POST", body: { timeout: timeoutSeconds }, allowStatus: [404],
    });
    if (response.status === 404) throw new SandboxNotFoundException(sandboxId);
    return parseSandbox(await response.json().catch(() => null));
  }

  async setTimeout(sandboxId: string, timeoutSeconds: number): Promise<void> {
    const response = await this.request(this.url("sandboxes", sandboxId, "timeout"), {
      method: "POST", body: { timeout: timeoutSeconds },
    });
    await response.body?.cancel();
  }

  async pause(sandboxId: string): Promise<void> {
    const response = await this.request(this.url("sandboxes", sandboxId, "pause"), {
      method: "POST", body: {}, allowStatus: [404, 409],
    });
    if (response.status === 404) throw new SandboxNotFoundException(sandboxId);
    await response.body?.cancel();
  }

  async kill(sandboxId: string): Promise<void> {
    const response = await this.request(this.url("sandboxes", sandboxId), { method: "DELETE", allowStatus: [404] });
    await response.body?.cancel();
  }

  /** 只读查询状态, 不会唤醒暂停中的 sandbox */
  async status(sandboxId: string): Promise<SandboxStatus> {
    const response = await this.request(this.url("sandboxes", sandboxId), { method: "GET", allowStatus: [404] });
    if (response.status === 404) return "LOST";
    const body = await response.json().catch(() => ({})) as { state?: unknown };
    return body.state === "paused" ? "PAUSED" : "RUNNING";
  }

  async killAbandoned(sandboxId: string): Promise<boolean> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try { await this.kill(sandboxId); return true; } catch { /* retry */ }
    }
    return false;
  }
}
