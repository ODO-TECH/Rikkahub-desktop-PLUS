// workspace/sandbox/sessions.ts — 云沙箱会话生命周期(创建/唤醒/暂停/过期/丢失)
import { getWorkspace, setWorkspaceSandboxState } from "../index";
import { E2bApi, type E2bSandbox } from "./api";
import { E2bEnvd } from "./envd";
import {
  SandboxBusyException, SandboxConfigError, SandboxLostException, SandboxNotFoundException,
  sandboxMayBePaused, type SandboxConnectionConfig, type SandboxStatus,
} from "./config";
import type { Workspace } from "../../foundation/types";

const DEFAULT_OPERATION_MILLIS = 30_000;

interface SandboxSession {
  config: SandboxConnectionConfig;
  sandbox: E2bSandbox;
  envd: E2bEnvd;
  expiresAt: number;
}

interface EntryState {
  session: SandboxSession | null;
  active: number;
  generation: number;
}

const entries = new Map<string, EntryState>();
const locks = new Map<string, Promise<void>>();

function entryOf(workspaceId: string): EntryState {
  let entry = entries.get(workspaceId);
  if (!entry) {
    entry = { session: null, active: 0, generation: 0 };
    entries.set(workspaceId, entry);
  }
  return entry;
}

async function withLock<T>(workspaceId: string, block: () => Promise<T>): Promise<T> {
  const previous = locks.get(workspaceId) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => { release = resolve; });
  const queued = previous.then(() => current);
  locks.set(workspaceId, queued);
  await previous;
  try {
    return await block();
  } finally {
    release();
    if (locks.get(workspaceId) === queued) locks.delete(workspaceId);
  }
}

function storeSnapshot(workspaceId: string): { exists: boolean; sandboxId: string | null; revision: string | null } {
  const workspace = getWorkspace(workspaceId);
  if (!workspace) return { exists: false, sandboxId: null, revision: null };
  return { exists: true, sandboxId: workspace.sandboxId ?? null, revision: workspace.sandboxRevision ?? null };
}

function makeSession(config: SandboxConnectionConfig, sandbox: E2bSandbox, timeoutSeconds: number): SandboxSession {
  return {
    config,
    sandbox,
    envd: new E2bEnvd(config, sandbox),
    expiresAt: Date.now() + timeoutSeconds * 1000,
  };
}

async function acquireLocked(
  workspaceId: string,
  config: SandboxConnectionConfig,
  operationMillis: number,
): Promise<SandboxSession> {
  const now = Date.now();
  const operationSeconds = Math.max(1, Math.ceil(operationMillis / 1000));
  const idleSeconds = config.idleTimeoutSeconds;
  const state = entryOf(workspaceId);
  const gen = state.generation;
  const snapshot = storeSnapshot(workspaceId);
  if (!snapshot.exists) throw new SandboxConfigError("Workspace was deleted");

  const cached = state.session;
  if (
    cached
    && cached.config.revision === config.revision
    && cached.expiresAt - now >= (operationSeconds * 1000 + (idleSeconds * 1000) / 2)
  ) {
    return cached;
  }

  const timeoutSeconds = operationSeconds + idleSeconds;
  const api = new E2bApi(config);
  let sandbox: E2bSandbox;
  if (!snapshot.sandboxId) {
    if (snapshot.revision && snapshot.revision !== config.revision) {
      throw new SandboxConfigError("Workspace settings were changed. Nothing was executed, try again.");
    }
    sandbox = await api.create(timeoutSeconds);
    try {
      setWorkspaceSandboxState(workspaceId, sandbox.sandboxID, config.revision);
      if (state.generation !== gen) throw new SandboxConfigError("Workspace was deleted");
    } catch (error) {
      await api.killAbandoned(sandbox.sandboxID);
      throw error;
    }
  } else {
    try {
      sandbox = await api.connect(snapshot.sandboxId, timeoutSeconds);
    } catch (error) {
      if (error instanceof SandboxNotFoundException) {
        setWorkspaceSandboxState(workspaceId, null, config.revision);
        state.generation += 1;
        state.session = null;
        throw new SandboxLostException();
      }
      throw error;
    }
  }
  const session = makeSession(config, sandbox, timeoutSeconds);
  state.session = session;
  return session;
}

