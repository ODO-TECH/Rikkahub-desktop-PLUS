import { describe, expect, it } from "bun:test";
import { join } from "node:path";
import { workspaceCallApprovalReason, type WorkspaceCallContext } from "./approval";

// S5(plan-audit-upgrade §S5,codex「沙盒在则审批松/不在则严」桌面版 + 失败关闭):
//  - 实测边界 enforced → 审批卡保留(知情同意门),但文案如实说明系统会拦、批了也写不进去;
//  - 探针失败/unknown(boundaryActive=false)→ 走普通必审文案(从严,不静默降级)。

// 跨平台绝对路径：Windows 盘符路径在 Linux 会被当成相对目录名拼进 cwd，导致区外变区内。
const BASE_DIR = process.platform === "win32" ? "C:\\rkh-s5-ws" : "/tmp/rkh-s5-ws";
const ROOT = join(BASE_DIR, "root");
const EXEMPT_PREFIX = join(BASE_DIR, "skills");
const CTX_BASE: WorkspaceCallContext = { root: ROOT, cwd: ROOT };
const args = { path: join(BASE_DIR, "outside", "secret.txt") };

describe("S5 沙盒边界 × 审批联动", () => {
  it("边界未生效:区外写 → 普通必审文案", () => {
    const reason = workspaceCallApprovalReason("write", "balanced", args, {
      ...CTX_BASE,
      sandboxBoundaryActive: false,
    });
    expect(reason).not.toBeNull();
    expect(reason).toContain("Writes outside the workspace");
    expect(reason).not.toContain("sandbox boundary");
  });

  it("边界生效:区外写 → 审批卡保留,但文案说明系统会拦、批了无效", () => {
    const reason = workspaceCallApprovalReason("write", "balanced", args, {
      ...CTX_BASE,
      sandboxBoundaryActive: true,
    });
    expect(reason).not.toBeNull(); // 撤销审批卡才是错的:知情同意门要保留
    expect(reason).toContain("sandbox boundary");
    expect(reason).toContain("will not help");
  });

  it("边界生效时区内写仍免审(联动只影响区外)", () => {
    const reason = workspaceCallApprovalReason("write", "balanced", { path: join(ROOT, "a.txt") }, {
      ...CTX_BASE,
      sandboxBoundaryActive: true,
    });
    expect(reason).toBeNull();
  });

  it("探针 unknown(boundaryActive=false)按从严处理,不降级", () => {
    const reason = workspaceCallApprovalReason("write", "balanced", args, {
      ...CTX_BASE,
      sandboxBoundaryActive: false, // unknown 在 sandbox.ts 里同样映射为 false
    });
    expect(reason).toContain("Writes outside the workspace");
  });

  it("缺省 sandboxBoundaryActive(未注入)→ 从严", () => {
    const reason = workspaceCallApprovalReason("write", "balanced", args, CTX_BASE);
    expect(reason).toContain("Writes outside the workspace");
  });

  it("免审批可写前缀在边界生效时仍豁免", () => {
    const reason = workspaceCallApprovalReason("write", "balanced", { path: join(EXEMPT_PREFIX, "a.md") }, {
      root: ROOT,
      cwd: ROOT,
      approvalExemptWritePrefixes: [EXEMPT_PREFIX],
      sandboxBoundaryActive: true,
    });
    expect(reason).toBeNull();
  });

  it("confirm_each 档不受联动影响(恒审批)", () => {
    const reason = workspaceCallApprovalReason("write", "confirm_each", { path: join(ROOT, "a.txt") }, {
      ...CTX_BASE,
      sandboxBoundaryActive: true,
    });
    expect(reason).toBe("");
  });

  it("full_access 档仍免审(既有语义不变)", () => {
    const reason = workspaceCallApprovalReason("write", "full_access", args, {
      ...CTX_BASE,
      sandboxBoundaryActive: false,
    });
    expect(reason).toBeNull();
  });
});