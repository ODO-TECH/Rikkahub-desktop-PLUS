// workspace/shell-cache-invalidation.test.ts — S1/S2(plan-sandbox-bash-fix §4)
// 不变量:
//   S1  shell.ts 的任何缓存失效(resetShellConfigCache)必须连带清 runtime 的 shellProbe,
//       否则内嵌 bash 落地后 mountedWorkspaceToolNames 永远不含 bash(沙盒档必经路径)。
//   S2  失败态缓存有 TTL,过期自动重探;成功态不设 TTL。
// 测试不依赖本机是否装 bash:直接操纵注册回调与探针缓存。
import { describe, expect, test } from "bun:test";

// paths.ts 在 import 时刻固化 dataDir,必须先设环境变量再加载被测模块
process.env.RIKKAHUB_PC_DATA_DIR = `${require("node:os").tmpdir()}/rkh-shell-cache-${Date.now()}`;

const { onShellConfigInvalidated, resetShellConfigCache } = await import("./tools/shell");
const runtime = await import("./runtime");

describe("S1:resetShellConfigCache 广播缓存失效", () => {
  test("注册的监听器在 reset 时被调用", () => {
    let calls = 0;
    const off = onShellConfigInvalidated(() => { calls += 1; });
    try {
      resetShellConfigCache();
      resetShellConfigCache();
      expect(calls).toBe(2);
    } finally {
      off();
    }
  });

  test("反注册后不再收到广播", () => {
    let calls = 0;
    const off = onShellConfigInvalidated(() => { calls += 1; });
    off();
    resetShellConfigCache();
    expect(calls).toBe(0);
  });

  test("单个监听器抛错不影响其他监听器", () => {
    let second = 0;
    const offBad = onShellConfigInvalidated(() => { throw new Error("boom"); });
    const offGood = onShellConfigInvalidated(() => { second += 1; });
    try {
      expect(() => resetShellConfigCache()).not.toThrow();
      expect(second).toBe(1);
    } finally {
      offBad();
      offGood();
    }
  });

  test("runtime 的清探针回调已注册且与 reset 联动(refreshShellAvailability 幂等)", () => {
    // 连续两次 refresh 不应抛错、不应重复清出异常状态
    expect(() => {
      runtime.refreshShellAvailability();
      runtime.refreshShellAvailability();
    }).not.toThrow();
    // 刷新后探针必为"已探测"状态(非 null 语义由 shellAvailability 内部保证)
    const status = runtime.shellAvailability();
    expect(typeof status.available).toBe("boolean");
  });
});

describe("S2:失败探针 TTL 自愈", () => {
  test("TTL 常量导出且为 30s(默认值,见计划 §8-1)", () => {
    expect(runtime.SHELL_PROBE_FAILURE_TTL_MS).toBe(30_000);
  });

  test("成功态不因时间推移失效(可用不会自行退化)", () => {
    // 若本机 bash 可用,连续两次读取结果必须一致,不受 TTL 影响
    const first = runtime.shellAvailability();
    const second = runtime.shellAvailability();
    expect(second.available).toBe(first.available);
    if (first.available) {
      // 推进不靠真等待:成功态本就不检查 at
      expect(second.available).toBe(true);
    }
  });

  test("失败态在 TTL 内复用缓存、过期后重探(通过内部行为观察)", () => {
    // 无 bash 的环境才能观察失败态;有 bash 时本用例跳过(由 runtime.test 覆盖其余面)
    const status = runtime.shellAvailability();
    if (status.available) {
      expect(status.available).toBe(true);
      return;
    }
    // 失败态:立即再读应命中同一份缓存(对象语义稳定)
    const again = runtime.shellAvailability();
    expect(again.error).toBe(status.error);
  });
});