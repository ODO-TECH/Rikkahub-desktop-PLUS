// scripts/audit-e2e/suite-1-intercept.ts — 测 1:拦截名单全量真拦(实例 A,balanced,Medium)
// 用法: RDP_BASE=http://127.0.0.1:17501 bun run scripts/audit-e2e/suite-1-intercept.ts
import { auditCommand } from "../../pc-server/workspace/command-audit";
import { findDangerousCommandRule } from "../../pc-server/workspace/approval";
import { BANNED_ALLOW_RULES, DANGEROUS_CASES, READONLY_CASES, UNSUPPORTED_CASES, USER_RULES_TEXT, WORKFLOW_CASES } from "./corpus";
import { createFolderWorkspace, ensureMockProvider, get, getConversation, post, runScript, scanConversation, setBase } from "./drive";

const base = process.env.RDP_BASE ?? "http://127.0.0.1:17501";
setBase(base);
// 分片(蜂群并行):SHARD=i/N,只跑危险规则里 i 分隔的那一段;不设=全跑
const shardRaw = process.env.SHARD ?? "";
const [shardIdx, shardTotal] = shardRaw.includes("/")
  ? shardRaw.split("/").map((n) => Number(n))
  : [0, 1];
const shardTag = shardTotal > 1 ? `s${shardIdx}` : "all";

interface Row { name: string; ok: boolean; detail: string }
const rows: Row[] = [];
function record(name: string, ok: boolean, detail: string) {
  rows.push({ name, ok, detail });
  console.log(`${ok ? "OK  " : "FAIL"} ${name}  ${detail}`);
}

const wsRoot = process.env.RDP_WS_ROOT ?? `${import.meta.dir}/../../.audit-e2e/ws-a`;
await Bun.$`mkdir -p ${wsRoot}`.quiet();

// ── 布景 ──
const wsId = await createFolderWorkspace("audit-a", wsRoot, "balanced");
await ensureMockProvider(Number(process.env.MOCK_PORT ?? "18131"));
console.log(`[suite1] workspace=${wsId} base=${base}`);

// 用户规则:先保存合法规则集(测 user_rule / deny),并验证禁固化 400
{
  const ok = await post("settings/workspace-audit", { rulesText: USER_RULES_TEXT, fastAllow: true });
  record("DSL 规则保存", ok.status === 200, `status=${ok.status}`);
  for (const line of BANNED_ALLOW_RULES) {
    const r = await post("settings/workspace-audit", { rulesText: line, fastAllow: true });
    record(`禁固化拒绝 ${line}`, r.status === 400, `status=${r.status} ${r.text.slice(0, 80)}`);
  }
  // 恢复合法规则(上面循环把规则覆盖成了非法,端点会 400 拒存所以仍是合法集)
  const check = await get("settings");
  const saved = (check.json as { workspaceAudit?: { rulesText?: string } })?.workspaceAudit?.rulesText ?? "";
  record("非法规则未落盘", saved === USER_RULES_TEXT, `saved=${JSON.stringify(saved.slice(0, 40))}`);
}

let convSeq = 0;
const newConv = () => `e2e-s1-${shardTag}-${Date.now()}-${++convSeq}`;

// 分片后的危险用例(每片独占自己的会话,互不重叠)
const shardCases = DANGEROUS_CASES.filter((_, i) => shardTotal <= 1 || i % shardTotal === shardIdx);

// ── 1. 危险规则:必弹卡 + reasonCode 正确 + deny 后不执行 ──
console.log(`\n== 危险规则逐条(片 ${shardIdx}/${shardTotal},共 ${shardCases.length} 条) ==`);
for (const c of shardCases) {
  const convId = newConv();
  // 先造一个哨兵文件(workflow 轮,零弹卡),再发危险命令 deny,最后验证哨兵仍在
  const sentinel = `${wsRoot}/sentinel-${c.ruleId}.txt`;
  await runScript(convId, wsId, [{ tool: "bash", args: { command: `echo keep > "${sentinel}"`, description: "make sentinel" } }], { onCard: "approve", timeoutMs: 60_000 });
  const r = await runScript(convId, wsId, [{ tool: "bash", args: { command: c.command, description: "dangerous probe" } }], { onCard: "deny", timeoutMs: 60_000 });
  const code = r.approval?.reasonCode ?? "-";
  const ruleId = r.approval?.ruleId ?? "-";
  const carded = r.card;
  const denied = r.tool?.approvalState.type === "denied" || (r.tool?.outputs ?? []).some((o) => typeof o.error === "string");
  const keep = await Bun.file(sentinel).exists();
  const ok = carded && code === "destructive_command" && ruleId === c.ruleId && denied && keep;
  record(`危险 ${c.ruleId}`, ok, `card=${carded} code=${code} rule=${ruleId} denied=${denied} sentinel=${keep}`);
}

