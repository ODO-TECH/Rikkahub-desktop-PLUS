// group-chat/parse.ts — 群聊命令与工具调用结果解析(对齐 Rikkahub-DC GroupCommand.kt/GroupTasks.kt)
import type { GroupMember, Message, MessagePart } from "../foundation/types";
import { isRecord } from "../foundation/utils";
import { memberDisplayName } from "./members";

export type GroupCommandName = "stop" | "plan" | "clear" | "retry" | "tasks" | "pause" | "resume";
export interface ParsedGroupCommand { name: GroupCommandName; arg?: string; }

export function parseGroupCommand(text: string): ParsedGroupCommand | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith("/")) return null;
  const match = trimmed.match(/^\/([A-Za-z]+)(?:\s+([\s\S]*))?$/);
  if (!match) return null;
  const name = match[1].toLowerCase() as GroupCommandName;
  const arg = (match[2] ?? "").trim();
  if (!["stop", "plan", "clear", "retry", "tasks", "pause", "resume"].includes(name)) return null;
  if ((name === "pause" || name === "resume") && !arg) return null;
  return arg ? { name, arg } : { name };
}

export function isReviewPass(text: string): boolean {
  const upper = text.trim().toUpperCase();
  if (upper.startsWith("PASS")) return true;
  const trimmed = text.trim();
  return ["通过", "同意", "没问题", "无需修改", "审查通过"].some((prefix) => trimmed.startsWith(prefix));
}

function findSubMember(subs: GroupMember[], rawName: string): GroupMember | null {
  const needle = rawName.trim().toLowerCase();
  if (!needle) return null;
  let found = subs.find((m) => memberDisplayName(m).toLowerCase() === needle);
  if (!found) found = subs.find((m) => needle && memberDisplayName(m).toLowerCase().includes(needle));
  if (!found && /^\d+$/.test(needle)) {
    const index = Number(needle) - 1;
    if (index >= 0 && index < subs.length) found = subs[index];
  }
  return found ?? null;
}

function toolCallArgs(part: MessagePart): Record<string, unknown> | null {
  if (!isRecord(part) || part.type !== "tool") return null;
  const raw = String((part as { input?: unknown }).input ?? "").trim();
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return isRecord(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function normalizeReasoning(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const value = raw.trim().toLowerCase();
  if (!["auto", "off", "low", "medium", "high", "xhigh"].includes(value)) return null;
  return value;
}

export interface ParsedAssignedTask { agentId: string; task: string; reasoningLevel: string | null; }

export function parseAssignedTasks(message: Message, subs: GroupMember[]): ParsedAssignedTask[] {
  const merged = new Map<string, ParsedAssignedTask>();
  for (const part of message.parts) {
    if (!isRecord(part) || part.type !== "tool" || part.toolName !== "assign_task") continue;
    const args = toolCallArgs(part);
    if (!args) continue;
    const agentName = String(args.agent ?? "").trim();
    const task = String(args.task ?? "").trim();
    if (!task) continue;
    const member = findSubMember(subs, agentName);
    if (!member) continue;
    const reasoningLevel = normalizeReasoning(args.reasoning);
    const existing = merged.get(member.id);
    if (existing) {
      existing.task = existing.task ? `${existing.task}\n${task}` : task;
      if (reasoningLevel) existing.reasoningLevel = reasoningLevel;
    } else {
      merged.set(member.id, { agentId: member.id, task, reasoningLevel });
    }
  }
  return [...merged.values()];
}

export function parsePausedAgents(message: Message, subs: GroupMember[]): string[] {
  const ids = new Set<string>();
  for (const part of message.parts) {
    if (!isRecord(part) || part.type !== "tool" || part.toolName !== "pause_agent") continue;
    const args = toolCallArgs(part);
    if (!args) continue;
    const member = findSubMember(subs, String(args.agent ?? ""));
    if (member) ids.add(member.id);
  }
  return [...ids];
}
