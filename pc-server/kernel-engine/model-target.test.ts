import { expect, test } from "bun:test";
import { defaultAssistant } from "../assistants";
import { model, provider } from "../model-providers";
import { resolveTarget } from "./model-target";
import { normalizeOrchestratorConfig } from "../foundation/types/settings/orchestrator-config";

test("target strictly resolves the configured provider/model and only overrides reasoning", () => {
  const assistant = defaultAssistant(), selected = model("planner", "Planner");
  const host = provider({ id: "planner-host", name: "Planner host", baseUrl: "http://127.0.0.1", enabled: true, models: [selected] });
  const target = resolveTarget(assistant, selected.id, "high", id => id === selected.id ? { provider: host, model: selected } : null)!;
  expect(target.provider).toBe(host);
  expect(target.model).toBe(selected);
  expect(target.assistant).toEqual({ ...assistant, reasoningLevel: "high" });
  expect(target.assistant).not.toBe(assistant);
  expect(assistant.reasoningLevel).not.toBe("high");
  expect(resolveTarget(assistant, "missing", "high", () => null)).toBeNull();
  expect(resolveTarget(assistant, "", "high", () => { throw new Error("must not resolve Auto"); })).toBeNull();
  expect(resolveTarget(assistant, selected.id, "", () => ({ provider: host, model: selected }))!.assistant).toEqual(assistant);
  expect(resolveTarget(assistant, selected.id, "", () => ({ provider: { ...host, enabled: false }, model: selected }))).toBeNull();
  expect(resolveTarget(assistant, selected.id, "", () => ({ provider: host, model: { ...selected, type: "EMBEDDING" } }))).toBeNull();
});

test("old or malformed settings stay disabled and normalize to bounded defaults", () => {
  expect(normalizeOrchestratorConfig(undefined)).toEqual({ enabled: false, plannerModelId: "", plannerEffort: "high",
    executorModelId: "", executorEffort: "", plannerMaxRequests: 8, trigger: "first-turn" });
  expect(normalizeOrchestratorConfig({ enabled: "true", plannerEffort: "unknown", plannerMaxRequests: 500, trigger: "sometimes" }))
    .toEqual(normalizeOrchestratorConfig(undefined));
  expect(normalizeOrchestratorConfig({ enabled: true, plannerEffort: "XHIGH", executorEffort: "LOW", plannerMaxRequests: 2,
    plannerModelId: " configured-id ", trigger: "always" })).toMatchObject({ enabled: true, plannerEffort: "xhigh",
      executorEffort: "low", plannerMaxRequests: 2, plannerModelId: "configured-id", trigger: "always" });
});
