import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { defaultState } from "../app-config/defaults";
import { state, setState, flushSaveState } from "../persistence/json-store";
import { startAlphaDemo } from "./demo";

const previous = state;
const previousDemo = process.env.RIKKAHUB_ALPHA_DEMO;
beforeEach(() => setState(defaultState()));
afterEach(() => flushSaveState());
afterAll(() => {
  setState(previous);
  if (previousDemo === undefined) delete process.env.RIKKAHUB_ALPHA_DEMO;
  else process.env.RIKKAHUB_ALPHA_DEMO = previousDemo;
});

async function mockRequest(body: object) {
  const response = await fetch(`${state.settings.providers[0].baseUrl}/chat/completions`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ stream: false, ...body }),
  });
  return { status: response.status, body: await response.json() as any };
}

test("normal startup never installs demo models or enables Orchestrator", () => {
  delete process.env.RIKKAHUB_ALPHA_DEMO;
  const before = structuredClone(state.settings);
  expect(startAlphaDemo()).toBeUndefined();
  expect(state.settings).toEqual(before);
});

test("explicit demo seeds local targets once and preserves settings on restart", () => {
  process.env.RIKKAHUB_ALPHA_DEMO = "1";
  const first = startAlphaDemo()!;
  try {
    expect(state.settings.orchestrator).toMatchObject({ enabled: true, plannerModelId: "demo-planner-model",
      executorModelId: "demo-executor-model", trigger: "first-turn" });
    expect(state.settings.providers[0].models).toHaveLength(3);
    expect(state.settings.assistants[0].agentModelPreset).toBe("orchestrator");
    state.settings.orchestrator!.enabled = false;
    state.settings.orchestrator!.trigger = "always";
    state.settings.assistants[0].agentModelPreset = "model";
  } finally { first.stop(true); }
  const restarted = startAlphaDemo()!;
  try { expect(state.settings.orchestrator).toMatchObject({ enabled: false, trigger: "always" });
    expect(state.settings.assistants[0].agentModelPreset).toBe("model"); }
  finally { restarted.stop(true); }
});

test("offline planner researches once; executor handles the original task after plan injection, including non-streaming tools", async () => {
  process.env.RIKKAHUB_ALPHA_DEMO = "1";
  const server = startAlphaDemo()!;
  const user = { role: "user", content: "tool" };
  const tools = [{ type: "function", function: { name: "get_time_info" } }];
  try {
    const first = await mockRequest({ model: "demo-planner", messages: [user], tools });
    expect(first.body.choices[0].finish_reason).toBe("tool_calls");
    const plan = await mockRequest({ model: "demo-planner", tools, messages: [user,
      first.body.choices[0].message, { role: "tool", content: "time result" }] });
    expect(plan.body.choices[0].message.content).toContain("RikkaHub 本地规划");
    expect(plan.body.choices[0].message.tool_calls).toBeUndefined();
    const executor = await mockRequest({ model: "demo-executor", tools,
      messages: [user, { role: "user", content: "[Orchestrator plan]\nplan instructions" }] });
    expect(executor.body.choices[0].message.tool_calls[0].function.name).toBe("get_time_info");
    const failure = await mockRequest({ model: "demo-planner", tools, messages: [{ role: "user", content: "plannerfail" }] });
    expect(failure.status).toBe(400);
  } finally { server.stop(true); }
});
