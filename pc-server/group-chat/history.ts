// group-chat/history.ts — 群聊历史角色转换与相邻合并(对齐 Rikkahub-DC GroupHistory.kt)
import type { Message, MessagePart } from "../foundation/types";
import { isRecord, textFromParts } from "../foundation/utils";

export function buildGroupHistory(messages: Message[], currentAgentId: string, labels: Record<string, string>): Message[] {
  const converted: Message[] = [];
  for (const msg of messages) {
    const cloned: Message = { ...msg, parts: [...msg.parts] };
    if (msg.role !== "ASSISTANT" || !msg.agentId || msg.agentId === currentAgentId) {
      converted.push(cloned);
      continue;
    }
    const text = textFromParts(msg.parts as never);
    const tools = msg.parts
      .filter((p) => isRecord(p) && p.type === "tool")
      .map((p) => String((p as { toolName?: unknown }).toolName ?? ""))
      .filter(Boolean);
    if (!text && tools.length === 0) continue;
    const label = labels[msg.agentId] ?? msg.agentName ?? "其他成员";
    let content = `【${label}】\n${text}`;
    if (tools.length > 0) content += `${text ? "\n" : ""}（使用了工具：${tools.join("、")}）`;
    converted.push({
      ...msg,
      role: "USER",
      parts: [{ type: "text", text: content }],
      agentId: undefined,
      agentName: undefined,
      agentRole: undefined,
    });
  }
  const merged: Message[] = [];
  for (const msg of converted) {
    const prev = merged[merged.length - 1];
    if (prev && prev.role === msg.role && msg.role !== "SYSTEM") {
      const gap: MessagePart = { type: "text", text: "\n\n" };
      prev.parts = [...prev.parts, gap, ...msg.parts];
    } else {
      merged.push({ ...msg, parts: [...msg.parts] });
    }
  }
  return merged;
}
