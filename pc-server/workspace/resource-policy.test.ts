import { describe, expect, test } from "bun:test";
import { sandboxResourcePolicy } from "./resource-policy";
import { parseCgroupLimits } from "./cgroup-status";

describe("permissive sandbox resource policy", () => {
  test("normal development has no memory or CPU quota", () => {
    expect(sandboxResourcePolicy({})).toEqual({
      processes: 4096, pids: 8192, memoryBytes: 0, cpus: 0, requireLinuxResources: false,
    });
  });
  test("explicit quotas require enforcement; zero disables the task ceiling", () => {
    const policy = sandboxResourcePolicy({ RIKKAHUB_SANDBOX_MEMORY_MB: "16384", RIKKAHUB_SANDBOX_CPUS: "8", RIKKAHUB_SANDBOX_PIDS: "0" });
    expect(policy.memoryBytes).toBe(16 * 1024 ** 3);
    expect(policy.cpus).toBe(8);
    expect(policy.pids).toBe(0);
    expect(policy.requireLinuxResources).toBe(true);
    expect(sandboxResourcePolicy({ RIKKAHUB_SANDBOX_PIDS: "0", RIKKAHUB_SANDBOX_PROCESSES: "0" }).requireLinuxResources).toBe(false);
  });
  test("invalid limits never silently become unlimited", () => {
    for (const value of ["-1", "NaN", "Infinity", "1.5", "99999999999999999999"]) {
      expect(() => sandboxResourcePolicy({ RIKKAHUB_SANDBOX_MEMORY_MB: value })).toThrow();
    }
  });
  test("observes cgroup ceilings independently from file confinement", () => {
    const status = parseCgroupLimits("17179869184\n", "8192\n", "800000 100000\n");
    expect(status.state).toBe("enforced");
    expect(status.memoryBytes).toBe(16 * 1024 ** 3);
    expect(status.cpus).toBe(8);
    expect(status.countsThreads).toBe(true);
    expect(parseCgroupLimits("max", "max", "max 100000").state).toBe("unlimited");
  });
});
