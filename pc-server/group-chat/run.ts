// group-chat/run.ts — 群聊(多 Agent)编排：规划 → 审查 → 用户确认 → 执行/返工 → 审批 → 命令 (对齐 Rikkahub-DC ChatService)
import crypto from "node:crypto";
import type { Assistant, Conversation, GroupChat, GroupMember, GroupTask, GroupTemplate, Message, MessageNode } from "../foundation/types";
import type { Tool as KernelTool, ToolOutput } from "../../agent-kernel/src/types";
import { id, message, textFromParts } from "../foundation/utils";
import { state } from "../persistence/json-store";
import { updateSettings } from "../app-config";
import { getConversation, persistConversation, selectedConversationMessages, flushConvDirtyNow } from "../conversations";
import { checkoutConversation, releaseConversation, registerConversation } from "../conversations/working-set";
import { generating } from "../conversations/generation-state";
import { broadcastConversation, broadcastList, broadcastNodeUpdate } from "../api/sse";
import { findAssistant } from "../conversations/helpers";
import { fetchAuxiliaryText } from "../conversations/auxiliary";
import { conversationMessagesForApi } from "../inference-engine/conversation-encoding";
import type { GroupTurnOptions } from "../engines";
import { normalizeGroupChat, normalizeGroupMembers, resolveGroupMember, mainMember, activeReviewer, subsOf, activeSubs, approverMember } from "./members";
import { groupPrompts, renderGroupPrompt } from "./prompts";
import { isReviewPass, parseAssignedTasks, parsePausedAgents, parseGroupCommand } from "./parse";
import { buildGroupHistory } from "./history";

export const MAX_REVIEW_ROUNDS = 2;
export const MAX_REWORK_ROUNDS = 2;
export const GROUP_DIRECT_MENTION_PROMPT = "## Group Chat\nYou are the {role} \"{name}\" in a group chat. The user is asking you directly; reply directly.";

function roleLabel(member: GroupMember): string {
  return member.role === "MAIN" ? "Main Agent" : member.role === "REVIEWER" ? "Reviewer Agent" : "Sub Agent";
}

function memberName(member: GroupMember, fallbackAssistant?: Assistant): string {
  const assistant = resolveGroupMember(member, fallbackAssistant);
  return assistant?.name?.trim() || roleLabel(member);
}

export function buildGroupLabels(group: GroupChat, fallbackAssistant?: Assistant): Record<string, string> {
  const labels: Record<string, string> = {};
  for (const member of group.members) {
    const name = memberName(member, fallbackAssistant);
    labels[member.id] = `${roleLabel(member)}: ${name || member.id.slice(0, 8)}`;
  }
  return labels;
}

function followMainWorkspace(assistant: Assistant, mainAssistant: Assistant): Assistant {
  if (assistant.workspaceId == null && (!assistant.extraWorkspaceIds || assistant.extraWorkspaceIds.length === 0)) {
    return { ...assistant, workspaceId: mainAssistant.workspaceId ?? null, extraWorkspaceIds: mainAssistant.extraWorkspaceIds ?? [] };
  }
  return assistant;
}

function reasoningLevelFor(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const value = raw.trim().toLowerCase();
  if (!value) return null;
  return value === "auto" ? "AUTO" : value.toUpperCase();
}

function findMessageById(conversation: Conversation, messageId: string | null): Message | null {
  if (!messageId) return null;
  for (const node of conversation.messages) {
    for (const m of node.messages) if (m.id === messageId) return m;
  }
  return null;
}

function findLastSelectedAgentMessage(conversation: Conversation, agentId: string): Message | null {
  const messages = selectedConversationMessages(conversation);
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i]!;
    if (m.role === "ASSISTANT" && m.agentId === agentId) return m;
  }
  return null;
}

// ---------------------------------------------------------------------------
// 群聊内置工具：assign_task / pause_agent（只记录工具调用，执行由用户确认/检查后的编排读取）
// ---------------------------------------------------------------------------
const ASSIGN_TASK_PARAMS = {
  type: "object",
  properties: {
    agent: { type: "string", description: "The sub agent name to assign the task to." },
    task: { type: "string", description: "Concrete task for the sub agent." },
    reasoning: { type: "string", enum: ["auto", "off", "low", "medium", "high", "xhigh"], description: "Optional reasoning level override." },
  },
  required: ["agent", "task"],
} as const;

const PAUSE_AGENT_PARAMS = {
  type: "object",
  properties: { agent: { type: "string", description: "The sub agent name to pause." } },
  required: ["agent"],
} as const;

export function groupToolDeclarations(): any[] {
  return [
    { type: "function", function: { name: "assign_task", description: "Assign a task to a sub agent in the group chat. Only a plan/rework proposal; the user confirms before execution.", parameters: ASSIGN_TASK_PARAMS } },
    { type: "function", function: { name: "pause_agent", description: "Pause a sub agent so it will not be assigned further work.", parameters: PAUSE_AGENT_PARAMS } },
  ];
}

