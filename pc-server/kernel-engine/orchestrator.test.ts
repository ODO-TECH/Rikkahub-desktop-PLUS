import { afterAll, beforeEach, expect, test } from "bun:test";
import { defaultAssistant } from "../assistants";
import { defaultState } from "../app-config/defaults";
import { message, id } from "../foundation/utils";
import type { Conversation, Provider } from "../foundation/types";
import type { EngineRunContext } from "../engines";
import { model, provider } from "../model-providers";
import { state, setState } from "../persistence/json-store";
import { defaultOrchestratorConfig } from "../foundation/types/settings/orchestrator-config";
import { KernelStore, AgentRuntime } from "../../agent-kernel/src/index";
import { Semaphore, ToolScheduler } from "../../agent-kernel/src/concurrency";
import { dataDir } from "../foundation/paths";
import { join } from "node:path";
import { runKernelGeneration, kernelRunViews } from "./driver";
import { prepareOrchestratorPlan, shouldPlan } from "./orchestrator";
import { runtimeFor } from "./model-target";
import { openConversationsDb } from "../conversations";

const previous = state;
beforeEach(() => {openConversationsDb();setState(defaultState());});
afterAll(() => setState(previous));

type Behavior = "ok" | "failure" | "retry" | "empty" | "tools" | "abort" | "long";
async function fixture(behavior: Behavior = "ok", type: Provider["type"] = "openai") {
  const calls: { stage: string; body: any; auth: string | null; url: string }[] = [];
  const controller = new AbortController();
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const body = await request.json() as any;
    const stage = body.model === "planner-wire" ? "planner" : "executor";
    calls.push({ stage, body, auth: request.headers.get(type === "claude" && stage === "planner" ? "x-api-key" : "authorization"), url: request.url });
    if (stage === "planner" && behavior === "abort") {
      controller.abort();
      return Response.json({ error: "cancelled" });
    }
    if (stage === "planner" && behavior === "failure") return new Response("PLANNER_UNAVAILABLE", { status: 400 });
    if (stage === "planner" && behavior === "retry") return new Response("PLANNER_UNAVAILABLE", { status: 503 });
    const text = stage === "planner" ? behavior === "empty" ? "" : behavior === "long" ? "p".repeat(15000) : "Read target.ts, implement change, run local tests." : "EXECUTOR_DONE";
    if (stage === "planner" && behavior === "tools") return Response.json({ choices: [{ message: { role: "assistant", content: "",
      tool_calls: [{ id: id(), type: "function", function: { name: "get_time_info", arguments: "{}" } }] }, finish_reason: "tool_calls" }], usage: { prompt_tokens: 11, completion_tokens: 3 } });
    if (stage === "planner" && type === "claude") return Response.json({ content: [{ type: "text", text }], stop_reason: "end_turn", usage: { input_tokens: 11, output_tokens: 3 } });
    return Response.json({ choices: [{ message: { role: "assistant", content: text }, finish_reason: "stop" }], usage: { prompt_tokens: 11, completion_tokens: 3 } });
  } });
  const assistant = defaultAssistant();
  Object.assign(assistant, { streamOutput: false, enableMemory: false, enableRecentChatsReference: false,
    enabledSkills: [], mcpServers: [], maxTokens: 1024, reasoningLevel: "off", agentModelPreset:"orchestrator" });
  const plan = model("planner-wire", "Planner"), exec = model("executor-wire", "Executor");
  plan.abilities = ["REASONING"];
  exec.abilities = ["REASONING"];
  const planner = provider({ id: id(), name: "Planner provider", enabled: true, type, apiKey: "planner-test-key",
    baseUrl: `http://127.0.0.1:${server.port}/v1`, models: [plan] });
  const executor = provider({ id: id(), name: "Executor provider", enabled: true, apiKey: "executor-test-key",
    baseUrl: `http://127.0.0.1:${server.port}/v1`, models: [exec] });
  state.settings.providers = [planner, executor];
  state.settings.assistants = [assistant];
  state.settings.agentLoop.transportRetry = false;
  state.settings.orchestrator = { ...defaultOrchestratorConfig(), enabled: true, plannerModelId: plan.id,
    executorModelId: exec.id, plannerEffort: "high", executorEffort: "low" };
  const user = message("USER", [{ type: "text", text: "Implement the requested task." }]), output = message("ASSISTANT", []);
  const node = { id: id(), selectIndex: 0, messages: [output] };
  const conversation: Conversation = { id: id(), assistantId: assistant.id, title: "Orchestrator test", systemPrompt: null,
    messages: [{ id: id(), selectIndex: 0, messages: [user] }, node], chatSuggestions: [], isPinned: false, createAt: Date.now(), updateAt: Date.now(), executionMode: "agent",workspaceId:"orchestrator-test-workspace" };
  const ctx: EngineRunContext = { conversation, assistant, provider: executor, model: exec, target: { node, message: output },
    executeTool: async () => ({ output: [{ type: "text", text: "read-only result" }] }) };
  const events: any[] = [];
  return { calls, controller, server, ctx, events, plan, exec, planner, executor,
    generate: () => runKernelGeneration(ctx, event => events.push(event), controller.signal),
    views: () => kernelRunViews(output.annotations.filter((a: any) => a.type === "kernel_run").map((a: any) => a.id)),
    close: () => server.stop(true) };
}

