// workspace/sandbox/sessions.ts — 云沙箱会话生命周期(创建/唤醒/暂停/过期/丢失)
//
// 与安卓 workspace/.../sandbox/SandboxSessions.kt 对齐:每个 workspace 一把互斥锁,
// 创建/重连/暂停/终止/删除/配置更新都串行化;useSandbox 在锁外捕获 generation,
// 遇到沙箱被外部暂停或不可达时只重连一次,finally 里归还 active 计数并按需缩短超时。
import { getWorkspace, setWorkspaceSandboxState, updateWorkspace } from "../index";
import { E2bApi, type E2bSandbox } from "./api";
import { E2bEnvd } from "./envd";
import {
  SandboxBusyException, SandboxConfigError, SandboxLostException, SandboxNotFoundException,
  SandboxUnavailableException, sandboxMayBePaused,
  type SandboxConnectionConfig, type SandboxStatus,
} from "./config";
import type { Workspace } from "../../foundation/types";

const DEFAULT_OPERATION_MILLIS = 30_000;
const SHORTEN_THRESHOLD_SECONDS = 60;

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

function makeSession(
  config: SandboxConnectionConfig,
  sandbox: E2bSandbox,
  startedAt: number,
  timeoutSeconds: number,
): SandboxSession {
  return {
    config,
    sandbox,
    envd: new E2bEnvd(config, sandbox),
    expiresAt: startedAt + timeoutSeconds * 1000,
  };
}

async function discardSandbox(api: E2bApi, sandboxId: string, reason: string): Promise<never> {
  if (await api.killAbandoned(sandboxId)) throw new SandboxConfigError(reason);
  const prefix = reason.replace(/\.$/, "");
  throw new SandboxConfigError(
    `${prefix}. Its new sandbox ${sandboxId} could not be deleted and may keep costing money. Tell the user to delete it in the console of the sandbox provider.`,
  );
}

async function acquireLocked(
  workspaceId: string,
  config: SandboxConnectionConfig,
  operationMillis: number,
): Promise<SandboxSession> {
  const now = Date.now();
  const operationSeconds = Math.floor(operationMillis / 1000) + 1;
  const idleSeconds = config.idleTimeoutSeconds;
  const state = entryOf(workspaceId);
  const snapshot = storeSnapshot(workspaceId);
  if (!snapshot.exists) throw new SandboxConfigError("Workspace was deleted");

  const cached = state.session;
  if (
    cached
    && cached.config.revision === config.revision
    && cached.expiresAt - now >= (operationSeconds + Math.floor(idleSeconds / 2)) * 1000
  ) {
    return cached;
  }

  const timeoutSeconds = operationSeconds + idleSeconds;
  const api = new E2bApi(config);
  const startedAt = Date.now();
  let sandbox: E2bSandbox;
  if (!snapshot.sandboxId) {
    if (snapshot.revision && snapshot.revision !== config.revision) {
      throw new SandboxConfigError("Workspace settings were changed. Nothing was executed, try again.");
    }
    sandbox = await api.create(timeoutSeconds);
    let saved = false;
    let saveError: unknown = null;
    try {
      saved = setWorkspaceSandboxState(workspaceId, sandbox.sandboxID, config.revision);
    } catch (error) {
      saveError = error;
    }
    if (!saved) {
      const reason = saveError
        ? `Failed to save the new sandbox: ${saveError instanceof Error ? saveError.message : String(saveError)}`
        : "Workspace was deleted";
      await discardSandbox(api, sandbox.sandboxID, reason);
    }
  } else {
    try {
      sandbox = await api.connect(snapshot.sandboxId, timeoutSeconds);
    } catch (error) {
      if (error instanceof SandboxNotFoundException) {
        state.session = null;
        setWorkspaceSandboxState(workspaceId, null, config.revision);
        state.generation += 1;
        throw new SandboxLostException();
      }
      throw error;
    }
  }
  const session = makeSession(config, sandbox, startedAt, timeoutSeconds);
  state.session = session;
  return session;
}

async function isPaused(config: SandboxConnectionConfig, sandbox: E2bSandbox): Promise<boolean> {
  try {
    return (await new E2bApi(config).status(sandbox.sandboxID)) === "PAUSED";
  } catch {
    return false;
  }
}

function needsShortening(state: EntryState, now = Date.now()): boolean {
  const session = state.session;
  if (!session) return false;
  return session.config.dialect !== "QWEN"
    && state.active === 0
    && session.expiresAt - now > (session.config.idleTimeoutSeconds + SHORTEN_THRESHOLD_SECONDS) * 1000;
}

function scheduleShorten(workspaceId: string, state: EntryState): void {
  if (!needsShortening(state)) return;
  void withLock(workspaceId, async () => {
    if (entries.get(workspaceId) !== state || !needsShortening(state)) return;
    const session = state.session;
    if (!session) return;
    const startedAt = Date.now();
    try {
      await new E2bApi(session.config).setTimeout(session.sandbox.sandboxID, session.config.idleTimeoutSeconds);
      state.session = makeSession(session.config, session.sandbox, startedAt, session.config.idleTimeoutSeconds);
    } catch { /* 尽力而为:失败只会晚一点暂停 */ }
  }).catch(() => {});
}