export function groupInlineTools(): KernelTool[] {
  return [
    {
      name: "assign_task",
      description: "Assign a task to a sub agent in the group chat. Only a plan/rework proposal; the user confirms before execution.",
      parameters: ASSIGN_TASK_PARAMS as any,
      orchestrator: true,
      readOnly: true,
      async execute(args): Promise<ToolOutput> {
        const agent = String((args as any)?.agent ?? "").trim();
        return { content: `Recorded assign_task for ${agent || "sub agent"}.`, isError: false };
      },
    },
    {
      name: "pause_agent",
      description: "Pause a sub agent so it will not be assigned further work.",
      parameters: PAUSE_AGENT_PARAMS as any,
      orchestrator: true,
      readOnly: true,
      async execute(args): Promise<ToolOutput> {
        const agent = String((args as any)?.agent ?? "").trim();
        return { content: `Recorded pause_agent for ${agent || "sub agent"}.`, isError: false };
      },
    },
  ];
}

// ---------------------------------------------------------------------------
// 审批 Agent（审查 Agent 存在时由它审批，否则主 Agent 审批）
// ---------------------------------------------------------------------------
function parseApprovalDecision(text: string): { approved: boolean; reason: string } {
  const line = text.split(/\r?\n/).map((s) => s.trim()).find(Boolean) ?? "";
  if (!line) return { approved: false, reason: "审批 Agent 未给出明确结论" };
  const upper = line.toUpperCase();
  if (upper.startsWith("APPROVE")) return { approved: true, reason: "" };
  if (upper.startsWith("DENY")) {
    const ascii = line.indexOf(":");
    const cjk = line.indexOf("：");
    const idx = ascii >= 0 && cjk >= 0 ? Math.min(ascii, cjk) : Math.max(ascii, cjk);
    const reason = idx >= 0 ? line.slice(idx + 1).trim() : line.trim();
    return { approved: false, reason: reason || line.trim() };
  }
  return { approved: false, reason: `审批 Agent 未给出明确结论：${line.slice(0, 200)}` };
}

function makeApprover(conversation: Conversation, requesterName: string, fallbackAssistant: Assistant) {
  return async (declaration: any, args: Record<string, unknown>, callId: string, signal?: AbortSignal): Promise<{ approved: boolean; reason: string }> => {
    const group = normalizeGroupChat(conversation.group) ?? conversation.group;
    if (!group) return { approved: false, reason: "群聊状态不可用" };
    const approver = approverMember(group);
    const approverAssistant = approver ? resolveGroupMember(approver, fallbackAssistant) : null;
    if (!approver || !approverAssistant) return { approved: false, reason: "审批 Agent 没有可用的模型" };
    const modelId = approverAssistant.chatModelId ?? state.settings.chatModelId;
    if (!modelId) return { approved: false, reason: "审批 Agent 没有可用的模型" };
    const prompts = groupPrompts();
    const sys = renderGroupPrompt(prompts.reviewerApproval, group, approver.id, memberName(approver, fallbackAssistant), fallbackAssistant);
    const planMessage = findMessageById(conversation, group.planMessageId);
    const planText = planMessage ? textFromParts(planMessage.parts) : "";
    const toolName = declaration?.name ?? declaration?.function?.name ?? callId;
    const userPrompt = [
      `Work plan:\n${(planText || "(none)").slice(0, 4000)}`,
      "",
      `Requesting member: ${requesterName}`,
      `Tool name: ${toolName}`,
      `Arguments: ${JSON.stringify(args ?? {}).slice(0, 4000)}`,
      "",
      "Decide whether this tool call may run. Reply with one line only: APPROVE or DENY:reason",
    ].join("\n");
    try {
      const text = await fetchAuxiliaryText(modelId, `${sys}\n\n${userPrompt}`, "group_approval", { signal });
      return parseApprovalDecision(text);
    } catch (err) {
      if (signal?.aborted) throw err;
      const reason = err instanceof Error ? err.message : String(err);
      return { approved: false, reason: `审批 Agent 处理失败：${reason}` };
    }
  };
}

// ---------------------------------------------------------------------------
// 单成员回合
// ---------------------------------------------------------------------------
interface MemberTurnSpec {
  assistant: Assistant;
  agentId: string;
  agentName: string;
  labels: Record<string, string>;
  extraSystemPrompt: string;
  directive?: string | null;
  toolDeclarations?: any[];
  inlineTools?: KernelTool[];
  maxSteps?: number;
  disableBuiltins?: boolean;
  approveTool?: GroupTurnOptions["approveTool"];
  groupRole?: string;
}

interface MemberTurnResult {
  message: Message | null;
  text: string;
  failed: boolean;
}

function mergeSystemPrompt(base: string, extra: string): string {
  const a = (base ?? "").trim();
  const b = (extra ?? "").trim();
  return [a, b].filter(Boolean).join("\n\n");
}

