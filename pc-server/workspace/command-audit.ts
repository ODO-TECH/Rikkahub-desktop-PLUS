// workspace/command-audit.ts — 命令审核统一入口:真分词 + 三态判定(纯函数,零 fs 依赖)
//
// 设计来源与纪律(见 rikkahub-alpha/docs/plan-audit-upgrade.md §4):
//   - 分词思路借鉴 L3Hub WorkspaceCommandPolicy.kt(安卓实现不搬,TS 重写):按 ; | && || 与
//     换行切段、跳过 VAR=x 赋值前缀、引号感知。
//   - 三态判定借鉴 ZCode guarded matcher:parse ok/unsupported;解析不了的命令一律走审批,
//     绝不伪造"干净"放行(R2 红线)。
//   - 危险正则不走分词、直接匹配原文(L3Hub 双保险),与本文件的段级判定互为兜底。
//
// 本文件只做判定,不做 IO、不读设置;用户规则 DSL(S4)与 fast-allow 表(S2)通过参数注入,
// 保持纯函数可单测。

export type CommandRisk = "read_only" | "write" | "dangerous";

export interface CommandSegment {
  /** 段的原始文本(已 trim,保留引号) */
  raw: string;
  /** 段的 argv(去引号后的词元;裸重定向等无法词法化时为空数组) */
  argv: string[];
  /** 该段自身是否可判只读(白名单首词 + 参数复核通过) */
  readOnly: boolean;
  /** 段的判定结果 */
  risk: CommandRisk;
  /** 命中规则 id(白名单拒绝原因 / 危险规则),无则 undefined */
  ruleId?: string;
  /** S2:命中 WORKFLOW_ALLOW 工作模式(仓库拉取/装依赖/构建测试)的规则 id */
  workflowRule?: string;
}

export type CommandParseStatus = "ok" | "unsupported";

export interface CommandAuditResult {
  /** 整条命令的聚合判定:任一危险段 → dangerous;全部只读 → read_only;其余 write */
  risk: CommandRisk;
  /** 分词状态:unsupported 表示存在无法安全分析的结构(命令替换/未知重定向等) */
  parse: CommandParseStatus;
  /** 段列表(parse=unsupported 时可能为空或部分) */
  segments: CommandSegment[];
  /** 首个命中的规则 id(危险正则或段级规则),供审批卡展示 */
  ruleId?: string;
  /** S2:全部非只读段都命中 WORKFLOW_ALLOW 时非空——审批层据此免弹窗(R6 工作模式)。
   *  任一段不属于工作模式则为 undefined(照常按档位判定)。 */
  workflowRule?: string;
}

