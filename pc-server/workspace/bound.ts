// workspace/bound.ts — 助手级多工作区绑定(对齐安卓 Assistant.workspaceId / extraWorkspaceIds)
//
// 语义:
// - 主工作区 = 会话容器绑定的工作区(conversation.workspaceId),没有则回退助手绑定的 workspaceId;
// - 附加工作区支持所有工作区类型(默认工作区 / 本机目录 / ssh / sandbox);
//   主工作区可以是任意一个,未被选作主工作区的默认工作区也可作附加工作区;
// - 只有一个可用工作区时,workspace_* 工具声明与历史完全一致(不加 workspace 参数);
// - 多个可用时,每个工具新增必填 workspace 参数,值为 '<name>#<id 前 8 位>' 标签。
import type { Assistant, Conversation, Workspace } from "../foundation/types";
import { getWorkspace, workspaceStatus, workspaceUnavailableReasonOf } from "./index";

export interface BoundWorkspaceEntry {
  workspace: Workspace;
  label: string;
  primary: boolean;
  available: boolean;
  unavailableReason: string | null;
}

export function workspaceLabel(workspace: Pick<Workspace, "id" | "name">): string {
  return `${workspace.name}#${workspace.id.slice(0, 8)}`;
}

export function isRemoteWorkspaceType(type: Workspace["type"]): boolean {
  return type === "ssh" || type === "sandbox";
}

export function isExtraWorkspaceType(type: Workspace["type"]): boolean {
  return type === "managed" || type === "folder" || type === "ssh" || type === "sandbox";
}

function unavailableReasonOf(workspace: Workspace): string | null {
  const remoteReason = workspaceUnavailableReasonOf(workspace);
  if (remoteReason) return remoteReason;
  if (workspace.type === "folder" && workspace.trustedAt == null) {
    return "the workspace folder has not been trusted yet — the user must confirm trust first";
  }
  if (workspaceStatus(workspace) === "missing") {
    if (workspace.type === "ssh") return `the SSH workspace binding is not usable (${workspace.root})`;
    if (workspace.type === "sandbox") return `the cloud sandbox configuration is incomplete (${workspace.root})`;
    return `the workspace root folder is missing (${workspace.root})`;
  }
  return null;
}

export function boundWorkspacesOf(
  conversation: Pick<Conversation, "workspaceId"> | null | undefined,
  assistant?: Pick<Assistant, "workspaceId" | "extraWorkspaceIds"> | null,
): BoundWorkspaceEntry[] {
  const out: BoundWorkspaceEntry[] = [];
  const seen = new Set<string>();
  const push = (workspace: Workspace | null, primary: boolean) => {
    if (!workspace || seen.has(workspace.id)) return;
    seen.add(workspace.id);
    const reason = unavailableReasonOf(workspace);
    out.push({ workspace, label: workspaceLabel(workspace), primary, available: reason === null, unavailableReason: reason });
  };
  const primaryId = conversation?.workspaceId ?? assistant?.workspaceId ?? null;
  if (primaryId) push(getWorkspace(primaryId), true);
  const extras = Array.isArray(assistant?.extraWorkspaceIds) ? assistant!.extraWorkspaceIds : [];
  for (const extraId of extras) {
    if (!extraId || seen.has(extraId)) continue;
    const workspace = getWorkspace(extraId);
    if (!workspace || !isExtraWorkspaceType(workspace.type)) continue;
    push(workspace, false);
  }
  return out;
}

export function readyBoundWorkspaces(
  conversation: Pick<Conversation, "workspaceId"> | null | undefined,
  assistant?: Pick<Assistant, "workspaceId" | "extraWorkspaceIds"> | null,
): BoundWorkspaceEntry[] {
  return boundWorkspacesOf(conversation, assistant).filter((entry) => entry.available);
}

export type WorkspaceSelectorResult =
  | { ok: true; entry: BoundWorkspaceEntry; entryCount: number }
  | { ok: false; error: string };

/** 根据 args.workspace 标签/id/name 选出目标工作区;只有主工作区没有选择器时也运行。
 *  多个可用工作区却未指定或指定不存在 → 返回可进模型上下文的错误文案。 */
export function selectBoundWorkspace(
  conversation: Pick<Conversation, "workspaceId"> | null | undefined,
  assistant: Pick<Assistant, "workspaceId" | "extraWorkspaceIds"> | null | undefined,
  selector: unknown,
): WorkspaceSelectorResult {
  const all = boundWorkspacesOf(conversation, assistant);
  const ready = all.filter((entry) => entry.available);
  const raw = typeof selector === "string" ? selector.trim() : "";
  if (!ready.length) {
    const reasons = all.map((entry) => `${entry.label}: ${entry.unavailableReason ?? "unavailable"}`);
    return { ok: false, error: `Workspace tools are unavailable: ${reasons.join("; ") || "the workspace bound to this conversation no longer exists"}.` };
  }
  if (raw) {
    const match = ready.find((entry) =>
      entry.label === raw || entry.workspace.id === raw || entry.workspace.name === raw);
    if (!match) {
      const labels = ready.map((entry) => entry.label).join(", ");
      return { ok: false, error: `Unknown workspace '${raw}'. Available workspaces: ${labels}. Use the label in the workspace argument.` };
    }
    return { ok: true, entry: match, entryCount: ready.length };
  }
  if (ready.length === 1) return { ok: true, entry: ready[0], entryCount: 1 };
  const labels = ready.map((entry) => entry.label).join(", ");
  return { ok: false, error: `Multiple workspaces are bound. Provide the required 'workspace' argument with one of: ${labels}.` };
}