async function runMemberTurn(conversation: Conversation, spec: MemberTurnSpec, signal: AbortSignal): Promise<MemberTurnResult> {
  const selected = selectedConversationMessages(conversation);
  const historyMessages = buildGroupHistory(selected, spec.agentId, spec.labels);
  const groupMessages: Message[] = spec.directive
    ? [...historyMessages, message("USER", [{ type: "text", text: spec.directive }])]
    : historyMessages;
  const synthetic: Conversation = {
    ...conversation,
    systemPrompt: null,
    messages: groupMessages.map((msg) => ({ id: id(), messages: [msg], selectIndex: 0 })),
    engineCompactions: null,
    contextBoundaryMessageId: null,
    modeInjectionIds: [],
    lorebookIds: [],
    chatSuggestions: [],
  };
  const assistantForApi: Assistant = { ...spec.assistant, systemPrompt: mergeSystemPrompt(spec.assistant.systemPrompt, spec.extraSystemPrompt) };
  const apiHistory = conversationMessagesForApi(synthetic, assistantForApi, true, false, false);
  const created: { value: { node: MessageNode; message: Message } | null } = { value: null };
  const { generateAnswer } = await import("../conversations/orchestrator");
  const groupOptions: GroupTurnOptions = {
    apiHistory,
    toolDeclarations: spec.toolDeclarations,
    tools: spec.inlineTools,
    maxSteps: spec.maxSteps,
    disableBuiltins: spec.disableBuiltins ?? true,
    skipPreparation: true,
    approveTool: spec.approveTool,
  };
  await generateAnswer(conversation, undefined, {
    assistantOverride: spec.assistant,
    group: groupOptions,
    groupMember: { id: spec.agentId, name: spec.agentName, role: spec.groupRole },
    nested: true,
    signal,
    skipPostTasks: true,
    onMessageCreated: (node, msg) => { created.value = { node, message: msg }; },
  });
  const msg = created.value?.message ?? null;
  const aborted = signal.aborted;
  const hasError = !!msg && msg.parts.some((p: any) => p?.type === "error" || (p?.type === "notice" && String(p?.title ?? "").includes("错误")));
  const annotationError = !!msg && (msg.annotations ?? []).some((a: any) => a?.type === "model_call_error" || a?.type === "error");
  const text = msg ? textFromParts(msg.parts) : "";
  return { message: msg, text, failed: aborted || !msg || hasError || annotationError };
}

function appendGroupNotice(conversation: Conversation, group: GroupChat, fallbackAssistant: Assistant, text: string): void {
  const main = mainMember(group);
  const mainAssistant = main ? resolveGroupMember(main, fallbackAssistant) : null;
  const msg = message("ASSISTANT", [{ type: "text", text }], mainAssistant?.chatModelId ?? null);
  if (main) { msg.agentId = main.id; msg.agentName = memberName(main, fallbackAssistant); msg.agentRole = "MAIN"; }
  conversation.messages.push({ id: id(), messages: [msg], selectIndex: 0 });
  conversation.updateAt = Date.now();
}

function persistAndBroadcast(conversation: Conversation, node?: MessageNode): void {
  conversation.updateAt = Date.now();
  persistConversation(conversation);
  if (node) broadcastNodeUpdate(conversation, node);
  broadcastConversation(conversation);
}