export async function useSandbox<T>(
  workspaceId: string,
  config: SandboxConnectionConfig,
  operationMillis: number,
  block: (session: { envd: E2bEnvd; sandbox: E2bSandbox; config: SandboxConnectionConfig }) => Promise<T>,
): Promise<T> {
  const state = entryOf(workspaceId);
  const generation = state.generation;
  let activeSession = await withLock(workspaceId, async () => {
    if (state.generation !== generation) throw new SandboxLostException();
    const acquired = await acquireLocked(workspaceId, config, operationMillis);
    state.active += 1;
    return acquired;
  });
  try {
    try {
      return await block({ envd: activeSession.envd, sandbox: activeSession.sandbox, config: activeSession.config });
    } catch (error) {
      if (!sandboxMayBePaused(error)) throw error;
      const paused = error instanceof SandboxUnavailableException
        || await isPaused(activeSession.config, activeSession.sandbox);
      if (!paused) throw error;
      const failedSession = activeSession;
      activeSession = await withLock(workspaceId, async () => {
        if (state.generation !== generation) throw new SandboxLostException();
        if (state.session === failedSession) state.session = null;
        return acquireLocked(workspaceId, config, operationMillis);
      });
      return await block({ envd: activeSession.envd, sandbox: activeSession.sandbox, config: activeSession.config });
    }
  } finally {
    await withLock(workspaceId, async () => {
      state.active = Math.max(0, state.active - 1);
    });
    scheduleShorten(workspaceId, state);
  }
}

export async function verifySandboxConfig(config: SandboxConnectionConfig): Promise<void> {
  await new E2bApi(config).verify();
}

export async function pauseWorkspaceSandbox(workspace: Workspace): Promise<void> {
  await withLock(workspace.id, async () => {
    const state = entryOf(workspace.id);
    if (state.active > 0) throw new SandboxBusyException();
    const current = getWorkspace(workspace.id) ?? workspace;
    if (current.type !== "sandbox") return;
    const config = current.sandboxConfig;
    const sandboxId = current.sandboxId;
    if (!config || !sandboxId) return;
    state.session = null;
    try {
      await new E2bApi(config).pause(sandboxId);
    } catch (error) {
      // 404 视为已经不存在:保留 sandboxId,下一次 use 走 connect 404 -> SandboxLost。
      if (!(error instanceof SandboxNotFoundException)) throw error;
    }
  });
}

export async function killWorkspaceSandbox(workspace: Pick<Workspace, "id" | "sandboxId" | "sandboxConfig">): Promise<void> {
  await withLock(workspace.id, async () => {
    const state = entryOf(workspace.id);
    const current = getWorkspace(workspace.id);
    if (!current) return;
    const config = current.sandboxConfig;
    const sandboxId = current.sandboxId;
    if (!sandboxId) return;
    if (!config) throw new SandboxConfigError("Sandbox workspace config is missing");
    state.session = null;
    // api.kill 只把 404 当成功;其他错误必须上抛,DB 里的 sandboxId 保留。
    await new E2bApi(config).kill(sandboxId);
    setWorkspaceSandboxState(workspace.id, null, config.revision);
    state.generation += 1;
  });
}

/** 删除云沙箱工作区:在锁内先终止远端沙箱,成功后再执行 remove(删除工作区行)。
 *  终止失败会抛错且不调用 remove,避免留下仍在计费的孤儿沙箱。 */
export async function deleteWorkspaceSandbox(
  workspaceId: string,
  remove: () => boolean,
): Promise<boolean> {
  return withLock(workspaceId, async () => {
    const state = entryOf(workspaceId);
    const workspace = getWorkspace(workspaceId);
    if (!workspace) return false;
    if (workspace.type === "sandbox" && workspace.sandboxId) {
      const config = workspace.sandboxConfig;
      if (!config) throw new SandboxConfigError("Sandbox workspace config is missing");
      state.session = null;
      await new E2bApi(config).kill(workspace.sandboxId);
    }
    state.session = null;
    state.generation += 1;
    return remove();
  });
}

/** 配置更新与沙箱创建共用同一把锁:等待进行中的创建结束,避免更新与创建竞争。 */
export function updateSandboxWorkspace(
  workspaceId: string,
  patch: Parameters<typeof updateWorkspace>[1],
): Promise<Workspace | null> {
  return withLock(workspaceId, async () => updateWorkspace(workspaceId, patch));
}

export async function sandboxStatusForWorkspace(
  workspace: Pick<Workspace, "id" | "sandboxId" | "sandboxConfig">,
): Promise<SandboxStatus | "NONE"> {
  const current = getWorkspace(workspace.id);
  if (!current || !current.sandboxConfig || !current.sandboxId) return "NONE";
  return new E2bApi(current.sandboxConfig).status(current.sandboxId);
}

export function hasSandboxSession(workspaceId: string): boolean {
  return Boolean(entries.get(workspaceId)?.session);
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