async function acquire(workspaceId: string, config: SandboxConnectionConfig, operationMillis: number): Promise<SandboxSession> {
  return withLock(workspaceId, () => acquireLocked(workspaceId, config, operationMillis));
}

async function shortenTimeout(session: SandboxSession, idleSeconds: number): Promise<void> {
  try {
    await new E2bApi(session.config).setTimeout(session.sandbox.sandboxID, idleSeconds);
    session.expiresAt = Date.now() + idleSeconds * 1000;
  } catch { /* 尽力而为 */ }
}

export async function useSandbox<T>(
  workspaceId: string,
  config: SandboxConnectionConfig,
  operationMillis: number,
  block: (session: { envd: E2bEnvd; sandbox: E2bSandbox; config: SandboxConnectionConfig }) => Promise<T>,
): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const state = entryOf(workspaceId);
    const session = await acquire(workspaceId, config, operationMillis);
    state.active += 1;
    try {
      return await block({ envd: session.envd, sandbox: session.sandbox, config });
    } catch (error) {
      lastError = error;
      if (attempt === 0 && sandboxMayBePaused(error)) {
        let paused = false;
        try {
          const snapshot = storeSnapshot(workspaceId);
          if (snapshot.sandboxId) paused = (await new E2bApi(config).status(snapshot.sandboxId)) === "PAUSED";
        } catch { /* ignore */ }
        if (paused) {
          state.session = null;
          continue;
        }
      }
      throw error;
    } finally {
      state.active = Math.max(0, state.active - 1);
      if (state.active === 0) void shortenTimeout(session, config.idleTimeoutSeconds);
    }
  }
  throw lastError;
}

export async function verifySandboxConfig(config: SandboxConnectionConfig): Promise<void> {
  await new E2bApi(config).verify();
}

export async function pauseWorkspaceSandbox(workspace: Workspace): Promise<void> {
  const config = workspace.sandboxConfig;
  const sandboxId = workspace.sandboxId;
  if (!config || !sandboxId) return;
  const state = entryOf(workspace.id);
  if (state.active > 0) throw new SandboxBusyException();
  const api = new E2bApi(config);
  try {
    await api.pause(sandboxId);
  } catch (error) {
    if (!(error instanceof SandboxNotFoundException)) throw error;
    setWorkspaceSandboxState(workspace.id, null, config.revision);
    state.generation += 1;
  }
  state.session = null;
}

export async function killWorkspaceSandbox(workspace: Pick<Workspace, "id" | "sandboxId" | "sandboxConfig">): Promise<void> {
  const config = workspace.sandboxConfig;
  const sandboxId = workspace.sandboxId;
  const state = entryOf(workspace.id);
  if (config && sandboxId) {
    try { await new E2bApi(config).kill(sandboxId); } catch { /* 已不存在也当作成功 */ }
  }
  if (getWorkspace(workspace.id)) setWorkspaceSandboxState(workspace.id, null, config?.revision ?? null);
  state.generation += 1;
  state.session = null;
}

export async function sandboxStatusForWorkspace(
  workspace: Pick<Workspace, "sandboxId" | "sandboxConfig">,
): Promise<SandboxStatus | "NONE"> {
  if (!workspace.sandboxConfig || !workspace.sandboxId) return "NONE";
  try {
    return await new E2bApi(workspace.sandboxConfig).status(workspace.sandboxId);
  } catch {
    return "NONE";
  }
}

export function hasSandboxSession(workspaceId: string): boolean {
  const snapshot = storeSnapshot(workspaceId);
  return Boolean(snapshot.sandboxId);
}

export function forgetWorkspaceSandbox(workspaceId: string): void {
  entries.delete(workspaceId);
  locks.delete(workspaceId);
}

export function forgetSandboxSessions(): void {
  entries.clear();
  locks.clear();
}

export const SANDBOX_DEFAULT_OPERATION_MILLIS = DEFAULT_OPERATION_MILLIS;