// ---------------------------------------------------------------------------
// 规划阶段
// ---------------------------------------------------------------------------
async function runGroupPlanning(conversation: Conversation, group: GroupChat, fallbackAssistant: Assistant, signal: AbortSignal): Promise<void> {
  group.phase = "planning";
  group.planMessageId = null;
  group.tasks = [];
  conversation.chatSuggestions = [];
  persistAndBroadcast(conversation);
  const main = mainMember(group);
  const mainAssistant = main ? resolveGroupMember(main, fallbackAssistant) : null;
  if (!main || !mainAssistant) {
    group.phase = "idle";
    appendGroupNotice(conversation, group, fallbackAssistant, "群聊缺少主 Agent，无法生成规划。");
    persistAndBroadcast(conversation);
    return;
  }
  const labels = buildGroupLabels(group, fallbackAssistant);
  const prompts = groupPrompts();
  const mainName = memberName(main, fallbackAssistant);
  const activeSubItems = activeSubs(group);
  const hasSubs = activeSubItems.length > 0;
  let directive = hasSubs
    ? "Please first make a work plan for my request and use assign_task to assign tasks to the sub agents. Wait for my confirmation before executing."
    : "Please first make a work plan for my request. Wait for my confirmation before executing.";
  let reviewRound = 0;
  while (true) {
    if (signal.aborted) throw new DOMException("Generation interrupted", "AbortError");
    const planExtra = renderGroupPrompt(hasSubs ? prompts.mainPlan : prompts.mainPlanSolo, group, main.id, mainName, fallbackAssistant);
    const planResult = await runMemberTurn(conversation, {
      assistant: mainAssistant,
      agentId: main.id,
      agentName: mainName,
      labels,
      extraSystemPrompt: planExtra,
      directive,
      toolDeclarations: hasSubs ? groupToolDeclarations() : [],
      inlineTools: hasSubs ? groupInlineTools() : [],
      maxSteps: 1,
      disableBuiltins: true,
      groupRole: "MAIN",
    }, signal);
    if (signal.aborted) throw new DOMException("Generation interrupted", "AbortError");
    if (planResult.failed) {
      group.phase = "idle";
      group.planMessageId = null;
      persistAndBroadcast(conversation);
      return;
    }
    const reviewer = activeReviewer(group);
    if (reviewer && group.reviewerReviewsPlan && reviewRound < MAX_REVIEW_ROUNDS) {
      const reviewerBase = resolveGroupMember(reviewer, fallbackAssistant);
      if (reviewerBase) {
        const reviewerAssistant = followMainWorkspace(reviewerBase, mainAssistant);
        const reviewerName = memberName(reviewer, fallbackAssistant);
        const reviewExtra = renderGroupPrompt(prompts.reviewerReview, group, reviewer.id, reviewerName, fallbackAssistant);
        const reviewResult = await runMemberTurn(conversation, {
          assistant: reviewerAssistant,
          agentId: reviewer.id,
          agentName: reviewerName,
          labels,
          extraSystemPrompt: reviewExtra,
          directive: "Please review the Main Agent's work plan and task assignment.",
          toolDeclarations: [],
          maxSteps: 1,
          disableBuiltins: true,
          groupRole: "REVIEWER",
        }, signal);
        if (signal.aborted) throw new DOMException("Generation interrupted", "AbortError");
        if (reviewResult.failed) {
          group.phase = "idle";
          group.planMessageId = null;
          persistAndBroadcast(conversation);
          return;
        }
        if (!isReviewPass(reviewResult.text)) {
          reviewRound += 1;
          directive = `Reviewer Agent's revision suggestions:\n${reviewResult.text}\nPlease adjust the work plan and task assignment accordingly.`;
          continue;
        }
      }
    }
    break;
  }
  const planMessage = findLastSelectedAgentMessage(conversation, main.id);
  if (!planMessage) {
    group.phase = "idle";
    group.planMessageId = null;
    appendGroupNotice(conversation, group, fallbackAssistant, "群聊规划没有生成有效回复");
    persistAndBroadcast(conversation);
    return;
  }
  group.planMessageId = planMessage.id;
  const pausedIds = parsePausedAgents(planMessage, subsOf(group));
  for (const pausedId of pausedIds) {
    const member = group.members.find((m) => m.id === pausedId && m.role === "SUB");
    if (member) member.paused = true;
  }
  const latestActiveSubs = activeSubs(group);
  if (latestActiveSubs.length > 0) {
    const assigned = parseAssignedTasks(planMessage, latestActiveSubs);
    group.tasks = assigned.length > 0
      ? assigned.map((task) => ({ id: id(), agentId: task.agentId, task: task.task, extraRequirement: "", skipped: false, failed: false, reasoningLevel: task.reasoningLevel }))
      : latestActiveSubs.map((sub) => ({ id: id(), agentId: sub.id, task: "根据主 Agent 的工作规划，完成你负责的部分。", extraRequirement: "", skipped: false, failed: false, reasoningLevel: null }));
  } else {
    group.tasks = [];
  }
  group.phase = "awaiting_plan";
  persistAndBroadcast(conversation);
}

// ---------------------------------------------------------------------------
// 执行阶段
// ---------------------------------------------------------------------------
async function runMainSummaryTurn(conversation: Conversation, group: GroupChat, main: GroupMember, mainAssistant: Assistant, labels: Record<string, string>, fallbackAssistant: Assistant, signal: AbortSignal): Promise<MemberTurnResult> {
  const prompts = groupPrompts();
  const mainName = memberName(main, fallbackAssistant);
  const extra = renderGroupPrompt(prompts.mainSummary, group, main.id, mainName, fallbackAssistant);
  return runMemberTurn(conversation, {
    assistant: mainAssistant,
    agentId: main.id,
    agentName: mainName,
    labels,
    extraSystemPrompt: extra,
    directive: "Please summarize the results and reply to me.",
    toolDeclarations: [],
    disableBuiltins: true,
    groupRole: "MAIN",
  }, signal);
}

