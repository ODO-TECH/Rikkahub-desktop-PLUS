import { describe, expect, test } from "bun:test";
import { buildGroupHistory } from "./history";
import { isReviewPass, parseAssignedTasks, parseGroupCommand, parsePausedAgents } from "./parse";
import { DEFAULT_GROUP_PROMPTS, renderGroupPrompt } from "./prompts";
import type { GroupChat, GroupMember, Message } from "../foundation/types";

const subs: GroupMember[] = [
  { id: "s1", role: "SUB", assistantId: "a1", modelId: null, enabled: true, paused: false },
  { id: "s2", role: "SUB", assistantId: "a2", modelId: null, enabled: true, paused: false },
];
const group: GroupChat = {
  members: [
    { id: "m1", role: "MAIN", assistantId: "a0", modelId: null, enabled: true, paused: false },
    ...subs,
  ],
  phase: "idle",
  planMessageId: null,
  tasks: [],
  reviewerReviewsPlan: false,
};
function msg(parts: Message["parts"], role: Message["role"] = "ASSISTANT", extra: Partial<Message> = {}): Message {
  return { id: crypto.randomUUID(), role, parts, annotations: [], createdAt: new Date().toISOString(), ...extra } as Message;
}
function tool(toolName: string, args: unknown): Message["parts"][number] {
  return { type: "tool", toolCallId: crypto.randomUUID(), toolName, input: JSON.stringify(args), output: "" } as unknown as Message["parts"][number];
}

describe("group chat parse", () => {
  test("parses group commands", () => {
    expect(parseGroupCommand("/plan")).toEqual({ name: "plan" });
    expect(parseGroupCommand("/PAUSE coder")).toEqual({ name: "pause", arg: "coder" });
    expect(parseGroupCommand("/pause")).toBeNull();
    expect(parseGroupCommand("hello")).toBeNull();
  });
  test("detects review pass", () => {
    expect(isReviewPass("PASS")).toBe(true);
    expect(isReviewPass("通过，可以执行")).toBe(true);
    expect(isReviewPass("需要补充测试")).toBe(false);
  });
  test("merges assigned tasks and parses pause_agent", () => {
    const message = msg([
      tool("assign_task", { agent: "1", task: "A", reasoning: "high" }),
      tool("assign_task", { agent: "1", task: "B", reasoning: "low" }),
      tool("assign_task", { agent: "2", task: "C" }),
      tool("pause_agent", { agent: "2" }),
    ]);
    expect(parseAssignedTasks(message, subs)).toEqual([
      { agentId: "s1", task: "A\nB", reasoningLevel: "low" },
      { agentId: "s2", task: "C", reasoningLevel: null },
    ]);
    expect(parsePausedAgents(message, subs)).toEqual(["s2"]);
  });
});

describe("group chat history", () => {
  test("converts other members to user messages and merges adjacent roles", () => {
    const history = buildGroupHistory(
      [
        msg([{ type: "text", text: "do it" }], "USER", { agentId: undefined }),
        msg([{ type: "text", text: "my result" }], "ASSISTANT", { agentId: "s1" }),
        msg([{ type: "text", text: "other result" }, tool("read", {})], "ASSISTANT", { agentId: "s2" }),
        msg([{ type: "text", text: "" }], "ASSISTANT", { agentId: "s2" }),
      ],
      "s1",
      { s2: "Sub Agent: Bob" },
    );
    expect(history).toHaveLength(3);
    expect(history[0].role).toBe("USER");
    expect(history[1].role).toBe("ASSISTANT");
    expect(history[1].agentId).toBe("s1");
    expect(history[2].role).toBe("USER");
    expect(JSON.stringify(history[2].parts)).toContain("Sub Agent: Bob");
  });
  test("turns other assistant messages into user text with tool list", () => {
    const history = buildGroupHistory(
      [msg([{ type: "text", text: "other result" }, tool("read", {})], "ASSISTANT", { agentId: "s2" })],
      "s1",
      { s2: "Sub Agent: Bob" },
    );
    expect(history).toHaveLength(1);
    expect(history[0].role).toBe("USER");
    expect(JSON.stringify(history[0].parts)).toContain("Sub Agent: Bob");
    expect(JSON.stringify(history[0].parts)).toContain("read");
  });
});

describe("group chat prompts", () => {
  test("renders member list variables", () => {
    const text = renderGroupPrompt(DEFAULT_GROUP_PROMPTS.mainPlan, group, "m1", "Main");
    expect(text).toContain("Main Agent");
    expect(text).toContain("(you)");
  });
});