test("driver: cross-provider planning precedes execution, limits tools, shares one budget, hides planner text and records total usage", async () => {
  const f = await fixture("ok", "claude");
  try {
    // Explicit executor choice must override the incoming conversation target.
    f.ctx.model = model("conversation-wire", "Conversation model");
    f.ctx.provider = { ...f.executor, apiKey: "conversation-test-key" };
    expect(await f.generate()).toBe("EXECUTOR_DONE");
    expect(f.calls.map(c => c.stage)).toEqual(["planner", "executor"]);
    expect(f.calls[0].auth).toBe("planner-test-key");
    expect(f.calls[1].auth).toBe("Bearer executor-test-key");
    expect(f.calls[0].url).toEndWith("/v1/messages");
    expect(f.calls[1].url).toEndWith("/v1/chat/completions");
    const tools = f.calls[0].body.tools.map((t: any) => t.name);
    expect(tools.every((name: string) => ["read", "read_files", "get_time_info"].includes(name))).toBe(true);
    expect(tools).not.toContain("artifact_read");
    expect(f.calls[1].body.messages.at(-1).content).toContain("[Orchestrator plan]\nRead target.ts");
    expect(f.calls[0].body.thinking).toBeDefined();
    expect(f.calls[1].body.reasoning_effort).toBe("low");
    expect(f.events.some(e => e.kind === "engine_status" && e.status.phase === "planning")).toBe(true);
    expect(f.events.filter(e => e.kind === "text_delta").map(e => e.text).join("")).toBe("EXECUTOR_DONE");
    expect(f.events.find(e => e.kind === "usage").usage).toEqual({ promptTokens: 22, completionTokens: 6, totalTokens: 28 });
    const views = f.views(), root = views.find(run => run.id === run.rootId)!;
    expect(views).toHaveLength(2);
    expect(views.every(run => run.rootId === root.id)).toBe(true);
    expect(f.ctx.target.message.annotations.filter((a: any) => a.type === "kernel_run")).toHaveLength(1);
    expect(f.ctx.target.message.annotations.some((a: any) => a.type === "orchestrator_plan")).toBe(true);
    expect(shouldPlan(state.settings.orchestrator!, f.ctx.conversation)).toBe(false);
    const store = new KernelStore(join(dataDir, "agent-kernel.sqlite"));
    expect(store.budget(root.id)).toMatchObject({ requests: 2, tokens: 28 });
    store.close();
  } finally { f.close(); }
});

for (const mode of ["disabled", "chat", "chat-kind", "ordinary-model", "no-workspace", "missing", "disabled-provider", "first-turn-done"] as const) {
  test(`driver: ${mode} makes one unchanged conversation-model request and one root`, async () => {
    const f = await fixture();
    try {
      const config = state.settings.orchestrator!;
      if (mode === "disabled") config.enabled = false;
      if (mode === "chat") f.ctx.executionMode = "chat";
      if (mode === "chat-kind") f.ctx.conversation.conversationKind = "chat";
      if (mode === "ordinary-model") f.ctx.assistant.agentModelPreset = "model";
      if (mode === "no-workspace") f.ctx.conversation.workspaceId = null;
      if (mode === "missing") config.plannerModelId = "missing";
      if (mode === "disabled-provider") f.planner.enabled = false;
      if (mode === "first-turn-done") f.ctx.conversation.messages[0].messages[0].annotations.push({ type: "orchestrator_plan" });
      expect(await f.generate()).toBe("EXECUTOR_DONE");
      expect(f.calls.map(c => c.stage)).toEqual(["executor"]);
      expect(f.calls[0].body.messages.some((m: any) => String(m.content).includes("[Orchestrator"))).toBe(false);
      expect(f.views()).toHaveLength(1);
      expect(f.events.some(e => e.kind === "engine_status" && e.status.phase === "planning")).toBe(false);
      const store = new KernelStore(join(dataDir, "agent-kernel.sqlite"));
      expect(store.budget(f.views()[0].rootId)).toMatchObject({ requests: 1, tokens: 14 });
      store.close();
    } finally { f.close(); }
  });
}