async function runGroupExecution(conversation: Conversation, group: GroupChat, fallbackAssistant: Assistant, signal: AbortSignal): Promise<void> {
  try {
    const main = mainMember(group);
    const mainAssistant = main ? resolveGroupMember(main, fallbackAssistant) : null;
    if (!main || !mainAssistant) {
      appendGroupNotice(conversation, group, fallbackAssistant, "群聊缺少主 Agent，无法执行任务。");
      return;
    }
    const labels = buildGroupLabels(group, fallbackAssistant);
    const prompts = groupPrompts();
    const mainName = memberName(main, fallbackAssistant);
    const activeSubItems = activeSubs(group);
    if (activeSubItems.length > 0) {
      let tasks = group.tasks.filter((task) => !task.skipped && activeSubItems.some((m) => m.id === task.agentId));
      if (tasks.length === 0) {
        await runMainSummaryTurn(conversation, group, main, mainAssistant, labels, fallbackAssistant, signal);
        return;
      }
      let reworkRound = 0;
      while (true) {
        if (signal.aborted) throw new DOMException("Generation interrupted", "AbortError");
        const failedAgentIds = new Set<string>();
        const succeededAgentIds = new Set<string>();
        for (const task of tasks) {
          if (signal.aborted) throw new DOMException("Generation interrupted", "AbortError");
          const taskMember = group.members.find((m) => m.id === task.agentId && m.role === "SUB");
          if (!taskMember) { failedAgentIds.add(task.agentId); task.failed = true; continue; }
          if (taskMember.paused) continue;
          const subBase = resolveGroupMember(taskMember, fallbackAssistant);
          if (!subBase) { failedAgentIds.add(task.agentId); task.failed = true; continue; }
          let subAssistant = followMainWorkspace(subBase, mainAssistant);
          const level = reasoningLevelFor(task.reasoningLevel);
          if (level) subAssistant = { ...subAssistant, reasoningLevel: level };
          const subName = memberName(taskMember, fallbackAssistant);
          const extra = renderGroupPrompt(prompts.subWork, group, taskMember.id, subName, fallbackAssistant);
          const prefix = reworkRound > 0
            ? "The Main Agent asks you to rework. Please redo the work according to the requirements below:\n"
            : `It is your turn (Sub Agent "${subName}") to carry out the task assigned by the Main Agent:\n`;
          const directive = prefix + task.task
            + (task.extraRequirement ? `\n\nUser's additional requirement:\n${task.extraRequirement}` : "")
            + "\n\nWhen done, briefly report the result.";
          task.failed = false;
          const result = await runMemberTurn(conversation, {
            assistant: subAssistant,
            agentId: taskMember.id,
            agentName: subName,
            labels,
            extraSystemPrompt: extra,
            directive,
            disableBuiltins: true,
            approveTool: makeApprover(conversation, subName, fallbackAssistant),
            groupRole: "SUB",
          }, signal);
          if (signal.aborted) throw new DOMException("Generation interrupted", "AbortError");
          if (result.failed) {
            failedAgentIds.add(task.agentId);
            task.failed = !taskMember.paused;
          } else {
            succeededAgentIds.add(task.agentId);
            task.failed = false;
          }
          persistAndBroadcast(conversation);
        }
        for (const agentId of succeededAgentIds) {
          if (!failedAgentIds.has(agentId)) {
            for (const t of group.tasks) if (t.agentId === agentId) t.failed = false;
          }
        }
        if (signal.aborted) throw new DOMException("Generation interrupted", "AbortError");
        const failedNames = [...failedAgentIds].map((agentId) => {
          const member = group.members.find((m) => m.id === agentId);
          return member ? memberName(member, fallbackAssistant) : "";
        }).filter(Boolean);
        const checkPrompt = "The sub agents have finished. Please check the results: if all good, reply to me directly; if rework is needed, call assign_task."
          + (failedNames.length > 0 ? ` Note: these sub agents failed: ${failedNames.join(", ")}. You may call assign_task to reassign, or skip them.` : "");
        const checkExtra = renderGroupPrompt(prompts.mainCheck, group, main.id, mainName, fallbackAssistant);
        const checkResult = await runMemberTurn(conversation, {
          assistant: mainAssistant,
          agentId: main.id,
          agentName: mainName,
          labels,
          extraSystemPrompt: checkExtra,
          directive: checkPrompt,
          toolDeclarations: groupToolDeclarations(),
          inlineTools: groupInlineTools(),
          maxSteps: 1,
          disableBuiltins: true,
          groupRole: "MAIN",
        }, signal);
        if (signal.aborted) throw new DOMException("Generation interrupted", "AbortError");
        if (checkResult.failed) return;
        const checkMessage = checkResult.message ? findMessageById(conversation, checkResult.message.id) : null;
        if (!checkMessage) return;
        for (const pausedId of parsePausedAgents(checkMessage, subsOf(group))) {
          const member = group.members.find((m) => m.id === pausedId && m.role === "SUB");
          if (member) member.paused = true;
        }
        const reworkTasks = parseAssignedTasks(checkMessage, activeSubs(group));
        if (reworkTasks.length === 0) break;
        if (reworkRound >= MAX_REWORK_ROUNDS) {
          await runMainSummaryTurn(conversation, group, main, mainAssistant, labels, fallbackAssistant, signal);
          return;
        }
        reworkRound += 1;
        tasks = reworkTasks.map((task) => ({ id: id(), agentId: task.agentId, task: task.task, extraRequirement: "", skipped: false, failed: false, reasoningLevel: task.reasoningLevel }));
        persistAndBroadcast(conversation);
      }
    } else {
      const workExtra = renderGroupPrompt(prompts.mainWork, group, main.id, mainName, fallbackAssistant);
      await runMemberTurn(conversation, {
        assistant: mainAssistant,
        agentId: main.id,
        agentName: mainName,
        labels,
        extraSystemPrompt: workExtra,
        directive: "I have confirmed the work plan. Please start executing it and reply when done.",
        disableBuiltins: true,
        approveTool: makeApprover(conversation, mainName, fallbackAssistant),
        groupRole: "MAIN",
      }, signal);
    }
  } finally {
    group.phase = "idle";
    group.planMessageId = null;
    group.tasks = group.tasks.filter((task) => task.failed);
    persistAndBroadcast(conversation);
  }
}

// ---------------------------------------------------------------------------
// 入口：规划 / 执行 / @直呼成员
// ---------------------------------------------------------------------------
function findDirectMentionMember(conversation: Conversation, group: GroupChat, fallbackAssistant: Assistant): GroupMember | null {
  const selected = selectedConversationMessages(conversation);
  const lastUser = [...selected].reverse().find((m) => m.role === "USER");
  if (!lastUser) return null;
  const text = textFromParts(lastUser.parts).trimStart();
  if (!text.startsWith("@")) return null;
  const match = text.match(/^@([^\s]+)/);
  if (!match) return null;
  const needle = match[1].toLowerCase();
  for (const member of group.members) {
    const assistant = resolveGroupMember(member, fallbackAssistant);
    const name = assistant?.name?.trim().toLowerCase();
    if (name && name === needle) return member;
  }
  return null;
}