/** 分词器可见的结构限制:出现即判 unsupported(R2,宁可问人) */
const UNSAFE_FORMS: ReadonlyArray<readonly [string, RegExp]> = [
  ["command_substitution", /\$\(/],
  ["backtick", /`/],
  ["process_substitution", /[<>]\(/],
  ["heredoc", /<<-?\s*['"]?[A-Za-z_]/],
  ["ansi_c_quote", /\$'/],
];

/** 段级只读白名单(交集核,plan §4;S2 前先落最小集,表外一律 write) */
export const READONLY_FIRST_WORDS: ReadonlySet<string> = new Set([
  "ls", "cat", "head", "tail", "wc", "grep", "egrep", "fgrep", "rg", "find",
  "tree", "file", "stat", "du", "df", "pwd", "echo", "printf", "basename",
  "dirname", "realpath", "readlink", "sort", "uniq", "cut", "tr", "jq",
  "which", "type", "date", "whoami", "hostname", "uname", "nl", "less",
  "more", "diff",
]);

/** git 只读子命令(plan §4;config 仅 --get/--list 另行复核) */
export const GIT_READONLY_SUBCOMMANDS: ReadonlySet<string> = new Set([
  "status", "log", "diff", "show", "branch", "tag", "remote", "ls-files",
  "ls-remote", "rev-parse", "describe", "blame", "grep", "shortlog",
]);

// ── WORKFLOW_ALLOW(S2,plan §4「工作模式规则」/ R6 红线)────────────────────────────
// 用户明确要求:仓库拉取、依赖安装、构建测试类工作命令在 balanced 档不得误弹窗。
// 与只读核分开维护;git push / npm publish / rm 族永不入此区。
// 判定:首词 + 子命令都命中才算放行;仍要过危险原文正则(§4 步骤 3 在前面)。
const WORKFLOW_GIT_SUBCOMMANDS: ReadonlySet<string> = new Set([
  "clone", "fetch", "pull", "submodule", "worktree",
]);
const PACKAGE_MANAGERS: ReadonlySet<string> = new Set(["npm", "pnpm", "yarn", "bun", "pip", "pip3", "uv", "poetry", "cargo", "go", "mvn", "gradle", "dotnet", "composer"]);
const PACKAGE_INSTALL_SUBCOMMANDS: ReadonlySet<string> = new Set([
  "install", "ci", "add", "sync", "fetch", "download", "get", "update", "restore", "vendor",
]);
/** go 只放行 mod download/tidy;go install/get 会装任意远程包执行,不入工作模式 */
const GO_MOD_SUBCOMMANDS: ReadonlySet<string> = new Set(["download", "tidy"]);
/** 构建/测试类首词(唯一段 + 无写重定向即可放行) */
const BUILD_TEST_HEADS: ReadonlySet<string> = new Set([
  "tsc", "eslint", "vitest", "jest", "pytest", "mocha", "biome", "prettier", "vite", "webpack", "rollup", "esbuild", "tsup", "turbo", "nx", "make", "cmake", "ninja", "bazel",
]);

/** 段是否属于「工作模式」(仓库拉取/依赖安装/构建测试)。返回原因 id 或 null。 */
export function workflowAllowRule(argv: string[]): string | null {
  if (argv.length === 0) return null;
  const head = argv[0]!;
  const headBare = head.startsWith("\\") ? head.slice(1) : head;

  if (headBare === "git") {
    const sub = argv[1];
    if (sub && WORKFLOW_GIT_SUBCOMMANDS.has(sub)) {
      // git clone/fetch/pull/submodule/worktree:worktree 也可能删,但 add/remove 不带 -f 无害;
      // 保守处理:worktree 仅放行 list/add(remove/prune 走审批)。
      if (sub === "worktree") {
        const action = argv[2];
        return action === "list" || action === "add" ? "workflow_git_worktree" : null;
      }
      return `workflow_git_${sub}`;
    }
    return null;
  }
  if (PACKAGE_MANAGERS.has(headBare)) {
    // go 单独处理:只有 mod download/tidy 算工作模式,go install/get 会装任意远程包
    if (headBare === "go") {
      const sub = argv[1];
      if (sub === "mod" && GO_MOD_SUBCOMMANDS.has(String(argv[2] ?? ""))) return "workflow_go_mod";
      return null;
    }
    const sub = argv[1];
    if (sub && PACKAGE_INSTALL_SUBCOMMANDS.has(sub)) return `workflow_${headBare}_${sub}`;
    if (headBare === "cargo" && (sub === "build" || sub === "test" || sub === "check" || sub === "run")) return `workflow_cargo_${sub}`;
    return null;
  }
  if (BUILD_TEST_HEADS.has(headBare)) return `workflow_build_${headBare}`;
  return null;
}

/** 只读命令的参数级黑名单(防"只读命令的写形态",plan §4) */
const PARAM_DENY: Readonly<Record<string, readonly string[]>> = {
  find: ["-delete", "-exec", "-execdir", "-ok", "-okdir", "-fprint", "-fprintf", "-fls", "-fprint0"],
  rg: ["--pre", "--hostname-bin", "--pre-glob"],
  sort: ["-o", "--output"],
  uniq: [],
  diff: ["--output"],
};

/** 写入重定向:> 或 >> 出现在段内且不是 /dev/null、/dev/stdout 类吞掉目标 → 该段非只读。
 *  识别 /dev/null、NUL(n.)、$null 三种空设备写法。 */
function hasWriteRedirect(raw: string): boolean {
  // 剥掉引号内容再找,避免 echo ">" 误判
  const unquoted = raw.replace(/'[^']*'|"[^"]*"/g, "");
  const match = unquoted.match(/>>?\s*([^\s;&|<>]+)?/);
  if (!match) return false;
  const target = (match[1] ?? "").trim();
  if (!target) return true; // 重定向目标缺失,按非只读保守处理
  if (/^\/dev\/(null|zero|stdout|stderr|tty)$/.test(target)) return false;
  if (/^(nul|con|prn)$/i.test(target)) return false; // Windows 空设备(含 dir > NUL 无扩展名)
  if (/^[A-Za-z]:\\?(nul|con|prn)$/i.test(target)) return false;
  if (/^\$null$/i.test(target)) return false; // PowerShell 风格
  return true;
}

/** 关键词法化:引号感知的词元切分。无法处理的结构返回 null(调用方转 unsupported)。 */
function tokenize(segment: string): string[] | null {
  const tokens: string[] = [];
  let buf = "";
  let quote: "'" | '"' | null = null;
  let hasContent = false;
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i]!;
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        buf += ch;
        hasContent = true;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasContent = true;
      continue;
    }
    if (ch === " " || ch === "\t") {
      if (hasContent) {
        tokens.push(buf);
        buf = "";
        hasContent = false;
      }
      continue;
    }
    buf += ch;
    hasContent = true;
  }
  if (quote) return null; // 引号未闭合,无法可靠分析
  if (hasContent) tokens.push(buf);
  return tokens;
}

/** 跳过 VAR=value 形式的赋值前缀(plan §4:FOO=bar ls 等价 ls) */
function stripAssignments(argv: string[]): string[] {
  let i = 0;
  while (i < argv.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(argv[i]!)) i++;
  return argv.slice(i);
}

/** 包装器剥离:sudo/env/busybox/command 剥一层后继续判(R1/S2 走私检测的数据来源)。
 *  超出一层递归或包装器参数无法理解时返回 null(unsupported)。 */
const WRAPPERS = new Set(["sudo", "env", "busybox", "command", "nohup", "time", "nice"]);
/** 带值的包装器短旗标(该旗标后的词元是参数值,不是命令) */
const WRAPPER_VALUE_FLAGS: Readonly<Record<string, readonly string[]>> = {
  sudo: ["-u", "-g", "-p", "-C", "-T", "-r", "-t", "-U", "-D", "-h"],
  env: ["-u", "-C"],
  nice: ["-n"],
  time: [],
  nohup: [],
  busybox: [],
  command: [],
};
const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ash", "ksh"]);

function stripWrapper(argv: string[]): string[] | null {
  let current = argv;
  let depth = 0;
  while (current.length > 0 && depth < 3) {
    // 每次循环先剥 VAR=x 赋值前缀(env FOO=1 ls 形态)。注意只剥"词首的合法变量名="形态,
    // 不能吃掉 --output=x 这类旗标(以 - 开头,正则已排除)。
    current = stripAssignments(current);
    if (current.length === 0) return [];
    const head = current[0]!;
    // \rm 形态:词元是 "\rm" —— 反斜杠是别名绕法,直接把 \rm 归一成 rm 交给段级判定,
    // 不能当包装器剥掉(否则 rm 丢了,整段被当成空)。
    if (head.startsWith("\\")) {
      return [head.slice(1), ...current.slice(1)];
    }
    // shell -c "script":展开内层脚本递归判(取第一段;多段由内层 audit 聚合)
    if (SHELLS.has(head)) {
      const cIdx = current.indexOf("-c");
      if (cIdx < 0) return current;
      const script = current[cIdx + 1];
      if (typeof script !== "string") return null;
      const inner = auditCommandInternal(script);
      if (inner.parse === "unsupported") return null;
      return inner.segments[0]?.argv ?? null;
    }
    if (!WRAPPERS.has(head)) return current;

    // 跳过包装器自身与其参数:短旗标(带值旗标连带其值)、--flag[=v] 形态
    const valueFlags = WRAPPER_VALUE_FLAGS[head] ?? [];
    let i = 1;
    while (i < current.length) {
      const token = current[i]!;
      if (!token.startsWith("-")) break;
      if (valueFlags.includes(token)) {
        i += 2; // 旗标 + 值
        continue;
      }
      i += 1; // 无值旗标或 --flag=value 自含形态
    }
    current = current.slice(i);
    depth++;
  }
  return depth >= 3 ? null : current;
}

/** 判定单个段。返回段结果;无法分析返 null(调用方转 unsupported)。 */
function auditSegment(raw: string): CommandSegment | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const argv = tokenize(trimmed);
  if (!argv || argv.length === 0) return null;
  const stripped = stripAssignments(argv);
  if (stripped.length === 0) {
    // 纯赋值(VAR=1),无命令 → 视为只读无害
    return { raw: trimmed, argv: [], readOnly: true, risk: "read_only" };
  }
  const unwrapped = stripWrapper(stripped);
  if (!unwrapped || unwrapped.length === 0) return null;
  const head = unwrapped[0]!;
  const headBare = head.startsWith("\\") ? head.slice(1) : head;

  // 写入重定向出现即非只读(即使 head 在白名单)
  if (hasWriteRedirect(trimmed)) {
    return { raw: trimmed, argv: unwrapped, readOnly: false, risk: "write" };
  }

  // S2 工作模式:仓库拉取/装依赖/构建测试。放在只读白名单判定之前——这些段即便不"只读"
  // (会写 node_modules),也按用户要求免弹窗(R6);危险原文正则已在更外层拦过。
  const workflowRule = workflowAllowRule(unwrapped);
  if (workflowRule) {
    return { raw: trimmed, argv: unwrapped, readOnly: false, risk: "write", workflowRule };
  }

  if (headBare === "git" && unwrapped[1] === "config") {
    const flag = unwrapped[2];
    if (flag === "--get" || flag === "--list" || flag === "-l") {
      return { raw: trimmed, argv: unwrapped, readOnly: true, risk: "read_only" };
    }
    return { raw: trimmed, argv: unwrapped, readOnly: false, risk: "write" };
  }
  if (headBare === "git") {
    const sub = unwrapped[1];
    if (sub && GIT_READONLY_SUBCOMMANDS.has(sub)) {
      // 只读子命令仍要拒写参数(含 --output=x 自含等号形态)
      const bad = unwrapped.find(
        (t) => t === "--output" || t.startsWith("--output=") ||
          t === "--exec-path" || t.startsWith("--exec-path=") ||
          t === "--paginate",
      );
      if (bad) return { raw: trimmed, argv: unwrapped, readOnly: false, risk: "write", ruleId: "git_write_param" };
      return { raw: trimmed, argv: unwrapped, readOnly: true, risk: "read_only" };
    }
    return { raw: trimmed, argv: unwrapped, readOnly: false, risk: "write" };
  }

  if (READONLY_FIRST_WORDS.has(headBare)) {
    const deny = PARAM_DENY[headBare];
    if (deny) {
      const hit = unwrapped.slice(1).find((t) => deny.some((d) => t === d || t.startsWith(d + "=")));
      if (hit) {
        return { raw: trimmed, argv: unwrapped, readOnly: false, risk: "dangerous", ruleId: `${headBare}_write_param` };
      }
    }
    // 参数里出现写入目标的形态(如 sort -o out.txt 已由 deny 覆盖;此处兜底)
    return { raw: trimmed, argv: unwrapped, readOnly: true, risk: "read_only" };
  }
  return { raw: trimmed, argv: unwrapped, readOnly: false, risk: "write" };
}

/** 切段:引号感知,按 ; | && || 与换行切。 */
export function splitSegments(command: string): string[] {
  const segments: string[] = [];
  let buf = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (quote) {
      buf += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      buf += ch;
      continue;
    }
    if (ch === "\\" && command[i + 1] === "\n") {
      // 续行合并
      i++;
      continue;
    }
    if (ch === ";" || ch === "\n") {
      segments.push(buf);
      buf = "";
      continue;
    }
    if (ch === "|") {
      segments.push(buf);
      buf = "";
      if (command[i + 1] === "|") i++;
      continue;
    }
    if (ch === "&" && command[i + 1] === "&") {
      segments.push(buf);
      buf = "";
      i++;
      continue;
    }
    buf += ch;
  }
  segments.push(buf);
  return segments.map((s) => s.trim()).filter((s) => s.length > 0);
}

function auditCommandInternal(command: string): CommandAuditResult {
  const raw = command.trim();
  if (!raw) return { risk: "read_only", parse: "ok", segments: [] };

  // 1) 结构限制:命中即 unsupported,不猜(R2)
  for (const [, pattern] of UNSAFE_FORMS) {
    if (pattern.test(raw)) {
      return { risk: "write", parse: "unsupported", segments: [] };
    }
  }

  // 2) 切段 + 逐段判定
  const rawSegments = splitSegments(raw);
  if (rawSegments.length === 0) return { risk: "read_only", parse: "ok", segments: [] };
  const segments: CommandSegment[] = [];
  for (const seg of rawSegments) {
    const audited = auditSegment(seg);
    if (!audited) {
      return { risk: "write", parse: "unsupported", segments };
    }
    segments.push(audited);
  }

  // 3) 聚合:危险优先;其次取首个带 ruleId 的非只读段(如 git 写参数)供审批卡展示
  const danger = segments.find((s) => s.risk === "dangerous");
  if (danger) {
    return { risk: "dangerous", parse: "ok", segments, ruleId: danger.ruleId };
  }
  const allReadOnly = segments.every((s) => s.risk === "read_only");
  if (allReadOnly) return { risk: "read_only", parse: "ok", segments };
  const tagged = segments.find((s) => s.ruleId);
  const workflowRule = segments.every((s) => s.workflowRule) ? segments[0]!.workflowRule : undefined;
  return {
    risk: "write",
    parse: "ok",
    segments,
    ...(tagged?.ruleId ? { ruleId: tagged.ruleId } : {}),
    ...(workflowRule ? { workflowRule } : {}),
  };
}

/**
 * 命令审核统一入口。危险原文正则由调用方(approval.ts)先行匹配(双保险),本函数只负责
 * 分词与段级判定;parse="unsupported" 时调用方必须走审批(R2)。
 */
export function auditCommand(command: string): CommandAuditResult {
  return auditCommandInternal(command);
}

/** 审批卡展示用的一句话摘要:列出非只读段(最多 3 段),供"哪一段危险"提示。 */
export function summarizeAudit(result: CommandAuditResult): string {
  if (result.parse === "unsupported") return "Command could not be parsed safely; review before running.";
  const risky = result.segments.filter((s) => s.risk !== "read_only").slice(0, 3);
  if (risky.length === 0) return "All segments are read-only.";
  return risky.map((s) => s.raw.length > 80 ? `${s.raw.slice(0, 77)}...` : s.raw).join(" | ");
}