for (const behavior of ["failure", "empty"] as const) {
  test(`driver: planner ${behavior} falls back, does not mark first-turn successful, and executor still completes`, async () => {
    const f = await fixture(behavior);
    try {
      expect(await f.generate()).toBe("EXECUTOR_DONE");
      expect(f.calls.map(c => c.stage)).toEqual(["planner", "executor"]);
      expect(f.calls[1].body.messages.at(-1).content).toBe("[Orchestrator] 规划未完成，直接执行。");
      expect(shouldPlan(state.settings.orchestrator!, f.ctx.conversation)).toBe(true);
    } finally { f.close(); }
  });
}

test("driver: planner cancellation cancels the queued executor without sending an executor request", async () => {
  const f = await fixture("abort");
  try {
    await expect(f.generate()).rejects.toMatchObject({ name: "AbortError" });
    expect(f.calls.map(c => c.stage)).toEqual(["planner"]);
    expect(f.views().every(run => run.status === "cancelled")).toBe(true);
    expect(f.events.at(-1)).toEqual({ kind: "engine_status", status: { busy: false } });
  } finally { f.close(); }
});

test("driver: planner hard request cap stops read loops without exhausting executor budget or slots", async () => {
  const f = await fixture("tools");
  state.settings.orchestrator!.plannerMaxRequests = 2;
  try {
    expect(await f.generate()).toBe("EXECUTOR_DONE");
    expect(f.calls.map(c => c.stage)).toEqual(["planner", "planner", "executor"]);
    const planner = f.views().find(run => run.model === "planner-wire")!;
    expect(planner.status).toBe("limited");
    const store = new KernelStore(join(dataDir, "agent-kernel.sqlite"));
    expect(store.budget(planner.rootId).requests).toBe(3);
    store.close();
  } finally { f.close(); }
});

test("driver: long plans are capped at 12000 characters before executor injection", async () => {
  const f = await fixture("long");
  try {
    await f.generate();
    const injected = f.calls[1].body.messages.at(-1).content;
    expect(injected).toContain("p".repeat(12000));
    expect(injected).not.toContain("p".repeat(12001));
  } finally { f.close(); }
});

test("trigger respects selected branches and always overrides an existing successful plan", () => {
  const conversation = { messages: [{ selectIndex: 0, messages: [{ annotations: [] }, { annotations: [{ type: "orchestrator_plan" }] }] }] } as unknown as Conversation;
  const config = { ...defaultOrchestratorConfig(), enabled: true };
  expect(shouldPlan(config, conversation)).toBe(true);
  conversation.messages[0].selectIndex = 1;
  expect(shouldPlan(config, conversation)).toBe(false);
  expect(shouldPlan({ ...config, trigger: "always" }, conversation)).toBe(true);
});

test("separate runtimes use shared semaphores and a planner cap also bounds retry requests", async () => {
  const f = await fixture("retry");
  const store = new KernelStore(":memory:");
  const slots = new Semaphore(1), background = new Semaphore(1), scheduler = new ToolScheduler(1);
  const executor = new AgentRuntime({ store, modelSlots: slots, backgroundModelSlots: background,
    toolScheduler: scheduler, artifactPaging: false, provider: { async *stream() {
    yield { type: "response" as const, finish: "stop" as const, message: { role: "assistant" as const, content: "ok" } };
  } } });
  const rootId = executor.create({ model: "executor", input: "task" });
  const planner = runtimeFor(f.ctx, { provider: f.planner, model: f.plan, assistant: f.ctx.assistant }, {
    store, modelSlots: slots, backgroundModelSlots: background, toolScheduler: scheduler,
    artifactPaging: false, beforeRequest: () => {}, isRoot: () => false, requestLimit: 1, retryDelayMs: 0,
  });
  try {
    const result = await prepareOrchestratorPlan({ executor, rootId, planner, modelId: f.plan.modelId,
      history: [], last: { role: "user", content: "task" }, tools: [], limits: { maxRequests: 1 } });
    expect(result.planned).toBe(false);
    expect(f.calls).toHaveLength(1);
    expect(result.run.status).toBe("limited");
    expect(store.budget(rootId).requests).toBe(1);
    expect((await executor.resume(rootId)).status).toBe("completed");
  } finally { store.close(); f.close(); }
});
