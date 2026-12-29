// foundation/types/settings/workspace-audit-config.ts — 用户审核规则(S4,PC 专属)
//
// 存储形态:settings JSON 里的文本域,每行一条规则(语法见 workspace/audit-rules.ts)。
// 选择文本域而非结构化数组的理由:规则少、需要注释、逐行报错回显,文本最贴合用户心智;
// 且 settings JSON 的既有宽容解码不会因一条坏规则让应用起不来(解析错误由设置页提示)。
//
// 跨端:导出安卓时整块剥离(与 workspaceTools/subagent 同纪律)。

export interface WorkspaceAuditConfig {
  /** 全局规则文本(多行)。空 = 无用户规则。 */
  rulesText: string;
  /** fast-allow(只读白名单命中即免弹窗)默认开(S2/R6 降噪)。 */
  fastAllow: boolean;
}

export function defaultWorkspaceAuditConfig(): WorkspaceAuditConfig {
  return { rulesText: "", fastAllow: true };
}

/** 加载侧宽容归一化:非对象/坏字段逐项回落默认,永不抛错。 */
export function normalizeWorkspaceAuditConfig(raw: unknown): WorkspaceAuditConfig {
  const defaults = defaultWorkspaceAuditConfig();
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return defaults;
  const input = raw as Record<string, unknown>;
  return {
    rulesText: typeof input.rulesText === "string" ? input.rulesText : defaults.rulesText,
    fastAllow: typeof input.fastAllow === "boolean" ? input.fastAllow : defaults.fastAllow,
  };
}