import { afterAll, beforeEach, expect, test } from "bun:test";
import { defaultState } from "../../../app-config/defaults";
import { normalizeState } from "../../../persistence/state-load";
import { state, setState } from "../../../persistence/json-store";
import { handleSettingsRoutes } from "../../../api/handlers/settings";
import { filterAnnotationsForAndroid, rewriteAvatarsInSettings } from "../../../backup/export";

const prior = state;
beforeEach(() => setState(defaultState()));
afterAll(() => setState(prior));

test("settings API merges partial changes, preserves them through state reload, and Android export strips PC fields", async () => {
  const post = async (body: unknown) => {
    const request = new Request("http://localhost/api/settings/orchestrator", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return handleSettingsRoutes(request, new URL(request.url), "settings/orchestrator");
  };
  expect((await post({ enabled: true, plannerModelId: "configured-planner", plannerEffort: "xhigh" }))?.status).toBe(200);
  expect((await post({ plannerMaxRequests: 3 }))?.status).toBe(200);
  expect(state.settings.orchestrator).toMatchObject({ enabled: true, plannerModelId: "configured-planner", plannerEffort: "xhigh", plannerMaxRequests: 3 });
  const restored = normalizeState(JSON.parse(JSON.stringify(state)));
  expect(restored.settings.orchestrator).toEqual(state.settings.orchestrator);
  expect(rewriteAvatarsInSettings(restored.settings, {}, "to-pc").orchestrator).toEqual(state.settings.orchestrator);
  expect(rewriteAvatarsInSettings(restored.settings, {}, "to-android").orchestrator).toBeUndefined();
  expect(filterAnnotationsForAndroid([{ type: "orchestrator_plan", plannerRunId: "plan" }, { type: "future-mobile-field" }])).toEqual([{ type: "future-mobile-field" }]);
  expect((await post([]))?.status).toBe(400);
});

test("Agent preset selection preserves the ordinary model for Chat, survives reload, and stays out of Android exports", async () => {
  const assistant=state.settings.assistants[0];
  assistant.chatModelId="ordinary-chat-model";
  const post=async (body:unknown)=>{
    const request=new Request("http://localhost/api/settings/assistant/model",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(body)});
    return handleSettingsRoutes(request,new URL(request.url),"settings/assistant/model");
  };
  expect((await post({assistantId:assistant.id,agentModelPreset:"orchestrator"}))?.status).toBe(200);
  expect(state.settings.assistants[0]).toMatchObject({agentModelPreset:"orchestrator",chatModelId:"ordinary-chat-model"});
  const restored=normalizeState(JSON.parse(JSON.stringify(state)));
  const selected=restored.settings.assistants.find(a=>a.id===assistant.id)!;
  expect(selected.agentModelPreset).toBe("orchestrator");
  expect(rewriteAvatarsInSettings(restored.settings,{},"to-android").assistants.find((a:any)=>a.id===assistant.id).agentModelPreset).toBeUndefined();
  expect(rewriteAvatarsInSettings(restored.settings,{},"to-pc").assistants.find((a:any)=>a.id===assistant.id).agentModelPreset).toBe("orchestrator");
  expect((await post({assistantId:assistant.id,modelId:"ordinary-chat-model"}))?.status).toBe(200);
  expect(state.settings.assistants[0].agentModelPreset).toBe("model");
  expect((await post({assistantId:assistant.id,agentModelPreset:"unknown"}))?.status).toBe(400);
});
