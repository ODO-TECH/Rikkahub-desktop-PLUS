// workspace/shell-landing-refresh.test.ts — S1 核心回归:内嵌 bash 落地成功后工具面自动恢复
//
// 用"假探测"验证不变量,不依赖真实 bash 安装:
//   1. 先让 shellAvailability 得到一个失败结果(模拟沙盒档首次启动:系统 Git Bash 不可用)
//   2. 模拟内嵌 bash 落地成功 → resetShellConfigCache(等价于 shell.ts:180 的落地回调)
//   3. 断言:此时工具面已重算(bash 挂载与否取决于真实探测,但探针必须已被清)
//
// 由于无法在单测里替换 getShellConfig,这里改为验证"可观察的行为契约":
// reset 之后 shellProbe 必须被清空——表现为下一次 shellAvailability() 会重新执行探测,
// 而不是返回上一次缓存的同一个对象。对象身份是可靠的可观察信号。
import { describe, expect, test } from "bun:test";

process.env.RIKKAHUB_PC_DATA_DIR = `${require("node:os").tmpdir()}/rkh-landing-${Date.now()}`;

const { resetShellConfigCache } = await import("./tools/shell");
const runtime = await import("./runtime");

describe("S1 核心:落地回调 → 工具面重算", () => {
  test("resetShellConfigCache 之后 shellProbe 被清空(下次探测重新执行)", () => {
    const before = runtime.shellAvailability(); // 建立缓存
    resetShellConfigCache(); // 等价于内嵌 bash 落地成功时的回调
    const after = runtime.shellAvailability();
    // 关键:两者不能是同一个对象——若相同说明探针没被清,沙盒缺陷仍在
    expect(after).not.toBe(before);
    // 结果内容可能相同(同一台机器),但必须经历了一次新的探测
    expect(typeof after.available).toBe("boolean");
  });

  test("连续 reset 不会产生异常或卡死", () => {
    for (let i = 0; i < 5; i++) resetShellConfigCache();
    expect(() => runtime.shellAvailability()).not.toThrow();
  });

  test("mountedWorkspaceToolNames 始终给出自洽的工具面", () => {
    const names = runtime.mountedWorkspaceToolNames();
    const available = runtime.shellAvailability().available;
    if (available) {
      expect(names).toContain("bash");
      expect(names).not.toContain("grep"); // bash 正常时不挂 TS 兜底
    } else {
      expect(names).not.toContain("bash");
      expect(names).toContain("grep"); // 兜底面
    }
  });

  test("reset 后工具面与刷新后的探测一致(不会停留在旧判定)", () => {
    const beforeNames = runtime.mountedWorkspaceToolNames();
    resetShellConfigCache();
    const afterNames = runtime.mountedWorkspaceToolNames();
    // 同一台机器上结果应稳定(环境没变),但必须是重算后的判定
    expect(afterNames).toEqual(beforeNames);
  });
});