// workspace/audit-rules.ts — 用户自定义审核规则 DSL(S4,plan-audit-upgrade §S4)
//
// 语法借鉴 L3Hub command_intercept_rules(每行一条)与 Claude Code 三类规则(deny/ask/allow),
// 优先级天然按调用顺序:deny > ask > allow(Agent 侧先查 deny,再 ask,最后才看 allow)。
//
// 规则行格式(空行与 # 开头为注释):
//   deny:glob:rm -rf *
//   deny:regex:^powershell\s+-enc
//   ask:glob:npm publish*
//   allow:glob:git clone*
//
// 红线:
//   R3/R4:allow 规则的目标首词若是解释器/包管理器/git/sudo 等"可执行任意代码"入口,
//          拒绝保存(codex BANNED_PREFIX_SUGGESTIONS 思路)——防止把危险入口固化成白名单。
//   危险命中项(DANGEROUS_PATTERNS)永远不可被 allow 规则覆盖,由调用方保证判定顺序。

export type AuditRuleAction = "deny" | "ask" | "allow";
export type AuditRuleMatch = "glob" | "regex";

export interface AuditRule {
  action: AuditRuleAction;
  match: AuditRuleMatch;
  pattern: string;
  /** 原始行,便于设置页回显与报错定位 */
  source: string;
}

export interface AuditRuleParseError {
  line: number;
  source: string;
  message: string;
}

export interface AuditRuleSet {
  rules: AuditRule[];
  errors: AuditRuleParseError[];
}

/** 禁止被固化为 allow 的首词(解释器/包管理器/git/sudo 等任意代码入口,codex BANNED 思路) */
export const BANNED_ALLOW_HEADS: ReadonlySet<string> = new Set([
  "bash", "sh", "zsh", "dash", "ash", "ksh", "fish", "csh", "tcsh",
  "python", "python2", "python3", "py", "node", "nodejs", "deno", "bun", "npm", "pnpm", "yarn",
  "npx", "pip", "pip3", "uv", "poetry", "cargo", "go", "rustc", "java", "javac", "mvn", "gradle",
  "dotnet", "composer", "gem", "bundle", "perl", "ruby", "php", "lua", "Rscript",
  "git", "sudo", "su", "doas", "runas", "powershell", "pwsh", "cmd",
  "eval", "exec", "source", ".", "xargs", "find", "awk", "sed",
]);

/** glob → 正则:支持 * 与 ?;其余字符转义;整段匹配(大小写不敏感,Windows 习惯)。 */
function globToRegExp(glob: string): RegExp {
  let out = "";
  for (const ch of glob) {
    if (ch === "*") out += ".*";
    else if (ch === "?") out += ".";
    else out += ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${out}$`, "i");
}

/** allow 规则的首词守卫:取 pattern 里第一段可执行词(glob 前缀按空白切,去通配符)。 */
export function allowRuleBannedHead(pattern: string): string | null {
  const stripped = pattern.trim().replace(/^["']/, "");
  if (!stripped) return null;
  // 取第一个词元(到空白或通配符为止)
  const head = stripped.split(/[\s*?]+/)[0] ?? "";
  const normalized = head.toLowerCase().replace(/\\/g, "/").split("/").pop() ?? "";
  const bare = normalized.replace(/\.(exe|cmd|bat|ps1|sh)$/, "");
  return BANNED_ALLOW_HEADS.has(bare) ? bare : null;
}

/** 解析多行规则文本。返回规则集与逐行错误(错误规则不生效,L3Hub 原则)。 */
export function parseAuditRules(text: string): AuditRuleSet {
  const rules: AuditRule[] = [];
  const errors: AuditRuleParseError[] = [];
  const lines = String(text ?? "").split(/\r?\n/);
  lines.forEach((rawLine, index) => {
    const source = rawLine.trim();
    if (!source || source.startsWith("#")) return;
    const parts = source.split(":");
    if (parts.length < 3) {
      errors.push({ line: index + 1, source, message: "expected <action>:<match>:<pattern>" });
      return;
    }
    const action = parts[0]!.trim().toLowerCase();
    const match = parts[1]!.trim().toLowerCase();
    const pattern = parts.slice(2).join(":").trim();
    if (action !== "deny" && action !== "ask" && action !== "allow") {
      errors.push({ line: index + 1, source, message: `unknown action "${action}" (want deny/ask/allow)` });
      return;
    }
    if (match !== "glob" && match !== "regex") {
      errors.push({ line: index + 1, source, message: `unknown match type "${match}" (want glob/regex)` });
      return;
    }
    if (!pattern) {
      errors.push({ line: index + 1, source, message: "empty pattern" });
      return;
    }
    if (match === "regex") {
      try {
        new RegExp(pattern);
      } catch (err) {
        errors.push({ line: index + 1, source, message: `invalid regex: ${(err as Error).message}` });
        return;
      }
    }
    if (action === "allow") {
      const banned = allowRuleBannedHead(pattern);
      if (banned) {
        errors.push({
          line: index + 1,
          source,
          message: `refusing to persist an allow rule for "${banned}": interpreters, package managers, git and sudo can run arbitrary code (use ask rules instead)`,
        });
        return;
      }
    }
    rules.push({ action, match, pattern, source });
  });
  return { rules, errors };
}

/** 单条规则是否命中命令(危险原文正则与分词已在调用方先行处理,这里只做文本匹配)。 */
export function matchAuditRule(rule: AuditRule, command: string): boolean {
  const text = command.trim();
  if (!text) return false;
  if (rule.match === "glob") {
    // L3Hub 习惯:整段匹配 + 分词分段双查(命令里任一段命中即算命中)
    if (globToRegExp(rule.pattern).test(text)) return true;
    const segments = text.split(/[;&|\n]+/).map((s) => s.trim()).filter(Boolean);
    return segments.some((seg) => globToRegExp(rule.pattern).test(seg));
  }
  const re = new RegExp(rule.pattern, "i");
  if (re.test(text)) return true;
  const segments = text.split(/[;&|\n]+/).map((s) => s.trim()).filter(Boolean);
  return segments.some((seg) => new RegExp(rule.pattern, "i").test(seg));
}

export interface AuditRuleVerdict {
  action: "deny" | "ask" | "allow";
  rule: AuditRule;
}

/** 按 deny > ask > allow 优先级求值;无命中返回 null。 */
export function evaluateAuditRules(rules: readonly AuditRule[], command: string): AuditRuleVerdict | null {
  for (const action of ["deny", "ask", "allow"] as const) {
    const hit = rules.find((rule) => rule.action === action && matchAuditRule(rule, command));
    if (hit) return { action, rule: hit };
  }
  return null;
}