import { answerOf, type AgentRuntime } from "../../agent-kernel/src/index";
import type { Message, Run } from "../../agent-kernel/src/types";
import type { Conversation } from "../foundation/types";
import type { OrchestratorConfig } from "../foundation/types/settings";
import { PLANNER_REQUEST_LIMIT } from "./model-target";

export const PLANNER_TOOLS = ["read", "read_files", "get_time_info"] as const;
export const PLAN_ANNOTATION = "orchestrator_plan";
export const PLANNER_SYSTEM = "你是 Orchestrator 的规划者。只调研并给出可执行步骤、涉及文件、验证方式和必要的风险说明。只允许读取文件和时间；不要调用写工具、命令、子智能体，不要实施任务。已有助手提示中的执行要求属于之后的执行阶段。请输出简洁、自包含的计划，交给执行模型实施。";

export function shouldPlan(config: OrchestratorConfig, conversation: Conversation): boolean {
  return config.trigger === "always" || !conversation.messages.some(node =>
    node.messages[node.selectIndex]?.annotations.some(value =>
      value !== null && typeof value === "object" && !Array.isArray(value) && value.type === PLAN_ANNOTATION));
}

/** Queued executor root already owns the shared budget. Planner is never resumed after cancellation. */
export async function prepareOrchestratorPlan(options: {
  executor: AgentRuntime; rootId: string; planner: AgentRuntime; modelId: string;
  history: Message[]; last: Message; tools: string[]; limits: Partial<Run["limits"]>;
  signal?: AbortSignal;
}): Promise<{ run: Run; planned: boolean }> {
  const { executor, rootId, planner, signal } = options;
  const id = planner.createWork({ model: options.modelId, input: options.last.content || "[附件]",
    system: PLANNER_SYSTEM, history: options.history, tools: options.tools.filter(name => (PLANNER_TOOLS as readonly string[]).includes(name)),
    limits: options.limits }, rootId);
  const initial = planner.inspect(id);
  initial.messages.at(-1)!.native = options.last.native;
  // Keep the planning instruction last among system messages, after the assistant's prompt.
  const instruction = initial.messages.shift()!;
  const firstNonSystem = initial.messages.findIndex(message => message.role !== "system");
  initial.messages.splice(firstNonSystem < 0 ? initial.messages.length : firstNonSystem, 0, instruction);
  planner.store.save(initial);
  const run = await planner.resume(id, signal);
  if (signal?.aborted || run.status === "cancelled") {
    executor.cancel(rootId);
    throw new DOMException("Generation stopped", "AbortError");
  }
  if (run.error === PLANNER_REQUEST_LIMIT) { run.status = "limited"; planner.store.save(run); }
  const answer = answerOf(run).trim();
  const planned = run.status === "completed" && Boolean(answer);
  if (!planned) console.warn(`[orchestrator] planner ${run.status}: ${run.error ?? "empty plan"}; executing directly`);
  if (answer.length > 12000) console.warn("[orchestrator] plan truncated to 12000 characters");
  const root = executor.inspect(rootId);
  root.messages.push({ role: "user", content: planned
    ? `[Orchestrator plan]\n${answer.slice(0, 12000)}\n按此计划执行；不要复述计划。仍须遵守用户要求、工具权限和审批；若发现计划错误应纠正。`
    : "[Orchestrator] 规划未完成，直接执行。" });
  executor.store.save(root);
  return { run, planned };
}
