// workspace/user-audit-rules.ts — 用户自定义审核规则的运行时求值(S4 收口)
//
// 为什么单独成文件:判定要同时被 tools/approval.ts(ask 弹卡)与 workspace/runtime.ts
// (deny 硬拒)消费,后者不能反向 import 前者(成环)。本文件只做"读 settings + 缓存 + 求值",
// 匹配/解析的纯逻辑在 workspace/audit-rules.ts。
//
// 语义(plan-audit-upgrade §S4,对齐 codex execpolicy 三态):
//   deny  = forbidden:不在审批层弹卡(弹了用户还能批,等于假拦截),执行层无条件抛错;
//   ask   = prompt:强制挂审批卡,即使命令本身免审;
//   allow = allow:只豁免"档位/工作模式"这一层的弹窗,永远压不过危险正则与分词危险(R1)。

import { state } from "../persistence/json-store";
import { evaluateAuditRules, parseAuditRules, type AuditRule, type AuditRuleVerdict } from "./audit-rules";

let cachedRulesText: string | null = null;
let cachedRules: AuditRule[] = [];

/** 当前生效的用户规则(settings.workspaceAudit.rulesText;文本未变则吃缓存)。
 *  state 是 definite-assignment 导出,集成测试里可能未初始化——防御式读取,未初始化视为无规则。 */
export function currentUserAuditRules(): AuditRule[] {
  const settings = (state as { settings?: { workspaceAudit?: { rulesText?: string } } } | undefined)?.settings;
  const text = String(settings?.workspaceAudit?.rulesText ?? "");
  if (text !== cachedRulesText) {
    cachedRulesText = text;
    cachedRules = parseAuditRules(text).rules;
  }
  return cachedRules;
}

/** 对 bash 命令求值;无规则或未命中返回 null。 */
export function evaluateUserAuditCommand(command: string): AuditRuleVerdict | null {
  const rules = currentUserAuditRules();
  if (rules.length === 0) return null;
  return evaluateAuditRules(rules, command);
}

/** deny 命中时的执行层拒绝文案(含规则行,让模型知道是被用户规则挡的,可改用别的方式)。 */
export function userAuditDenyMessage(verdict: AuditRuleVerdict): string {
  return `Command rejected by the user's audit rule (deny, not approvable): ${verdict.rule.source}. Do NOT retry this command; pick a different approach or ask the user.`;
}

/** 测试与热更新用:强制丢缓存(生产路径文本比较已足够)。 */
export function resetUserAuditRuleCache(): void {
  cachedRulesText = null;
  cachedRules = [];
}