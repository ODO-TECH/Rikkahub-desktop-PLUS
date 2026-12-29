import { beforeEach, describe, expect, it } from "bun:test";
import {
  allowRuleBannedHead,
  BANNED_ALLOW_HEADS,
  evaluateAuditRules,
  matchAuditRule,
  parseAuditRules,
  type AuditRule,
} from "./audit-rules";
import {
  bashAlwaysAllowKey,
  clearAllAlwaysAllow,
  clearAllUserOnce,
  clearAlwaysAllowForConversation,
  consumeUserOnce,
  grantAlwaysAllow,
  grantUserOnce,
  isAlwaysAllowed,
  revokeAlwaysAllow,
} from "./approval-scope";

describe("S4 规则 DSL 解析", () => {
  it("解析三类规则", () => {
    const { rules, errors } = parseAuditRules([
      "deny:glob:rm -rf *",
      "ask:glob:npm publish*",
      "allow:glob:make build*",
    ].join("\n"));
    expect(errors).toHaveLength(0);
    expect(rules.map((r) => r.action)).toEqual(["deny", "ask", "allow"]);
    expect(rules[0]!.pattern).toBe("rm -rf *");
  });

  it("注释与空行被忽略", () => {
    const { rules, errors } = parseAuditRules("# 说明\n\nask:glob:git push*");
    expect(rules).toHaveLength(1);
    expect(errors).toHaveLength(0);
  });

  it("格式错误行进 errors 且不生效", () => {
    const { rules, errors } = parseAuditRules("badline\nask:glob:x");
    expect(rules).toHaveLength(1);
    expect(errors).toHaveLength(1);
    expect(errors[0]!.message).toContain("expected");
  });

  it("未知 action 报错", () => {
    const { errors } = parseAuditRules("maybe:glob:x");
    expect(errors[0]!.message).toContain("unknown action");
  });

  it("未知 match 类型报错", () => {
    const { errors } = parseAuditRules("deny:fuzzy:x");
    expect(errors[0]!.message).toContain("unknown match");
  });

  it("非法 regex 报错", () => {
    const { errors } = parseAuditRules("deny:regex:[unclosed");
    expect(errors[0]!.message).toContain("invalid regex");
  });

  it("pattern 里的冒号保留(如 URL)", () => {
    const { rules } = parseAuditRules("deny:glob:curl https://*");
    expect(rules[0]!.pattern).toBe("curl https://*");
  });
});

describe("S4 allow 规则禁固化(R4/codex BANNED 思路)", () => {
  it("allow 解释器被拒", () => {
    for (const head of ["bash", "python", "node", "npm", "git", "sudo", "powershell"]) {
      const { rules, errors } = parseAuditRules(`allow:glob:${head} *`);
      expect(rules).toHaveLength(0);
      expect(errors[0]!.message).toContain("refusing to persist an allow rule");
    }
  });

  it("allow 普通命令可保存", () => {
    const { rules, errors } = parseAuditRules("allow:glob:git clone*");
    // git 在禁表里 —— 这条应被拒。换成非解释器命令验证可保存:
    const ok = parseAuditRules("allow:glob:make build*");
    expect(ok.rules).toHaveLength(1);
    expect(ok.errors).toHaveLength(0);
    expect(rules).toHaveLength(0);
    expect(errors.length).toBe(1);
  });

  it("deny/ask 不受首词限制", () => {
    expect(parseAuditRules("deny:glob:bash *").errors).toHaveLength(0);
    expect(parseAuditRules("ask:glob:npm *").errors).toHaveLength(0);
  });

  it("allowRuleBannedHead 处理路径与扩展名", () => {
    expect(allowRuleBannedHead("/usr/bin/python3 script.py")).toBe("python3");
    expect(allowRuleBannedHead("C:\\Windows\\System32\\cmd.exe /c")).toBe("cmd");
    expect(allowRuleBannedHead("ls -la")).toBeNull();
  });

  it("禁表覆盖关键入口(R4)", () => {
    for (const bad of ["bash", "sh", "python", "node", "npm", "pip", "git", "sudo", "eval", "xargs"]) {
      expect(BANNED_ALLOW_HEADS.has(bad)).toBe(true);
    }
  });
});

