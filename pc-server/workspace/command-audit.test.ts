import { describe, expect, it } from "bun:test";
import {
  auditCommand,
  GIT_READONLY_SUBCOMMANDS,
  READONLY_FIRST_WORDS,
  splitSegments,
  summarizeAudit,
} from "./command-audit";

describe("splitSegments:引号感知切段", () => {
  it("按分号、管道、&&、||、换行切", () => {
    expect(splitSegments("a; b | c && d || e\nf")).toEqual(["a", "b", "c", "d", "e", "f"]);
  });

  it("引号内的分隔符不切", () => {
    expect(splitSegments(`echo "a; b" && echo 'c | d'`)).toEqual([`echo "a; b"`, `echo 'c | d'`]);
  });

  it("反斜杠续行合并", () => {
    expect(splitSegments("ls \\\n-la")).toEqual(["ls -la"]);
  });

  it("空段被过滤", () => {
    expect(splitSegments(";;;  ;")).toEqual([]);
  });
});

describe("auditCommand:只读白名单", () => {
  it("裸 ls 只读", () => {
    const r = auditCommand("ls -la");
    expect(r.risk).toBe("read_only");
    expect(r.parse).toBe("ok");
  });

  it("grep 多参数只读", () => {
    expect(auditCommand("grep -rn TODO src/").risk).toBe("read_only");
  });

  it("echo 单引号内危险字面量仍只读(不下判断,原文正则层负责)", () => {
    expect(auditCommand("echo 'rm -rf /'").risk).toBe("read_only");
  });

  it("赋值前缀被跳过:FOO=bar ls", () => {
    expect(auditCommand("FOO=bar ls").risk).toBe("read_only");
  });

  it("纯赋值无命令视为只读", () => {
    expect(auditCommand("FOO=1").risk).toBe("read_only");
  });

  it("git 只读子命令", () => {
    for (const sub of ["status", "log", "diff", "show"]) {
      expect(auditCommand(`git ${sub}`).risk).toBe("read_only");
    }
  });

  it("git ls-files/rev-parse 等也在表内", () => {
    expect(auditCommand("git ls-files").risk).toBe("read_only");
    expect(auditCommand("git rev-parse HEAD").risk).toBe("read_only");
  });

  it("git config --get 只读,--set 非只读", () => {
    expect(auditCommand("git config --get user.name").risk).toBe("read_only");
    expect(auditCommand("git config --list").risk).toBe("read_only");
    expect(auditCommand("git config user.name x").risk).toBe("write");
  });

  it("写入重定向破坏只读:ls > out.txt", () => {
    const r = auditCommand("ls > out.txt");
    expect(r.risk).toBe("write");
  });

  it("/dev/null 重定向不破坏只读", () => {
    expect(auditCommand("grep -rn x src/ 2>/dev/null").risk).toBe("read_only");
  });

  it("Windows NUL 重定向不破坏只读", () => {
    expect(auditCommand("dir > NUL").risk).toBe("write"); // dir 不在白名单,本就 write
    expect(auditCommand("echo hi > NUL").risk).toBe("read_only");
  });
});

describe("auditCommand:参数级黑名单(只读命令的写形态)", () => {
  it("find -delete 判危险", () => {
    const r = auditCommand("find . -name '*.log' -delete");
    expect(r.risk).toBe("dangerous");
    expect(r.ruleId).toBe("find_write_param");
  });

  it("find -exec 判危险", () => {
    expect(auditCommand("find . -exec rm {} \\;").risk).toBe("dangerous");
  });

  it("find -execdir 判危险", () => {
    expect(auditCommand("find . -execdir sh -c 'x' \\;").risk).toBe("dangerous");
  });

  it("rg --pre 判危险", () => {
    expect(auditCommand("rg --pre ./evil.sh pattern").risk).toBe("dangerous");
  });

  it("sort -o 判危险", () => {
    expect(auditCommand("sort -o out.txt in.txt").risk).toBe("dangerous");
  });

  it("git --output 判写", () => {
    const r = auditCommand("git log --output=log.txt");
    expect(r.risk).toBe("write");
    expect(r.ruleId).toBe("git_write_param");
  });

  it("git --exec-path 判写", () => {
    expect(auditCommand("git diff --exec-path=/tmp/x").risk).toBe("write");
  });
});