export async function runGroupGeneration(initialConversation: Conversation): Promise<void> {
  let checkedOut = false;
  let live = checkoutConversation(initialConversation.id);
  if (live) checkedOut = true;
  if (!live) live = getConversation(initialConversation.id) ?? initialConversation;
  const conversation = live;
  const release = () => { if (checkedOut) { releaseConversation(initialConversation.id); checkedOut = false; } };
  if (generating.has(conversation.id)) { release(); return; }
  const controller = new AbortController();
  generating.set(conversation.id, controller);
  const fallbackAssistant = findAssistant(state.settings.assistantId);
  const group = normalizeGroupChat(conversation.group);
  if (!group) { generating.delete(conversation.id); release(); return; }
  conversation.group = group;
  broadcastList();
  try {
    if (group.phase !== "executing") {
      const mentioned = findDirectMentionMember(conversation, group, fallbackAssistant);
      if (mentioned) {
        group.phase = "idle";
        group.planMessageId = null;
        persistAndBroadcast(conversation);
        const main = mainMember(group);
        const mainAssistant = main ? resolveGroupMember(main, fallbackAssistant) : fallbackAssistant;
        const memberAssistantBase = resolveGroupMember(mentioned, fallbackAssistant);
        if (memberAssistantBase && mainAssistant) {
          const assistant = followMainWorkspace(memberAssistantBase, mainAssistant);
          const name = memberName(mentioned, fallbackAssistant);
          const labels = buildGroupLabels(group, fallbackAssistant);
          const extra = GROUP_DIRECT_MENTION_PROMPT.replaceAll("{role}", roleLabel(mentioned)).replaceAll("{name}", name);
          await runMemberTurn(conversation, {
            assistant,
            agentId: mentioned.id,
            agentName: name,
            labels,
            extraSystemPrompt: extra,
            directive: null,
            disableBuiltins: true,
            approveTool: makeApprover(conversation, name, fallbackAssistant),
            groupRole: mentioned.role,
          }, controller.signal);
        }
        return;
      }
      await runGroupPlanning(conversation, group, fallbackAssistant, controller.signal);
    } else {
      await runGroupExecution(conversation, group, fallbackAssistant, controller.signal);
    }
  } catch (err) {
    if (!controller.signal.aborted) {
      console.warn("[group-chat] generation failed", err);
    }
    if (group.phase !== "executing") {
      group.phase = "idle";
      group.planMessageId = null;
      group.tasks = group.tasks.filter((task) => task.failed);
    }
    persistAndBroadcast(conversation);
  } finally {
    if (generating.get(conversation.id) === controller) {
      generating.delete(conversation.id);
      broadcastList();
      flushConvDirtyNow();
      const fresh = getConversation(conversation.id);
      if (fresh && fresh === conversation) persistConversation(fresh);
    }
    broadcastConversation(conversation);
    release();
  }
}

// ---------------------------------------------------------------------------
// 用户操作：确认规划、任务页、命令、模板
// ---------------------------------------------------------------------------
export function confirmGroupPlanWithConversation(conversation: Conversation, editedPlan?: string | null, tasksInput?: unknown): { ok: boolean; status?: number; error?: string } {
  const group = normalizeGroupChat(conversation.group);
  if (!group) return { ok: false, status: 400, error: "Not a group conversation" };
  conversation.group = group;
  if (group.phase !== "awaiting_plan") return { ok: false, status: 409, error: "Group chat is not awaiting plan confirmation" };
  if (editedPlan != null) {
    const planMessage = findMessageById(conversation, group.planMessageId);
    if (!planMessage) return { ok: false, status: 409, error: "Plan message not found" };
    planMessage.parts = [{ type: "text", text: editedPlan }];
  }
  group.phase = "executing";
  if (Array.isArray(tasksInput)) {
    group.tasks = normalizeTaskInput(tasksInput, group);
  }
  persistAndBroadcast(conversation);
  return { ok: true };
}

export function normalizeTaskInput(raw: unknown[], group: GroupChat): GroupTask[] {
  const result: GroupTask[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const src = item as Record<string, unknown>;
    const agentId = String(src.agentId ?? "").trim();
    if (!agentId) continue;
    const task = String(src.task ?? "").trim();
    if (!task) continue;
    const member = group.members.find((m) => m.id === agentId && m.role === "SUB");
    if (!member) continue;
    result.push({
      id: typeof src.id === "string" && src.id.trim() ? src.id.trim() : id(),
      agentId,
      task,
      extraRequirement: String(src.extraRequirement ?? ""),
      skipped: src.skipped === true,
      failed: src.failed === true,
      reasoningLevel: typeof src.reasoningLevel === "string" && src.reasoningLevel.trim() ? src.reasoningLevel.trim().toLowerCase() : null,
    });
  }
  return result;
}

