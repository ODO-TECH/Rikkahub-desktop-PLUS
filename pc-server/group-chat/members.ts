// group-chat/members.ts — 群聊成员解析(对齐 Rikkahub-DC GroupChat.kt)
import crypto from "node:crypto";
import type { Assistant, GroupChat, GroupMember, GroupPhase, GroupRole, JsonValue, Model } from "../foundation/types";
import { defaultAssistant } from "../assistants";
import { state } from "../persistence/json-store";

const ROLES: GroupRole[] = ["MAIN", "REVIEWER", "SUB"];
const PHASES: GroupPhase[] = ["idle", "planning", "awaiting_plan", "executing"];

export function groupMemberUuid(role: GroupRole, assistantId: string | null | undefined, modelId: string | null | undefined): string {
  const raw = `${role}:${assistantId ?? modelId ?? ""}`;
  const bytes = crypto.createHash("md5").update(raw).digest();
  bytes[6] = (bytes[6] & 0x0f) | 0x30;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function normalizeGroupMember(raw: unknown): GroupMember | null {
  if (!raw || typeof raw !== "object") return null;
  const item = raw as Record<string, unknown>;
  const role = String(item.role ?? "").toUpperCase() as GroupRole;
  if (!ROLES.includes(role)) return null;
  const assistantId = typeof item.assistantId === "string" && item.assistantId.trim() ? item.assistantId.trim() : null;
  const modelId = typeof item.modelId === "string" && item.modelId.trim() ? item.modelId.trim() : null;
  if (!assistantId && !modelId) return null;
  return {
    id: groupMemberUuid(role, assistantId, modelId),
    role,
    assistantId,
    modelId,
    enabled: item.enabled !== false,
    paused: item.paused === true,
  };
}

export function normalizeGroupMembers(raw: unknown): GroupMember[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const result: GroupMember[] = [];
  for (const item of raw) {
    const member = normalizeGroupMember(item);
    if (!member || seen.has(member.id)) continue;
    seen.add(member.id);
    result.push(member);
  }
  return result;
}

function findProviderModel(modelId: string): Model | null {
  for (const provider of state?.settings?.providers ?? []) {
    const model = (provider.models ?? []).find((m) => m.id === modelId || m.modelId === modelId);
    if (model) return model;
  }
  return null;
}

export function resolveGroupMember(member: GroupMember, fallbackAssistant: Assistant = defaultAssistant()): Assistant | null {
  if (member.assistantId) {
    return state?.settings?.assistants?.find((a) => a.id === member.assistantId) ?? null;
  }
  if (!member.modelId) return null;
  const model = findProviderModel(member.modelId);
  if (!model) return null;
  return {
    ...fallbackAssistant,
    id: model.id,
    chatModelId: model.id,
    name: model.displayName || model.modelId,
    systemPrompt: "",
    workspaceId: null,
    extraWorkspaceIds: [],
  };
}

export function memberAssistant(member: GroupMember, fallbackAssistant?: Assistant): Assistant | null {
  return resolveGroupMember(member, fallbackAssistant);
}

export function memberDisplayName(member: GroupMember, fallbackAssistant?: Assistant): string {
  const assistant = resolveGroupMember(member, fallbackAssistant);
  return assistant?.name?.trim() || "Unnamed Assistant";
}

export function mainMember(group: GroupChat): GroupMember | null {
  return group.members.find((m) => m.role === "MAIN") ?? null;
}
export function reviewerMember(group: GroupChat): GroupMember | null {
  return group.members.find((m) => m.role === "REVIEWER") ?? null;
}
export function activeReviewer(group: GroupChat): GroupMember | null {
  return reviewerMember(group)?.enabled ? reviewerMember(group) : null;
}
export function subsOf(group: GroupChat): GroupMember[] {
  return group.members.filter((m) => m.role === "SUB");
}
export function activeSubs(group: GroupChat): GroupMember[] {
  return group.members.filter((m) => m.role === "SUB" && m.enabled && !m.paused);
}
export function approverMember(group: GroupChat): GroupMember | null {
  return activeReviewer(group) ?? mainMember(group);
}

export function normalizeGroupChat(raw: unknown): GroupChat | null {
  if (!raw || typeof raw !== "object") return null;
  const item = raw as Record<string, unknown>;
  const members = normalizeGroupMembers(item.members);
  if (!members.some((m) => m.role === "MAIN")) return null;
  const phaseRaw = String(item.phase ?? "idle") as GroupPhase;
  const phase = PHASES.includes(phaseRaw) ? phaseRaw : "idle";
  const tasks = Array.isArray(item.tasks)
    ? item.tasks.filter((t): t is Record<string, JsonValue> => !!t && typeof t === "object").map((t) => ({
        id: String(t.id ?? crypto.randomUUID()),
        agentId: String(t.agentId ?? ""),
        task: String(t.task ?? ""),
        extraRequirement: String(t.extraRequirement ?? ""),
        skipped: t.skipped === true,
        reasoningLevel: typeof t.reasoningLevel === "string" ? t.reasoningLevel : null,
        failed: t.failed === true,
      }))
    : [];
  return {
    members,
    phase,
    planMessageId: typeof item.planMessageId === "string" ? item.planMessageId : null,
    tasks,
    reviewerReviewsPlan: item.reviewerReviewsPlan === true,
  };
}
