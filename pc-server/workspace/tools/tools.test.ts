// workspace/tools/tools.test.ts — pi 移植层回归(M1-2)
// 目标不是重测 pi(上游自有测试),而是验证移植后行为完好:schema/文案锚点、
// edit 的 BOM/CRLF 往返与错误文案、read 的截断续读提示、write 回执、
// mutation queue 串行化、truncate 边界、bash 冒烟(本机有 bash 才跑)。
import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createBashTool } from "./bash";
import { createEditTool, prepareEditArguments, type EditOperations } from "./edit";
import { HashlineError } from "../ops/hashline";
import { createReadTool } from "./read";
import { createWriteTool } from "./write";
import { withFileMutationQueue, withFileMutationQueues } from "./file-mutation-queue";
import { getShellConfig } from "./shell";
import { truncateHead, truncateTail } from "./truncate";
import type { ToolTextContent } from "./types";

const dir = mkdtempSync(join(tmpdir(), "rkh-pi-tools-"));

function textOf(result: { content: Array<{ type: string }> }): string {
  return (result.content.filter((c) => c.type === "text") as ToolTextContent[]).map((c) => c.text).join("\n");
}

function tagOf(text: string): string {
  const match = /^\[.*#([0-9a-f]{4})\]$/im.exec(text);
  if (!match) throw new Error(`missing Hashline tag in: ${text}`);
  return match[1]!;
}

describe("read(pi 语义)", () => {
  test("offset/limit 与续读提示文案", async () => {
    const file = join(dir, "read-target.txt");
    writeFileSync(file, Array.from({ length: 100 }, (_, i) => `line-${i + 1}`).join("\n"));
    const tool = createReadTool(dir);
    const result = await tool.execute({ path: "read-target.txt", offset: 10, limit: 5 });
    const text = textOf(result);
    expect(text).toContain("line-10");
    expect(text).toContain("line-14");
    expect(text).toContain("[86 more lines in file. Use offset=15 to continue.]");
  });

  test("offset 越界报 pi 原文错误", async () => {
    const file = join(dir, "read-short.txt");
    writeFileSync(file, "only\n");
    const tool = createReadTool(dir);
    await expect(tool.execute({ path: "read-short.txt", offset: 99 })).rejects.toThrow("beyond end of file");
  });

  test("超限文件截断并给续读 offset", async () => {
    const file = join(dir, "read-big.txt");
    writeFileSync(file, Array.from({ length: 3000 }, (_, i) => `L${i}`).join("\n"));
    const tool = createReadTool(dir);
    const result = await tool.execute({ path: "read-big.txt" });
    expect(result.details?.truncation?.truncated).toBe(true);
    expect(textOf(result)).toContain("Use offset=2001 to continue.");
  });
});

describe("write(pi 语义)", () => {
  test("自动建父目录 + 字节数回执", async () => {
    const tool = createWriteTool(dir);
    const result = await tool.execute({ path: "nested/deep/new.txt", content: "hello" });
    expect(textOf(result)).toBe("Successfully wrote 5 bytes to nested/deep/new.txt");
    expect(readFileSync(join(dir, "nested/deep/new.txt"), "utf-8")).toBe("hello");
  });
});

describe("edit(Hashline 强制契约)", () => {
  test("多处 Hashline 编辑 + BOM/CRLF 往返保持", async () => {
    const file = join(dir, "edit-crlf.txt");
    writeFileSync(file, "\uFEFFalpha\r\nbeta\r\ngamma\r\n");
    const readTool = createReadTool(dir);
    const tag = tagOf(textOf(await readTool.execute({ path: "edit-crlf.txt" })));
    const tool = createEditTool(dir);
    const result = await tool.execute({
      input: `[edit-crlf.txt#${tag}]\nPUT 1.=1:\n+ALPHA\nPUT 3.=3:\n+GAMMA`,
    });
    expect(textOf(result)).toContain("Successfully applied Hashline patch to edit-crlf.txt.");
    expect(result.details?.diff).toContain("+");
    expect(result.details?.patch).toContain("@@");
    expect(result.details?.changedFiles).toEqual(["edit-crlf.txt"]);
    expect(textOf(result)).toContain(`#${result.details?.hashlineTag}]`);
    // BOM 与 CRLF 都要原样保留
    expect(readFileSync(file, "utf-8")).toBe("\uFEFFALPHA\r\nbeta\r\nGAMMA\r\n");
  });

  test("stale snapshot 拒绝且不写盘;未显示行与重叠操作拒绝", async () => {
    const file = join(dir, "edit-stale.txt");
    writeFileSync(file, "alpha\nbeta\ngamma\n");
    const readTool = createReadTool(dir);
    const tag = tagOf(textOf(await readTool.execute({ path: "edit-stale.txt" })));
    writeFileSync(file, "changed\nbeta\ngamma\n");
    const tool = createEditTool(dir);
    await expect(tool.execute({ input: `[edit-stale.txt#${tag}]\nPUT 1.=1:\n+ALPHA` }))
      .rejects.toThrow("changed after the latest read");
    expect(readFileSync(file, "utf-8")).toBe("changed\nbeta\ngamma\n");

    const windowTag = tagOf(textOf(await readTool.execute({ path: "edit-stale.txt", offset: 2, limit: 1 })));
    await expect(tool.execute({ input: `[edit-stale.txt#${windowTag}]\nPUT 1.=1:\n+X` }))
      .rejects.toThrow("was not displayed by the latest read");
    await expect(tool.execute({ input: `[edit-stale.txt#${windowTag}]\nPUT 2.=2:\n+X\nPUT 2.=2:\n+Y` }))
      .rejects.toThrow("overlap");
  });

  test("CUT + 命名/匿名 register 跨文件粘贴", async () => {
    const source = join(dir, "edit-source.txt");
    const dest = join(dir, "edit-dest.txt");
    writeFileSync(source, "one\ntwo\n");
    writeFileSync(dest, "base\n");
    const readTool = createReadTool(dir);
    const sourceTag = tagOf(textOf(await readTool.execute({ path: "edit-source.txt" })));
    const destTag = tagOf(textOf(await readTool.execute({ path: "edit-dest.txt" })));
    const tool = createEditTool(dir);
    const result = await tool.execute({
      input: `[edit-source.txt#${sourceTag}]\nCUT 1.=1 @fn\n[edit-dest.txt#${destTag}]\nPUT <1 @fn`,
    });
    expect(textOf(result)).toContain("Successfully applied Hashline patch");
    expect(readFileSync(source, "utf-8")).toBe("two\n");
    expect(readFileSync(dest, "utf-8")).toBe("one\nbase\n");
  });


  test("多文件整批校验:后一文件 stale 时前一文件绝不落盘", async () => {
    const first = join(dir, "atomic-first.txt");
    const second = join(dir, "atomic-second.txt");
    writeFileSync(first, "one\n");
    writeFileSync(second, "two\n");
    const readTool = createReadTool(dir);
    const firstTag = tagOf(textOf(await readTool.execute({ path: "atomic-first.txt" })));
    const secondTag = tagOf(textOf(await readTool.execute({ path: "atomic-second.txt" })));
    writeFileSync(second, "changed\n");
    const tool = createEditTool(dir);
    await expect(tool.execute({
      input: `[atomic-first.txt#${firstTag}]\nPUT 1.=1:\n+ONE\n[atomic-second.txt#${secondTag}]\nPUT 1.=1:\n+TWO`,
    })).rejects.toThrow("changed after the latest read");
    expect(readFileSync(first, "utf-8")).toBe("one\n");
    expect(readFileSync(second, "utf-8")).toBe("changed\n");
  });

  test("同一插入缝隙的 replace 与 insert 顺序稳定", async () => {
    for (const [suffix, ops] of [["a", "PUT 1.=1:\n+X\nPUT <1:\n+Z"], ["b", "PUT <1:\n+Z\nPUT 1.=1:\n+X"]] as const) {
      const name = `edit-order-${suffix}.txt`;
      writeFileSync(join(dir, name), "alpha\nbeta");
      const tag = tagOf(textOf(await createReadTool(dir).execute({ path: name })));
      await createEditTool(dir).execute({ input: `[${name}#${tag}]\n${ops}` });
      expect(readFileSync(join(dir, name), "utf-8")).toBe("Z\nX\nbeta");
    }
  });
  test("旧 oldText/newText、edits 字符串与无 input 一律 hashline_required", () => {
    for (const legacy of [
      { path: "a.txt", oldText: "x", newText: "y" },
      { path: "a.txt", edits: [{ oldText: "x", newText: "y" }] },
      { path: "a.txt", edits: '[{"oldText":"x","newText":"y"}]' },
    ]) {
      let caught: unknown;
      try { prepareEditArguments(legacy); } catch (error) { caught = error; }
      expect(caught).toBeInstanceOf(HashlineError);
      expect((caught as HashlineError).code).toBe("hashline_required");
      expect((caught as HashlineError).effectState).toBe("none");
    }
  });

  test("REM 删除文件;仅允许 CUT 伴随且 stale tag 不删除", async () => {
    const file = join(dir, "edit-remove.txt");
    writeFileSync(file, "one\ntwo\n");
    const readTool = createReadTool(dir);
    const tag = tagOf(textOf(await readTool.execute({ path: "edit-remove.txt" })));
    const tool = createEditTool(dir);
    const wrongTag = tag === "0000" ? "ffff" : "0000";
    await expect(tool.execute({ input: `[edit-remove.txt#${wrongTag}]\nREM` })).rejects.toThrow("stale");
    expect(existsSync(file)).toBe(true);
    await expect(tool.execute({ input: `[edit-remove.txt#${tag}]\nPUT 1.=1:\n+X\nREM` })).rejects.toThrow("REM");
    await expect(tool.execute({ input: `[edit-remove.txt#${tag}]\nREM\nMV other.txt` })).rejects.toThrow("Only one file-level op");
    const result = await tool.execute({ input: `[edit-remove.txt#${tag}]\nCUT 1.=1 @gone\nREM` });
    expect(textOf(result)).toContain("Successfully deleted edit-remove.txt.");
    expect(textOf(result)).not.toContain("[edit-remove.txt#");
    expect(existsSync(file)).toBe(false);
    expect(result.details?.hashlineTag).toBeUndefined();
  });

  test("MV 编辑后移动文件;引号目标与后续 fresh tag 可用", async () => {
    const source = join(dir, "edit-move.txt");
    const destination = join(dir, "nested", "moved file.txt");
    writeFileSync(source, "head\nbody\n");
    const readTool = createReadTool(dir);
    const tag = tagOf(textOf(await readTool.execute({ path: "edit-move.txt" })));
    const tool = createEditTool(dir);
    const wrongTag = tag === "0000" ? "ffff" : "0000";
    await expect(tool.execute({ input: `[edit-move.txt#${wrongTag}]\nMV nested/nope.txt` })).rejects.toThrow("stale");
    expect(existsSync(source)).toBe(true);
    expect(existsSync(destination)).toBe(false);
    const result = await tool.execute({
      input: `[edit-move.txt#${tag}]\nPUT 2.=2:\n+EDITED\nMV "nested/moved file.txt"`,
    });
    expect(textOf(result)).toContain("Successfully moved edit-move.txt to nested/moved file.txt.");
    expect(textOf(result)).toContain("[nested/moved file.txt#");
    expect(result.details?.changedFiles).toEqual(["nested/moved file.txt"]);
    expect(existsSync(source)).toBe(false);
    expect(readFileSync(destination, "utf-8")).toBe("head\nEDITED\n");
    const freshTag = tagOf(textOf(result));
    await createEditTool(dir).execute({ input: `[nested/moved file.txt#${freshTag}]\nPUT 1.=1:\n+HEAD` });
    expect(readFileSync(destination, "utf-8")).toBe("HEAD\nEDITED\n");
  });

  test("MV 拒绝同路径/批次源冲突,并可覆盖既有目标", async () => {
    const a = join(dir, "edit-mv-a.txt");
    const b = join(dir, "edit-mv-b.txt");
    const existing = join(dir, "edit-mv-existing.txt");
    writeFileSync(a, "a\n");
    writeFileSync(b, "b\n");
    writeFileSync(existing, "old\n");
    const readTool = createReadTool(dir);
    const tagA = tagOf(textOf(await readTool.execute({ path: "edit-mv-a.txt" })));
    const tagB = tagOf(textOf(await readTool.execute({ path: "edit-mv-b.txt" })));
    const tool = createEditTool(dir);
    await expect(tool.execute({ input: `[edit-mv-a.txt#${tagA}]\nMV edit-mv-a.txt` })).rejects.toThrow("must differ");
    await expect(tool.execute({
      input: `[edit-mv-a.txt#${tagA}]\nMV edit-mv-b.txt\n[edit-mv-b.txt#${tagB}]\nPUT 1.=1:\n+B`,
    })).rejects.toThrow("conflicts");
    const result = await tool.execute({ input: `[edit-mv-a.txt#${tagA}]\nMV edit-mv-existing.txt` });
    expect(textOf(result)).toContain("Successfully moved edit-mv-a.txt to edit-mv-existing.txt.");
    expect(existsSync(a)).toBe(false);
    expect(readFileSync(existing, "utf-8")).toBe("a\n");
    expect(readFileSync(b, "utf-8")).toBe("b\n");
  });

  test("Phase2 失败时回滚已写入/删除/移动的文件", async () => {
    const a = join(dir, "edit-rollback-a.txt");
    const b = join(dir, "edit-rollback-b.txt");
    const moved = join(dir, "edit-rollback-moved.txt");
    writeFileSync(a, "alpha\n");
    writeFileSync(b, "beta\n");
    const readTool = createReadTool(dir);
    const tagA = tagOf(textOf(await readTool.execute({ path: "edit-rollback-a.txt" })));
    const tagB = tagOf(textOf(await readTool.execute({ path: "edit-rollback-b.txt" })));
    const files = new Map<string, string>([[a, "alpha\n"], [b, "beta\n"]]);
    const failPath = b;
    const ops: EditOperations = {
      access: async (p) => {
        if (files.has(p)) return;
        const error = new Error(`ENOENT: no such file '${p}'`) as Error & { code?: string };
        error.code = "ENOENT";
        throw error;
      },
      readFile: async (p) => Buffer.from(files.get(p) ?? "", "utf-8"),
      writeFile: async (p, content) => {
        if (p === failPath) throw new Error("sandbox write failed");
        files.set(p, content);
      },
      removeFile: async (p) => { files.delete(p); },
      moveFile: async (from, to) => {
        const content = files.get(from);
        if (content === undefined) throw new Error("ENOENT");
        files.delete(from);
        files.set(to, content);
      },
    };
    const tool = createEditTool(dir, { operations: ops });
    await expect(tool.execute({
      input: `[edit-rollback-a.txt#${tagA}]\nPUT 1.=1:\n+ALPHA\nMV edit-rollback-moved.txt\n[edit-rollback-b.txt#${tagB}]\nPUT 1.=1:\n+BETA`,
    })).rejects.toThrow("sandbox write failed");
    expect(files.get(a)).toBe("alpha\n");
    expect(files.get(b)).toBe("beta\n");
    expect(files.has(moved)).toBe(false);
    await expect(tool.execute({
      input: `[edit-rollback-a.txt#${tagA}]\nREM\n[edit-rollback-b.txt#${tagB}]\nPUT 1.=1:\n+BETA`,
    })).rejects.toThrow("sandbox write failed");
    expect(files.get(a)).toBe("alpha\n");
    expect(files.get(b)).toBe("beta\n");
  });

  test("语法块:PUT N*/PUT >N*/CUT N*/寄存器跨文件/未解析降级与单行错误", async () => {
    const readTool = createReadTool(dir);
    const tool = createEditTool(dir);
    const blockText = "function outer() {\n  if true {\n    work();\n  }\n}\nconst tail = 1;\n";
    const replaceFile = join(dir, "edit-block-replace.ts");
    writeFileSync(replaceFile, blockText);
    const replaceTag = tagOf(textOf(await readTool.execute({ path: "edit-block-replace.ts" })));
    await tool.execute({ input: `[edit-block-replace.ts#${replaceTag}]\nPUT 2*:\n+  if false {}` });
    expect(readFileSync(replaceFile, "utf-8")).toBe("function outer() {\n  if false {}\n}\nconst tail = 1;\n");

    const insertFile = join(dir, "edit-block-insert.ts");
    writeFileSync(insertFile, blockText);
    const insertTag = tagOf(textOf(await readTool.execute({ path: "edit-block-insert.ts" })));
    await tool.execute({ input: `[edit-block-insert.ts#${insertTag}]\nPUT >2*:\n+  // after if` });
    expect(readFileSync(insertFile, "utf-8")).toBe("function outer() {\n  if true {\n    work();\n  }\n  // after if\n}\nconst tail = 1;\n");

    const source = join(dir, "edit-block-source.ts");
    const dest = join(dir, "edit-block-dest.ts");
    writeFileSync(source, "function source() {\n  if true {\n    work();\n  }\n}\n");
    writeFileSync(dest, "function target() {\n  if false {\n    idle();\n  }\n}\n");
    const sourceTag = tagOf(textOf(await readTool.execute({ path: "edit-block-source.ts" })));
    const destTag = tagOf(textOf(await readTool.execute({ path: "edit-block-dest.ts" })));
    await tool.execute({
      input: `[edit-block-source.ts#${sourceTag}]\nCUT 2* @block\n[edit-block-dest.ts#${destTag}]\nPUT 2* @block`,
    });
    expect(readFileSync(source, "utf-8")).toBe("function source() {\n}\n");
    expect(readFileSync(dest, "utf-8")).toBe("function target() {\n  if true {\n    work();\n  }\n}\n");

    const plain = join(dir, "edit-block-plain.txt");
    writeFileSync(plain, "alpha\nbeta\n");
    const plainTag = tagOf(textOf(await readTool.execute({ path: "edit-block-plain.txt" })));
    await expect(tool.execute({ input: `[edit-block-plain.txt#${plainTag}]\nPUT 1*:\n+X` }))
      .rejects.toThrow("resolvable multi-line syntax block");
    await tool.execute({ input: `[edit-block-plain.txt#${plainTag}]\nPUT >1*:\n+AFTER` });
    expect(readFileSync(plain, "utf-8")).toBe("alpha\nAFTER\nbeta\n");

    const single = join(dir, "edit-block-single.ts");
    writeFileSync(single, "if (x) { work(); }\nconst tail = 1;\n");
    const singleTag = tagOf(textOf(await readTool.execute({ path: "edit-block-single.ts" })));
    await expect(tool.execute({ input: `[edit-block-single.ts#${singleTag}]\nPUT 1*:\n+Y` }))
      .rejects.toThrow("single-line block");

    const md = join(dir, "edit-block.md");
    writeFileSync(md, "# Title\nintro\n## A\na1\n## B\nb1\n");
    const mdTag = tagOf(textOf(await readTool.execute({ path: "edit-block.md" })));
    await tool.execute({ input: `[edit-block.md#${mdTag}]\nPUT 3*:\n+## A\n+a1 updated\n+a2` });
    expect(readFileSync(md, "utf-8")).toBe("# Title\nintro\n## A\na1 updated\na2\n## B\nb1\n");

    const py = join(dir, "edit-block.py");
    writeFileSync(py, "def f():\n    if x:\n        a()\n    b()\nc()\n");
    const pyTag = tagOf(textOf(await readTool.execute({ path: "edit-block.py" })));
    await tool.execute({ input: `[edit-block.py#${pyTag}]\nPUT 2*:\n+    if y:\n+        b()` });
    expect(readFileSync(py, "utf-8")).toBe("def f():\n    if y:\n        b()\n    b()\nc()\n");
  });
});

describe("file-mutation-queue", () => {
  test("同文件串行、异文件并行", async () => {
    const order: string[] = [];
    const gate = Promise.withResolvers<void>();
    const first = withFileMutationQueue(join(dir, "queue-a.txt"), async () => {
      order.push("a1-start");
      await gate.promise;
      order.push("a1-end");
    });
    const second = withFileMutationQueue(join(dir, "queue-a.txt"), async () => {
      order.push("a2");
    });
    const other = withFileMutationQueue(join(dir, "queue-b.txt"), async () => {
      order.push("b");
    });
    await other;
    expect(order).toContain("b");
    expect(order).not.toContain("a2"); // 同文件第二个必须等第一个
    gate.resolve();
    await Promise.all([first, second]);
    expect(order.indexOf("a1-end")).toBeLessThan(order.indexOf("a2"));
  });

  test("多文件批次按稳定顺序加锁,参数顺序不同也不死锁", async () => {
    const a = join(dir, "queue-multi-a.txt");
    const b = join(dir, "queue-multi-b.txt");
    const first = withFileMutationQueues([b, a], async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      return "first";
    });
    const second = withFileMutationQueues([a, b], async () => "second");
    expect(await Promise.all([first, second])).toEqual(["first", "second"]);
  });
});

