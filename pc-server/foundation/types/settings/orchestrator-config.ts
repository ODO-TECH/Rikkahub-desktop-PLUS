export const ORCHESTRATOR_EFFORTS = ["off", "minimal", "low", "medium", "high", "xhigh", "max", "auto"] as const;
export type OrchestratorEffort = (typeof ORCHESTRATOR_EFFORTS)[number];
export type AgentModelPreset = "model" | "orchestrator";

/** Composite presets are host strategies; never put a synthetic ID on the model wire. */
export function effectiveAgentModelPreset(preset: unknown, workspace: boolean, mode: "agent" | "chat"): AgentModelPreset {
  return workspace && mode === "agent" && preset === "orchestrator" ? "orchestrator" : "model";
}

/** PC-only phase routing. Each target owns its provider, credentials and capabilities. */
export interface OrchestratorConfig {
  enabled: boolean;
  plannerModelId: string;
  plannerEffort: OrchestratorEffort;
  executorModelId: string;
  executorEffort: OrchestratorEffort | "";
  plannerMaxRequests: number;
  trigger: "first-turn" | "always";
}

export function defaultOrchestratorConfig(): OrchestratorConfig {
  return { enabled: false, plannerModelId: "", plannerEffort: "high", executorModelId: "",
    executorEffort: "", plannerMaxRequests: 8, trigger: "first-turn" };
}

export function normalizeOrchestratorConfig(raw: unknown): OrchestratorConfig {
  const defaults = defaultOrchestratorConfig();
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return defaults;
  const value = raw as Record<string, unknown>;
  const effort = (input: unknown, fallback: OrchestratorEffort | "") => {
    const text = typeof input === "string" ? input.toLowerCase().trim() : "";
    return ORCHESTRATOR_EFFORTS.includes(text as OrchestratorEffort) ? text as OrchestratorEffort : fallback;
  };
  return {
    enabled: value.enabled === true,
    plannerModelId: typeof value.plannerModelId === "string" ? value.plannerModelId.trim() : "",
    plannerEffort: effort(value.plannerEffort, "high") as OrchestratorEffort,
    executorModelId: typeof value.executorModelId === "string" ? value.executorModelId.trim() : "",
    executorEffort: effort(value.executorEffort, ""),
    plannerMaxRequests: typeof value.plannerMaxRequests === "number" && Number.isInteger(value.plannerMaxRequests)
      && value.plannerMaxRequests >= 1 && value.plannerMaxRequests <= 8 ? value.plannerMaxRequests : 8,
    trigger: value.trigger === "always" ? "always" : "first-turn",
  };
}
