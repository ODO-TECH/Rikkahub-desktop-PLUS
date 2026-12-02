import { AgentRuntime, type RuntimeOptions } from "../../agent-kernel/src/runtime";
import type { Assistant, Model, Provider } from "../foundation/types";
import type { EngineRunContext } from "../engines";
import { findModelStrict } from "../model-providers";
import { DesktopProvider } from "./provider";
import type { ModelRequest } from "../../agent-kernel/src/types";
import { estimateTokens } from "../../agent-kernel/src/context";

export interface ModelTarget { provider: Provider; model: Model; assistant: Assistant }

export function resolveTarget(base: Assistant, modelId: string | undefined, effort: string | undefined,
  lookup: (id: string) => { provider: Provider; model: Model } | null = findModelStrict): ModelTarget | null {
  if (!modelId?.trim()) return null;
  const found = lookup(modelId.trim());
  if (!found || !found.provider.enabled || found.model.type !== "CHAT") return null;
  return { ...found, assistant: { ...base, ...(effort ? { reasoningLevel: effort } : {}) } };
}

export const PLANNER_REQUEST_LIMIT = "Orchestrator planner request limit reached";
export interface RuntimeDeps extends Omit<RuntimeOptions, "provider" | "childModels"> {
  beforeRequest: (request: ModelRequest) => void;
  isRoot: (id?: string) => boolean;
  requestLimit?: number;
}

/** Does not recover: the host alone recovers once before scheduling any runs. */
export function runtimeFor(base: EngineRunContext, target: ModelTarget, deps: RuntimeDeps): AgentRuntime {
  const { beforeRequest, isRoot, requestLimit, ...options } = deps;
  let requests = 0;
  const provider = new DesktopProvider({ ...base, ...target }, request => {
    // Includes retries and compaction requests, before any network operation.
    if (requestLimit !== undefined && requests++ >= requestLimit) throw new Error(PLANNER_REQUEST_LIMIT);
    beforeRequest(request);
  }, isRoot);
  return new AgentRuntime({ ...options, provider, childModels: [target.model.modelId],
    ...(requestLimit === undefined ? {} : {
      // Checked before reserve(), including compaction and transport retries, so a
      // blocked request cannot consume the executor's shared request/token budget.
      countTokens: (messages, tools) => requests >= requestLimit
        // The kernel rejects an oversized reservation as limited and releases
        // acquired slots. Throwing from the estimator would bypass that release.
        ? Number.MAX_SAFE_INTEGER
        : (options.countTokens ?? estimateTokens)(messages, tools),
      beforeStep: run => {
        if (requests >= requestLimit) throw new Error(PLANNER_REQUEST_LIMIT);
        options.beforeStep?.(run);
      },
    }),
  });
}