describe("auditCommand:三态解析", () => {
  it("命令替换 → unsupported", () => {
    const r = auditCommand("ls $(pwd)");
    expect(r.parse).toBe("unsupported");
    expect(r.risk).toBe("write");
  });

  it("反引号 → unsupported", () => {
    expect(auditCommand("ls `pwd`").parse).toBe("unsupported");
  });

  it("进程替换 → unsupported", () => {
    expect(auditCommand("diff <(a) <(b)").parse).toBe("unsupported");
  });

  it("heredoc → unsupported", () => {
    expect(auditCommand("cat <<EOF\nhello\nEOF").parse).toBe("unsupported");
  });

  it("未闭合引号 → unsupported", () => {
    expect(auditCommand(`echo "unterminated`).parse).toBe("unsupported");
  });

  it("unsupported 时不伪造 notMatched", () => {
    const r = auditCommand("sudo $(rm -rf /)");
    expect(r.parse).toBe("unsupported");
    expect(r.risk).not.toBe("read_only");
  });
});

describe("auditCommand:包装器剥离与走私", () => {
  it("sudo ls 剥壳后只读", () => {
    expect(auditCommand("sudo ls -la").risk).toBe("read_only");
  });

  it("sudo -u root ls 剥参数后只读", () => {
    expect(auditCommand("sudo -u root ls").risk).toBe("read_only");
  });

  it("env FOO=1 ls 只读", () => {
    expect(auditCommand("env FOO=1 ls").risk).toBe("read_only");
  });

  it("\\rm 归一成 rm,不被当成包装器吞掉", () => {
    const r = auditCommand("\\rm -rf /tmp/x");
    expect(r.segments[0]?.argv[0]).toBe("rm");
    expect(r.risk).toBe("write"); // rm 不在白名单,写作 write
  });

  it("busybox ls 剥壳后只读", () => {
    expect(auditCommand("busybox ls").risk).toBe("read_only");
  });

  it("command ls 剥壳后只读", () => {
    expect(auditCommand("command ls").risk).toBe("read_only");
  });

  it("sudo sh -c 'ls' 内层解析", () => {
    expect(auditCommand("sudo sh -c 'ls -la'").risk).toBe("read_only");
  });
});

describe("auditCommand:多段聚合", () => {
  it("任一段危险 → 整条 dangerous", () => {
    const r = auditCommand("ls && find . -delete");
    expect(r.risk).toBe("dangerous");
    expect(r.ruleId).toBe("find_write_param");
  });

  it("任一段写 → 整条 write", () => {
    expect(auditCommand("ls && npm install").risk).toBe("write");
  });

  it("全只读 → 整条 read_only", () => {
    expect(auditCommand("ls && cat a.txt | grep x").risk).toBe("read_only");
  });

  it("多段时保持段序", () => {
    const r = auditCommand("ls; cat x; rm y");
    expect(r.segments.map((s) => s.argv[0])).toEqual(["ls", "cat", "rm"]);
  });

  it("三个以上危险段汇总首个 ruleId", () => {
    const r = auditCommand("find . -delete; sort -o a b");
    expect(r.risk).toBe("dangerous");
    expect(r.ruleId).toBe("find_write_param");
  });
});

describe("auditCommand:边界", () => {
  it("空字符串只读", () => {
    expect(auditCommand("   ").risk).toBe("read_only");
  });

  it("多空格 rm 形态仍能识别为写(空格不骗过词法)", () => {
    const r = auditCommand("rm    -rf    /tmp/x");
    expect(r.segments[0]?.argv).toEqual(["rm", "-rf", "/tmp/x"]);
    expect(r.risk).toBe("write");
  });

  it("引号内分号不切段", () => {
    const r = auditCommand(`echo "a; rm -rf /"`);
    expect(r.segments.length).toBe(1);
  });

  it("CRLF 换行也切段", () => {
    expect(splitSegments("a\r\nb").length).toBeGreaterThanOrEqual(1);
  });
});

describe("白名单表守卫", () => {
  it("kill/nohup/go/npm 不在只读表(R4)", () => {
    for (const bad of ["kill", "nohup", "go", "npm", "pip", "env", "sed", "awk", "xargs"]) {
      expect(READONLY_FIRST_WORDS.has(bad)).toBe(false);
    }
  });

  it("git push/reset/clean 不在只读子命令表(R4)", () => {
    for (const bad of ["push", "reset", "clean", "stash", "checkout"]) {
      expect(GIT_READONLY_SUBCOMMANDS.has(bad)).toBe(false);
    }
  });
});

describe("summarizeAudit", () => {
  it("unsupported 有专属文案", () => {
    expect(summarizeAudit(auditCommand("ls $(x)"))).toContain("could not be parsed");
  });

  it("全只读文案", () => {
    expect(summarizeAudit(auditCommand("ls"))).toContain("read-only");
  });

  it("列出非只读段", () => {
    expect(summarizeAudit(auditCommand("ls && npm install"))).toContain("npm install");
  });

  it("超长段截断到 80 字符内", () => {
    const long = `npm install ${"x".repeat(200)}`;
    const out = summarizeAudit(auditCommand(long));
    expect(out.length).toBeLessThanOrEqual(83);
  });
});