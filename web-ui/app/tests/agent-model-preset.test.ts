import {expect,test} from "bun:test";
import {effectiveAgentModelPreset} from "@server/foundation/types/settings/orchestrator-config";

test("composite Agent model applies only to workspace Agent; switching to Chat preserves an ordinary-model fallback",()=>{
  expect(effectiveAgentModelPreset("orchestrator",true,"agent")).toBe("orchestrator");
  expect(effectiveAgentModelPreset("orchestrator",true,"chat")).toBe("model");
  expect(effectiveAgentModelPreset("orchestrator",false,"agent")).toBe("model");
  expect(effectiveAgentModelPreset("orchestrator",false,"chat")).toBe("model");
  expect(effectiveAgentModelPreset("model",true,"agent")).toBe("model");
  expect(effectiveAgentModelPreset(undefined,true,"agent")).toBe("model");
});
