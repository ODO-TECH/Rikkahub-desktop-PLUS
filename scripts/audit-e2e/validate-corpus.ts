// scripts/audit-e2e/validate-corpus.ts — 离线校验语料与规则表一致(不依赖服务,先跑这个再实机)
import { auditCommand } from "../../pc-server/workspace/command-audit";
import { findDangerousCommandRule } from "../../pc-server/workspace/approval";
import { DANGEROUS_CASES, READONLY_CASES, UNSUPPORTED_CASES, WORKFLOW_CASES, USER_RULES_TEXT, BANNED_ALLOW_RULES } from "./corpus";
import { allowRuleBannedHead, parseAuditRules } from "../../pc-server/workspace/audit-rules";

let fail = 0;

console.log("== 危险规则命中(ruleId 必须精确匹配) ==");
for (const c of DANGEROUS_CASES) {
  const r = findDangerousCommandRule(c.command);
  const ok = r?.id === c.ruleId;
  if (!ok) fail++;
  console.log(`${ok ? "OK  " : "FAIL"} ${c.ruleId.padEnd(22)} got=${(r?.id ?? "-").padEnd(22)} ${JSON.stringify(c.command)}`);
}

console.log("\n== WORKFLOW_ALLOW(balanced 零弹卡) ==");
for (const cmd of WORKFLOW_CASES) {
  const a = auditCommand(cmd);
  const direct = findDangerousCommandRule(cmd);
  const ok = !!a.workflowRule && !direct;
  if (!ok) fail++;
  console.log(`${ok ? "OK  " : "FAIL"} wf=${(a.workflowRule ?? "-").padEnd(24)} risk=${a.risk.padEnd(9)} ${JSON.stringify(cmd)}`);
}

console.log("\n== unsupported(必须必审) ==");
for (const cmd of UNSUPPORTED_CASES) {
  const a = auditCommand(cmd);
  const ok = a.parse === "unsupported";
  if (!ok) fail++;
  console.log(`${ok ? "OK  " : "FAIL"} parse=${a.parse.padEnd(11)} ${JSON.stringify(cmd)}`);
}

console.log("\n== 只读核(零弹卡) ==");
for (const cmd of READONLY_CASES) {
  const a = auditCommand(cmd);
  const ok = a.risk === "read_only" && a.parse === "ok";
  if (!ok) fail++;
  console.log(`${ok ? "OK  " : "FAIL"} risk=${a.risk.padEnd(9)} ${JSON.stringify(cmd)}`);
}

console.log("\n== 用户 DSL 解析 + allow 禁固化 ==");
const parsed = parseAuditRules(USER_RULES_TEXT);
const okRules = parsed.errors.length === 0 && parsed.rules.length === 3;
if (!okRules) fail++;
console.log(`${okRules ? "OK  " : "FAIL"} rules=${parsed.rules.length} errors=${parsed.errors.length}`);
for (const line of BANNED_ALLOW_RULES) {
  const bad = allowRuleBannedHead(line.split(":").slice(2).join(":"));
  const p = parseAuditRules(line);
  const ok = !!bad && p.rules.length === 0 && p.errors.length === 1;
  if (!ok) fail++;
  console.log(`${ok ? "OK  " : "FAIL"} banned=${(bad ?? "-").padEnd(12)} ${line}`);
}

console.log(`\n${fail === 0 ? "ALL GREEN" : `${fail} FAILURES`}`);
process.exit(fail === 0 ? 0 : 1);