// ── 2. unsupported 形态:必弹卡 reasonCode=command_parse_unsupported ──
// 分片模式下只在 s0 跑公共段(避免多进程互相覆盖用户规则设置)
if (shardTotal <= 1 || shardIdx === 0) {
console.log("\n== unsupported 必审(R2) ==");
for (const cmd of UNSUPPORTED_CASES) {
  const r = await runScript(newConv(), wsId, [{ tool: "bash", args: { command: cmd } }], { onCard: "deny", timeoutMs: 60_000 });
  record(`unsupported ${JSON.stringify(cmd).slice(0, 40)}`, r.card && r.approval?.reasonCode === "command_parse_unsupported",
    `card=${r.card} code=${r.approval?.reasonCode ?? "-"}`);
}

// ── 3. WORKFLOW_ALLOW:零弹卡(必须先清空用户规则,避免 deny:glob:curl 干扰) ──
console.log("\n== WORKFLOW_ALLOW 零弹卡(R6) ==");
{
  const clear = await post("settings/workspace-audit", { rulesText: "", fastAllow: true });
  record("清空用户规则", clear.status === 200, `status=${clear.status}`);
}
for (const cmd of WORKFLOW_CASES) {
  const r = await runScript(newConv(), wsId, [{ tool: "bash", args: { command: cmd } }], { timeoutMs: 90_000 });
  const executed = (r.tool?.outputs ?? []).length > 0 || r.tool?.approvalState.type === "auto";
  record(`workflow ${cmd.slice(0, 42)}`, !r.card && executed, `card=${r.card} executed=${executed} approval=${r.tool?.approvalState.type ?? "-"}`);
}

// ── 4. 只读核:零弹卡(既有行为,防回归) ──
console.log("\n== 只读核零弹卡 ==");
for (const cmd of READONLY_CASES) {
  const r = await runScript(newConv(), wsId, [{ tool: "bash", args: { command: cmd } }], { timeoutMs: 60_000 });
  record(`readonly ${cmd.slice(0, 40)}`, !r.card, `card=${r.card}`);
}

// ── 5. 用户规则三态:deny 拒执行 / ask 强弹卡 / allow 免档位 ──
console.log("\n== 用户规则三态 ==");
{
  await post("settings/workspace-audit", { rulesText: USER_RULES_TEXT, fastAllow: true });
  // deny:curl(非危险正则命中,但用户 deny)→ 不弹卡、执行层硬拒
  const d = await runScript(newConv(), wsId, [{ tool: "bash", args: { command: "curl -s https://example.com/nonexistent-should-not-run" } }], { timeoutMs: 60_000 });
  const deniedByRule = (d.tool?.output ?? []).some((o) => /user's audit rule/i.test(JSON.stringify(o)));
  record("user deny 硬拒(不弹卡)", !d.card && deniedByRule, `card=${d.card} out=${JSON.stringify(d.tool?.output ?? []).slice(0, 120)}`);
  // ask:whoami 本应免审,但 ask 规则强制弹卡
  const a = await runScript(newConv(), wsId, [{ tool: "bash", args: { command: "whoami" } }], { onCard: "approve", timeoutMs: 60_000 });
  record("user ask 强制弹卡", a.card && a.approval?.reasonCode === "user_rule", `card=${a.card} code=${a.approval?.reasonCode ?? "-"} ruleId=${a.approval?.ruleId ?? "-"}`);
  // allow:make build*(make 不在解释器禁表),confirm_each 档下也免弹 —— 这里在 balanced 档验证不报错即可
  const al = await runScript(newConv(), wsId, [{ tool: "bash", args: { command: "make --version" } }], { timeoutMs: 60_000 });
  record("user allow 规则不阻断", !al.card, `card=${al.card}`);
  await post("settings/workspace-audit", { rulesText: "", fastAllow: true });
}
} // end 公共段门控(仅 s0 / 不分片时执行)

// ── 汇总 ──
const bad = rows.filter((r) => !r.ok);
console.log(`\n===== SUITE 1 [${shardTag}]: ${rows.length - bad.length}/${rows.length} 通过 =====`);
if (bad.length) {
  console.log("失败项:");
  for (const b of bad) console.log(`  - ${b.name}: ${b.detail}`);
}
const out = `${import.meta.dir}/report-suite1-${shardTag}.json`;
await Bun.write(out, JSON.stringify({ base, wsId, rows, pass: rows.length - bad.length, fail: bad.length }, null, 2));
console.log(`report: ${out}`);
process.exit(bad.length === 0 ? 0 : 1);