export function setGroupTasks(conversation: Conversation, tasksInput: unknown[]): boolean {
  const group = normalizeGroupChat(conversation.group);
  if (!group) return false;
  conversation.group = group;
  group.tasks = normalizeTaskInput(tasksInput, group);
  persistAndBroadcast(conversation);
  return true;
}

export function patchGroupChat(conversation: Conversation, patch: { members?: unknown; reviewerReviewsPlan?: unknown }): { ok: boolean; error?: string } {
  let group = normalizeGroupChat(conversation.group);
  if (!group) return { ok: false, error: "Not a group conversation" };
  if (patch.members !== undefined) {
    const members = normalizeGroupMembers(patch.members);
    if (!members.some((m) => m.role === "MAIN")) return { ok: false, error: "The group chat needs a Main Agent" };
    const ordered: GroupMember[] = [];
    const main = members.find((m) => m.role === "MAIN"); if (main) ordered.push(main);
    const reviewer = members.find((m) => m.role === "REVIEWER"); if (reviewer) ordered.push(reviewer);
    for (const m of members) if (m.role === "SUB") ordered.push(m);
    // 保留已有成员的暂停状态
    const old = new Map(group.members.map((m) => [m.id, m]));
    group.members = ordered.map((m) => { const prev = old.get(m.id); return prev ? { ...m, paused: prev.paused } : m; });
  }
  if (typeof patch.reviewerReviewsPlan === "boolean") group.reviewerReviewsPlan = patch.reviewerReviewsPlan;
  group = normalizeGroupChat(group) ?? group;
  conversation.group = group;
  persistAndBroadcast(conversation);
  return { ok: true };
}

export function pauseSubAgent(conversation: Conversation, agentId: string, paused: boolean): boolean {
  const group = normalizeGroupChat(conversation.group);
  if (!group) return false;
  const member = group.members.find((m) => m.id === agentId && m.role === "SUB");
  if (!member) return false;
  member.paused = paused;
  conversation.group = group;
  persistAndBroadcast(conversation);
  return true;
}

function findSubMemberByName(group: GroupChat, rawName: string, fallbackAssistant: Assistant): GroupMember | null {
  const needle = rawName.trim().toLowerCase();
  if (!needle) return null;
  const subs = subsOf(group);
  const withNames = subs.map((member) => ({ member, name: memberName(member, fallbackAssistant).toLowerCase() }));
  let found = withNames.find((x) => x.name === needle)?.member;
  if (!found) found = withNames.find((x) => x.name && needle && (x.name.includes(needle) || needle.includes(x.name)))?.member;
  if (!found && /^\d+$/.test(needle)) {
    const index = Number(needle) - 1;
    if (index >= 0 && index < subs.length) found = subs[index];
  }
  return found ?? null;
}

export function clearGroupPlan(conversation: Conversation): boolean {
  const group = normalizeGroupChat(conversation.group);
  if (!group) return false;
  group.phase = "idle";
  group.planMessageId = null;
  group.tasks = [];
  conversation.group = group;
  persistAndBroadcast(conversation);
  return true;
}

export function prepareGroupTasksRun(conversation: Conversation): { ok: boolean; status?: number; error?: string } {
  const group = normalizeGroupChat(conversation.group);
  if (!group) return { ok: false, status: 400, error: "Not a group conversation" };
  if (!group.tasks.some((t) => !t.skipped)) return { ok: false, status: 400, error: "No tasks to run" };
  group.phase = "executing";
  conversation.group = group;
  persistAndBroadcast(conversation);
  return { ok: true };
}

export function retryFailedSubAgents(conversation: Conversation): { ok: boolean; status?: number; error?: string } {
  const group = normalizeGroupChat(conversation.group);
  if (!group) return { ok: false, status: 400, error: "Not a group conversation" };
  const failed = group.tasks.filter((t) => t.failed);
  if (failed.length === 0) return { ok: false, status: 400, error: "No failed tasks to retry" };
  const activeIds = new Set(activeSubs(group).map((m) => m.id));
  group.tasks = group.tasks.filter((t) => !t.failed || activeIds.has(t.agentId)).map((t) => ({ ...t, failed: false }));
  group.phase = "executing";
  conversation.group = group;
  persistAndBroadcast(conversation);
  return { ok: true };
}

export interface GroupCommandOutcome {
  handled: boolean;
  status?: number;
  command?: string;
  action?: "start" | "stop" | "clear" | "retry" | "tasks" | "pause" | "resume" | "none";
  error?: string;
  group?: GroupChat | null;
}