describe("S4 规则匹配与优先级", () => {
  const rules: AuditRule[] = parseAuditRules([
    "deny:glob:rm -rf *",
    "ask:glob:git push*",
    "allow:glob:make build*",
  ].join("\n")).rules;

  it("glob 整段匹配", () => {
    expect(matchAuditRule(rules[0]!, "rm -rf /tmp/x")).toBe(true);
    expect(matchAuditRule(rules[0]!, "rm -rf")).toBe(false);
  });

  it("glob 分段匹配(命令中任一段命中)", () => {
    expect(matchAuditRule(rules[0]!, "ls && rm -rf build")).toBe(true);
  });

  it("regex 匹配", () => {
    const r: AuditRule = { action: "deny", match: "regex", pattern: "^powershell\\s+-enc", source: "" };
    expect(matchAuditRule(r, "powershell -encodedcommand x")).toBe(true);
    expect(matchAuditRule(r, "echo powershell")).toBe(false);
  });

  it("deny 优先于 ask 和 allow", () => {
    const mixed = parseAuditRules("allow:glob:git push*\nask:glob:git push*\ndeny:glob:git push*").rules;
    expect(evaluateAuditRules(mixed, "git push origin main")!.action).toBe("deny");
  });

  it("ask 优先于 allow", () => {
    const mixed = parseAuditRules("allow:glob:make build*\nask:glob:make build*").rules;
    expect(evaluateAuditRules(mixed, "make build")!.action).toBe("ask");
  });

  it("无命中返回 null", () => {
    expect(evaluateAuditRules(rules, "ls -la")).toBeNull();
  });

  it("空规则集返回 null", () => {
    expect(evaluateAuditRules([], "rm -rf /")).toBeNull();
  });
});

describe("S4 always-allow 作用域(kivio)", () => {
  beforeEach(() => clearAllAlwaysAllow());

  it("批准后同会话同首词命中", () => {
    grantAlwaysAllow(bashAlwaysAllowKey("c1", "git"));
    expect(isAlwaysAllowed(bashAlwaysAllowKey("c1", "git"))).toBe(true);
  });

  it("其他会话不共享", () => {
    grantAlwaysAllow(bashAlwaysAllowKey("c1", "git"));
    expect(isAlwaysAllowed(bashAlwaysAllowKey("c2", "git"))).toBe(false);
  });

  it("不同首词不共享(批过 git clone 不等于批过 rm)", () => {
    grantAlwaysAllow(bashAlwaysAllowKey("c1", "git"));
    expect(isAlwaysAllowed(bashAlwaysAllowKey("c1", "rm"))).toBe(false);
  });

  it("撤销单条", () => {
    const key = bashAlwaysAllowKey("c1", "git");
    grantAlwaysAllow(key);
    revokeAlwaysAllow(key);
    expect(isAlwaysAllowed(key)).toBe(false);
  });

  it("清会话", () => {
    grantAlwaysAllow(bashAlwaysAllowKey("c1", "git"));
    grantAlwaysAllow(bashAlwaysAllowKey("c1", "npm"));
    grantAlwaysAllow(bashAlwaysAllowKey("c2", "git"));
    clearAlwaysAllowForConversation("c1");
    expect(isAlwaysAllowed(bashAlwaysAllowKey("c1", "git"))).toBe(false);
    expect(isAlwaysAllowed(bashAlwaysAllowKey("c2", "git"))).toBe(true);
  });

  it("首词大小写归一", () => {
    grantAlwaysAllow(bashAlwaysAllowKey("c1", "GIT"));
    expect(isAlwaysAllowed(bashAlwaysAllowKey("c1", "git"))).toBe(true);
  });
});

describe("S4 user-once(zcode:危险批准只一次)", () => {
  beforeEach(() => clearAllUserOnce());

  it("批准后可消费一次", () => {
    grantUserOnce("c1", "call1");
    expect(consumeUserOnce("c1", "call1")).toBe(true);
    expect(consumeUserOnce("c1", "call1")).toBe(false);
  });

  it("不同会话/调用互不影响", () => {
    grantUserOnce("c1", "call1");
    expect(consumeUserOnce("c2", "call1")).toBe(false);
    expect(consumeUserOnce("c1", "call2")).toBe(false);
  });

  it("user-once 不产生 always-allow", () => {
    grantUserOnce("c1", "call1");
    consumeUserOnce("c1", "call1");
    expect(isAlwaysAllowed(bashAlwaysAllowKey("c1", "rm"))).toBe(false);
  });
});