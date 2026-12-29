// workspace/approval-scope.ts — 会话级"总是允许"与危险项 user-once(S4,plan-audit-upgrade §S4)
//
// 机制来源:
//   - kivio interaction_state.rs:42-77:「总是允许」是内存态,按 (conversationId, toolName)
//     粒度,重启即失效;转授给子进程的批准不可 always-allow。
//   - zcode guarded:危险命令批准为 user-once(单次有效),禁持久化。
//   - dev-workflow.md §7 目标提案:会话级「总是允许」按 `<来源>:<工具名>` 命名。
//
// 本模块只依赖内存 Map,进程重启自然清空;不做任何落库。

/** always-allow 键:会话 + 工具/命令粒度。 */
export interface AlwaysAllowKey {
  conversationId: string;
  /** 工具名(bash / read / mcp__x);bash 细化到首词,见 bashAlwaysAllowKey */
  toolName: string;
  /** bash 专用:命令首词(批过 git clone 不等于批过一切 bash) */
  commandHead?: string;
}

function keyToString(key: AlwaysAllowKey): string {
  return [key.conversationId, key.toolName, key.commandHead ?? ""].join("\u0000");
}

/** bash 的 always-allow 粒度:首个 argv 词(剥掉包装器后)。 */
export function bashAlwaysAllowKey(conversationId: string, commandHead: string): AlwaysAllowKey {
  return { conversationId, toolName: "bash", commandHead: commandHead.toLowerCase() };
}

const ALWAYS_ALLOW = new Set<string>();

/** 登记一次「总是允许」。危险命中项的批准严禁走这里(用 user-once)。 */
export function grantAlwaysAllow(key: AlwaysAllowKey): void {
  ALWAYS_ALLOW.add(keyToString(key));
}

export function isAlwaysAllowed(key: AlwaysAllowKey): boolean {
  return ALWAYS_ALLOW.has(keyToString(key));
}

/** 撤销单个/整个会话(Kivio:重启失效之外,切会话或用户手动清时也走这里)。 */
export function revokeAlwaysAllow(key: AlwaysAllowKey): void {
  ALWAYS_ALLOW.delete(keyToString(key));
}

export function clearAlwaysAllowForConversation(conversationId: string): void {
  const prefix = `${conversationId}\u0000`;
  for (const entry of [...ALWAYS_ALLOW]) {
    if (entry.startsWith(prefix)) ALWAYS_ALLOW.delete(entry);
  }
}

export function clearAllAlwaysAllow(): void {
  ALWAYS_ALLOW.clear();
}

// ── user-once(zcode):危险命令批准只生效一次 ─────────────────────────────────────
// 键 = 会话 + 工具调用 id;批准后可放行该次调用,但不会变成 always-allow 记录。
const USER_ONCE = new Set<string>();

function onceKey(conversationId: string, toolCallId: string): string {
  return `${conversationId}\u0000${toolCallId}`;
}

/** 危险项批准:仅本次调用有效。 */
export function grantUserOnce(conversationId: string, toolCallId: string): void {
  USER_ONCE.add(onceKey(conversationId, toolCallId));
}

export function consumeUserOnce(conversationId: string, toolCallId: string): boolean {
  const key = onceKey(conversationId, toolCallId);
  if (!USER_ONCE.has(key)) return false;
  USER_ONCE.delete(key);
  return true;
}

export function clearAllUserOnce(): void {
  USER_ONCE.clear();
}