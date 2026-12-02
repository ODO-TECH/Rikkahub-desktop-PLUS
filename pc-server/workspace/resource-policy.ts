// Resource ceilings are escape valves for runaway workloads, not scheduling budgets.
// Memory and CPU remain unlimited unless the operator explicitly configures them.
export interface SandboxResourcePolicy {
  processes: number;
  pids: number;
  memoryBytes: number;
  cpus: number;
  requireLinuxResources: boolean;
}

function numberSetting(env: NodeJS.ProcessEnv, key: string, fallback: number, integer = true): number {
  const raw = env[key]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0 || (integer && !Number.isSafeInteger(value))) {
    throw new Error(`${key} must be a non-negative ${integer ? "integer" : "number"}; 0 means unlimited`);
  }
  return value;
}

export function sandboxResourcePolicy(env: NodeJS.ProcessEnv = process.env): SandboxResourcePolicy {
  const memoryMB = numberSetting(env, "RIKKAHUB_SANDBOX_MEMORY_MB", 0);
  if (!Number.isSafeInteger(memoryMB * 1024 * 1024)) throw new Error("Sandbox memory limit is too large");
  const pids = numberSetting(env, "RIKKAHUB_SANDBOX_PIDS", 8192);
  const cpus = numberSetting(env, "RIKKAHUB_SANDBOX_CPUS", 0, false);
  const processes = numberSetting(env, "RIKKAHUB_SANDBOX_PROCESSES", 4096);
  if (processes > 0xffffffff || pids > 0xffffffff) throw new Error("Sandbox process limit is too large");
  return {
    processes, pids, memoryBytes: memoryMB * 1024 * 1024, cpus,
    requireLinuxResources: memoryMB > 0 || cpus > 0 || Boolean(env.RIKKAHUB_CGROUP_PARENT?.trim()) ||
      (Boolean(env.RIKKAHUB_SANDBOX_PIDS?.trim()) && pids > 0),
  };
}

export interface SandboxResourceStatus {
  mechanism: "job_object" | "cgroup_v2" | "none";
  state: "enforced" | "unlimited" | "unavailable" | "unknown";
  memoryBytes: number | null;
  processLimit: number | null;
  /** cgroup pids include threads; Windows Job active-process counts do not. */
  countsThreads: boolean;
  cpus: number | null;
  detail: string;
}