export function applyGroupCommand(conversation: Conversation, text: string): GroupCommandOutcome {
  if (!conversation.group) return { handled: false };
  const command = parseGroupCommand(text);
  if (!command) return { handled: false };
  const group = normalizeGroupChat(conversation.group);
  if (!group) return { handled: true, status: 400, error: "群聊状态不可用" };
  conversation.group = group;
  const fallbackAssistant = findAssistant(state.settings.assistantId);
  if (command.name === "stop") {
    return { handled: true, command: "stop", action: "stop", group };
  }
  if (command.name === "tasks") {
    return { handled: true, command: "tasks", action: "tasks", group };
  }
  if (command.name === "plan") {
    if (generating.has(conversation.id)) return { handled: true, status: 409, error: "群聊正在运行中" };
    return { handled: true, command: "plan", action: "start", group };
  }
  if (command.name === "retry") {
    if (generating.has(conversation.id)) return { handled: true, status: 409, error: "群聊正在运行中" };
    const prepared = retryFailedSubAgents(conversation);
    if (!prepared.ok) return { handled: true, status: prepared.status ?? 400, error: prepared.error, group: conversation.group };
    return { handled: true, command: "retry", action: "retry", group: conversation.group };
  }
  if (command.name === "clear") {
    clearGroupPlan(conversation);
    return { handled: true, command: "clear", action: "clear", group: conversation.group };
  }
  if (command.name === "pause" || command.name === "resume") {
    const member = findSubMemberByName(group, command.arg ?? "", fallbackAssistant);
    if (!member) return { handled: true, status: 404, error: `找不到子 Agent：${command.arg ?? ""}`, group };
    member.paused = command.name === "pause";
    persistAndBroadcast(conversation);
    return { handled: true, command: command.name, action: command.name, group };
  }
  return { handled: false };
}

// ---------------------------------------------------------------------------
// 群聊创建与模板
// ---------------------------------------------------------------------------
export function createGroupConversation(input: { members?: unknown; title?: unknown; systemPrompt?: unknown; reviewerReviewsPlan?: unknown }): { conversation?: Conversation; error?: string } {
  const members = normalizeGroupMembers(input.members);
  if (!members.some((m) => m.role === "MAIN")) return { error: "The group chat needs a Main Agent" };
  const ordered: GroupMember[] = [];
  const main = members.find((m) => m.role === "MAIN"); if (main) ordered.push(main);
  const reviewer = members.find((m) => m.role === "REVIEWER"); if (reviewer) ordered.push(reviewer);
  for (const m of members) if (m.role === "SUB") ordered.push(m);
  const fallbackAssistant = findAssistant(state.settings.assistantId);
  const mainAssistant = main ? resolveGroupMember(main, fallbackAssistant) : null;
  const now = Date.now();
  const conversationId = id();
  const conversation: Conversation = {
    id: conversationId,
    assistantId: mainAssistant?.id ?? state.settings.assistantId,
    systemPrompt: typeof input.systemPrompt === "string" && input.systemPrompt.trim() ? input.systemPrompt.trim() : null,
    title: typeof input.title === "string" && input.title.trim() ? input.title.trim() : "",
    messages: [],
    chatSuggestions: [],
    isPinned: false,
    createAt: now,
    updateAt: now,
    workspaceId: mainAssistant?.workspaceId ?? null,
    conversationKind: "agent",
    executionMode: "agent",
    workspaceCwd: null,
    engineCompactions: null,
    modeInjectionIds: [],
    lorebookIds: [],
    group: {
      members: ordered,
      phase: "idle",
      planMessageId: null,
      tasks: [],
      reviewerReviewsPlan: input.reviewerReviewsPlan === true,
    },
  };
  registerConversation(conversation);
  persistConversation(conversation);
  return { conversation };
}

export function listGroupTemplates(): GroupTemplate[] {
  const raw = (state.settings as unknown as { groupTemplates?: unknown }).groupTemplates;
  return Array.isArray(raw) ? (raw as GroupTemplate[]) : [];
}

export function saveGroupTemplate(input: { id?: unknown; name?: unknown; members?: unknown }): { template?: GroupTemplate; error?: string } {
  const name = typeof input.name === "string" ? input.name.trim() : "";
  if (!name) return { error: "Template name is required" };
  const members = normalizeGroupMembers(input.members);
  if (!members.some((m) => m.role === "MAIN")) return { error: "The group chat needs a Main Agent" };
  const templates = listGroupTemplates().slice();
  const existingIndex = typeof input.id === "string" ? templates.findIndex((t) => t.id === input.id) : -1;
  if (existingIndex >= 0) {
    const next = { ...templates[existingIndex]!, name, members };
    templates[existingIndex] = next;
    updateSettings({ ...state.settings, groupTemplates: templates } as any);
    return { template: next };
  }
  const template: GroupTemplate = { id: crypto.randomUUID(), name, members };
  templates.push(template);
  updateSettings({ ...state.settings, groupTemplates: templates } as any);
  return { template };
}

export function renameGroupTemplate(templateId: string, nameRaw: unknown): { template?: GroupTemplate; error?: string } {
  const name = typeof nameRaw === "string" ? nameRaw.trim() : "";
  if (!name) return { error: "Template name is required" };
  const templates = listGroupTemplates().slice();
  const index = templates.findIndex((t) => t.id === templateId);
  if (index < 0) return { error: "Template not found" };
  const next = { ...templates[index]!, name };
  templates[index] = next;
  updateSettings({ ...state.settings, groupTemplates: templates } as any);
  return { template: next };
}

export function deleteGroupTemplate(templateId: string): boolean {
  const templates = listGroupTemplates().slice();
  const next = templates.filter((t) => t.id !== templateId);
  if (next.length === templates.length) return false;
  updateSettings({ ...state.settings, groupTemplates: next } as any);
  return true;
}