describe("truncate", () => {
  test("head/tail 行数与字节双限", () => {
    const content = Array.from({ length: 10 }, (_, i) => `l${i}`).join("\n");
    const head = truncateHead(content, { maxLines: 3 });
    expect(head.truncated).toBe(true);
    expect(head.content).toBe("l0\nl1\nl2");
    const tail = truncateTail(content, { maxLines: 2 });
    expect(tail.content).toBe("l8\nl9");
    const byBytes = truncateHead("x".repeat(100), { maxBytes: 10 });
    expect(byBytes.firstLineExceedsLimit).toBe(true);
  });
});

describe("bash(冒烟,本机有 bash 才跑)", () => {
  let hasBash = true;
  try { getShellConfig(); } catch { hasBash = false; }

  test.if(hasBash)("echo 往返 + exitCode 结构化", async () => {
    const tool = createBashTool(dir);
    const result = await tool.execute({ command: "echo workspace-smoke" });
    expect(textOf(result)).toContain("workspace-smoke");
    expect(result.details?.exitCode).toBe(0);
  });

  test.if(hasBash)("非零退出码走 pi 报错文案", async () => {
    const tool = createBashTool(dir);
    await expect(tool.execute({ command: "exit 7" })).rejects.toThrow("Command exited with code 7");
  });

  test.if(hasBash)("abort 杀进程树", async () => {
    const tool = createBashTool(dir);
    const controller = new AbortController();
    const pending = tool.execute({ command: "sleep 30" }, controller.signal);
    setTimeout(() => controller.abort(), 300);
    await expect(pending).rejects.toThrow("Command aborted");
  }, 10_000);
});
