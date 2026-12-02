import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { SandboxResourceStatus } from "./resource-policy";

function numericLimit(value: string): number | null {
  if (value.trim() === "max") return null;
  const number = Number(value.trim());
  return Number.isSafeInteger(number) && number > 0 ? number : null;
}

export function parseCgroupLimits(memory: string, pids: string, cpu: string): SandboxResourceStatus {
  const [quota, period] = cpu.trim().split(/\s+/);
  const cpus = quota && quota !== "max" && Number(quota) > 0 && Number(period) > 0 ? Number(quota) / Number(period) : null;
  const memoryBytes = numericLimit(memory);
  const processLimit = numericLimit(pids);
  return {
    mechanism: "cgroup_v2", state: memoryBytes || processLimit || cpus ? "enforced" : "unlimited",
    memoryBytes, processLimit, cpus, countsThreads: true,
    detail: "cgroup v2 task counts include threads; visible ancestor ceilings also apply.",
  };
}

export function cgroupResourceStatus(): SandboxResourceStatus {
  const unavailable: SandboxResourceStatus = {
    mechanism: "cgroup_v2", state: "unknown", memoryBytes: null, processLimit: null,
    cpus: null, countsThreads: true, detail: "Cannot read cgroup v2 resource limits",
  };
  try {
    const membership = readFileSync("/proc/self/cgroup", "utf8").split("\n").find(line => line.startsWith("0::/"));
    if (!membership) return unavailable;
    const relative = membership.slice(4);
    if (relative.split("/").includes("..")) return unavailable;
    const root = "/sys/fs/cgroup";
    let current = join(root, relative);
    let result: SandboxResourceStatus | null = null;
    while (current === root || current.startsWith(root + "/")) {
      const read = (name: string) => { try { return readFileSync(join(current, name), "utf8"); } catch { return ""; } };
      const memory = read("memory.max"), pids = read("pids.max"), cpu = read("cpu.max");
      if (memory || pids || cpu) {
        const limits = parseCgroupLimits(memory, pids, cpu);
        if (!result) result = limits;
        else {
          for (const key of ["memoryBytes", "processLimit", "cpus"] as const) {
            const value = limits[key];
            if (value !== null) result[key] = result[key] === null ? value : Math.min(result[key]!, value);
          }
        }
      }
      if (current === root) break;
      current = dirname(current);
    }
    if (!result) return unavailable;
    result.state = result.memoryBytes || result.processLimit || result.cpus ? "enforced" : "unlimited";
    return result;
  } catch { return unavailable; }
}
