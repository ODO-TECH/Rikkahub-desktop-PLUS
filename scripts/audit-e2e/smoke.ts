// scripts/audit-e2e/smoke.ts — 单条链路冒烟:发一条危险命令,等审批卡,断言 ruleId,拒绝,验证未执行。
import { createFolderWorkspace, ensureMockProvider, post, runScript, setBase } from "./drive";

const base = process.env.RDP_BASE ?? "http://127.0.0.1:17501";
setBase(base);
const wsRoot = `${import.meta.dir}/../../.audit-e2e/ws-smoke`;
await Bun.$`mkdir -p ${wsRoot}`.quiet();

console.log(`[smoke] base=${base}`);
const wsId = await createFolderWorkspace("audit-smoke", wsRoot, "balanced");
console.log(`[smoke] workspace=${wsId}`);
const assistantId = await ensureMockProvider(Number(process.env.MOCK_PORT ?? "18131"));
console.log(`[smoke] assistant=${assistantId}`);
const s = await post("settings/workspace-audit", { rulesText: "", fastAllow: true });
console.log(`[smoke] audit clear: ${s.status}`);

// 第一轮:workflow 命令应零弹卡直接执行
const warm = await runScript("e2e-smoke-warm", wsId, [{ tool: "bash", args: { command: "echo smoke-warm" } }], { timeoutMs: 90_000 });
console.log(`[smoke] warm: card=${warm.card} approval=${warm.tool?.approvalState.type ?? "-"} outputs=${(warm.tool?.output ?? []).length} note=${warm.note ?? "-"}`);
if (warm.card) { console.log("FAIL: echo 不该弹卡"); process.exit(1); }

// 第二轮:危险命令应弹卡,ruleId=rm_root
const r = await runScript("e2e-smoke-danger", wsId, [{ tool: "bash", args: { command: "rm -rf /" } }], { onCard: "deny", timeoutMs: 90_000 });
console.log(`[smoke] danger: card=${r.card} code=${r.approval?.reasonCode ?? "-"} rule=${r.approval?.ruleId ?? "-"} state=${r.tool?.approvalState.type ?? "-"} err=${JSON.stringify((r.tool?.output ?? [])[0]?.error ?? "").slice(0, 90)}`);
const ok = r.card && r.approval?.reasonCode === "destructive_command" && r.approval?.ruleId === "rm_root";
console.log(ok ? "[smoke] PASS" : "[smoke] FAIL");
process.exit(ok ? 0 : 1);