// workspace/ops/edit-contract.test.ts — S3 expectedRevision / dryRun 回归(Hashline)
// 覆盖:成功编辑回灌新 revision、旧 revision 拒绝且不写盘、dryRun 无副作用、
// Hashline 重叠整批拒绝、编辑期间文件被改动、参数校验、声明面。

import { describe, expect, test } from "bun:test";
import { accessSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { createEditTool, type EditOperations } from "../tools/edit";
import { createReadTool } from "../tools/read";
import type { ToolTextContent } from "../tools/types";
import {
  annotateEditResult,
  createEditContractOperations,
  EditRevisionConflictError,
  editParametersWithContract,
  readEditContractArgs,
  type EditContract,
} from "./edit-contract";
import { sha256Short } from "./revision";

const dir = mkdtempSync(join(tmpdir(), "rkh-edit-contract-"));

function textOf(result: { content: Array<{ type: string }> }): string {
  return (result.content.filter((entry) => entry.type === "text") as ToolTextContent[])
    .map((entry) => entry.text)
    .join("\n");
}

function tagOf(text: string): string {
  const match = /^\[.*#([0-9a-f]{4})\]$/im.exec(text);
  if (!match) throw new Error(`missing Hashline tag in: ${text}`);
  return match[1]!;
}

async function readTag(fileName: string): Promise<string> {
  const raw = await createReadTool(dir).execute({ path: fileName });
  return tagOf(textOf(raw));
}

function patch(fileName: string, tag: string, operations: string): string {
  return `[${fileName}#${tag}]\n${operations}`;
}

function fileOps(): EditOperations {
  return {
    access: async (absolutePath) => { accessSync(absolutePath); },
    readFile: async (absolutePath) => readFileSync(absolutePath),
    writeFile: async (absolutePath, content) => writeFileSync(absolutePath, content, "utf-8"),
    removeFile: async (absolutePath) => { unlinkSync(absolutePath); },
    moveFile: async (source, destination) => {
      mkdirSync(dirname(destination), { recursive: true });
      renameSync(source, destination);
    },
  };
}

function makeTool(contract: EditContract, baseOps: EditOperations = fileOps()) {
  return createEditTool(dir, { operations: createEditContractOperations(baseOps, contract) });
}

describe("S3 edit 契约(Hashline)", () => {
  test("成功编辑:文件更新且回执带新 revision 与 fresh tag", async () => {
    const file = join(dir, "basic.txt");
    writeFileSync(file, "alpha beta", "utf-8");
    const tag = await readTag("basic.txt");
    let info: { wrote: boolean; revision: string } | undefined;
    const tool = makeTool({
      expectedRevision: sha256Short(readFileSync(file)),
      dryRun: false,
      onWrite: (next) => { info = next; },
    });
    const raw = await tool.execute({ input: patch("basic.txt", tag, "PUT 1.=1:\n+gamma beta") });
    expect(readFileSync(file, "utf-8")).toBe("gamma beta");
    expect(info?.wrote).toBe(true);
    const annotated = annotateEditResult(raw, info!);
    expect(textOf(annotated)).toContain("Successfully applied Hashline patch to basic.txt.");
    expect(textOf(annotated)).toContain(`New revision: ${sha256Short(readFileSync(file))}.`);
    expect(textOf(annotated)).toContain(`#${tagOf(textOf(raw))}]`);

    // edit 回执里的 fresh tag 可以直接用于下一次编辑,无需重新 read。
    const nextTool = createEditTool(dir);
    await nextTool.execute({ input: patch("basic.txt", tagOf(textOf(raw)), "PUT 1.=1:\n+delta beta") });
    expect(readFileSync(file, "utf-8")).toBe("delta beta");
  });

  test("旧 revision:结构化冲突且不写盘", async () => {
    const file = join(dir, "stale.txt");
    writeFileSync(file, "alpha", "utf-8");
    const tag = await readTag("stale.txt");
    const currentRevision = sha256Short(readFileSync(file));
    const tool = makeTool({ expectedRevision: "deadbeefdeadbeefdeadbeefdeadbeef", dryRun: false });
    let caught: unknown;
    try {
      await tool.execute({ input: patch("stale.txt", tag, "PUT 1.=1:\n+gamma") });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(EditRevisionConflictError);
    const conflict = caught as EditRevisionConflictError;
    expect(conflict.code).toBe("edit_revision_conflict");
    expect(conflict.effectState).toBe("none");
    expect(conflict.currentRevision).toBe(currentRevision);
    expect(conflict.message).toContain("effectState: none");
    expect(conflict.message).toContain(currentRevision);
    expect(readFileSync(file, "utf-8")).toBe("alpha");
  });

  test("dryRun:不写盘但产出 diff、fresh tag 与 would-be revision", async () => {
    const file = join(dir, "dry.txt");
    writeFileSync(file, "alpha", "utf-8");
    const tag = await readTag("dry.txt");
    let info: { wrote: boolean; revision: string } | undefined;
    const tool = makeTool({
      expectedRevision: sha256Short(readFileSync(file)),
      dryRun: true,
      onWrite: (next) => { info = next; },
    });
    const raw = await tool.execute({ input: patch("dry.txt", tag, "PUT 1.=1:\n+beta") });
    expect(readFileSync(file, "utf-8")).toBe("alpha");
    expect(info?.wrote).toBe(false);
    expect(info?.revision).toBe(sha256Short("beta"));
    expect(raw.details?.diff).toContain("beta");
    expect(textOf(raw)).toContain("Successfully applied Hashline patch");
    expect(textOf(raw)).toContain(`#${tagOf(textOf(raw))}]`);
    const annotated = annotateEditResult(raw, info!);
    expect(textOf(annotated)).toContain("Would apply Hashline patch to dry.txt.");
    expect(textOf(annotated)).toContain("Dry run: no file was written.");
    expect(textOf(annotated)).toContain(`Would-be revision: ${info!.revision}.`);
  });

  test("多操作整批失败:重叠操作不写盘", async () => {
    const file = join(dir, "atomic.txt");
    writeFileSync(file, "alpha\nbeta", "utf-8");
    const tag = await readTag("atomic.txt");
    const tool = makeTool({ expectedRevision: sha256Short(readFileSync(file)), dryRun: false });
    await expect(
      tool.execute({ input: patch("atomic.txt", tag, "PUT 1.=1:\n+A\nCUT 1.=2") }),
    ).rejects.toThrow("overlap");
    expect(readFileSync(file, "utf-8")).toBe("alpha\nbeta");
  });

  test("REM/MV 契约:删除不附 revision,dryRun 无副作用", async () => {
    const deleted = join(dir, "contract-delete.txt");
    writeFileSync(deleted, "bye\n", "utf-8");
    const deleteTag = await readTag("contract-delete.txt");
    let info: { wrote: boolean; revision: string; deleted?: boolean } | undefined;
    const dryDelete = makeTool({ expectedRevision: sha256Short(readFileSync(deleted)), dryRun: true, onWrite: (next) => { info = next; } });
    const dryDeleteRaw = await dryDelete.execute({ input: patch("contract-delete.txt", deleteTag, "REM") });
    expect(existsSync(deleted)).toBe(true);
    expect(info?.deleted).toBe(true);
    expect(info?.wrote).toBe(false);
    const dryDeleteText = textOf(annotateEditResult(dryDeleteRaw, info!));
    expect(dryDeleteText).toContain("Dry run: no file was written.");
    expect(dryDeleteText).toContain("Would delete contract-delete.txt.");
    expect(dryDeleteText).not.toContain("Would-be revision");

    const liveDelete = makeTool({ expectedRevision: sha256Short(readFileSync(deleted)), dryRun: false, onWrite: (next) => { info = next; } });
    const liveDeleteRaw = await liveDelete.execute({ input: patch("contract-delete.txt", deleteTag, "REM") });
    expect(existsSync(deleted)).toBe(false);
    const liveDeleteText = textOf(annotateEditResult(liveDeleteRaw, info!));
    expect(liveDeleteText).toBe("Successfully deleted contract-delete.txt.");
    expect(liveDeleteText).not.toContain("New revision");

    const moveSource = join(dir, "contract-move.txt");
    const moveDest = join(dir, "contract-moved.txt");
    writeFileSync(moveSource, "move\n", "utf-8");
    const moveTag = await readTag("contract-move.txt");
    const dryMove = makeTool({ dryRun: true, onWrite: (next) => { info = next; } });
    const dryMoveRaw = await dryMove.execute({ input: patch("contract-move.txt", moveTag, "MV contract-moved.txt") });
    expect(existsSync(moveSource)).toBe(true);
    expect(existsSync(moveDest)).toBe(false);
    expect(info?.wrote).toBe(false);
    expect(info?.revision).toBe(sha256Short("move\n"));
    const dryMoveText = textOf(annotateEditResult(dryMoveRaw, info!));
    expect(dryMoveText).toContain("Would move contract-move.txt to contract-moved.txt.");
    expect(dryMoveText).toContain(`Would-be revision: ${info!.revision}.`);
  });

  test("编辑准备期间文件被改动:拒绝写入", async () => {
    const file = join(dir, "racy.txt");
    writeFileSync(file, "alpha", "utf-8");
    const tag = await readTag("racy.txt");
    let reads = 0;
    const base: EditOperations = {
      access: async () => {},
      readFile: async () => {
        reads += 1;
        // 第一次是内核读(编辑基线),第二次是写前复核(模拟人类刚改过)。
        return Buffer.from(reads === 1 ? "alpha" : "alpha changed", "utf-8");
      },
      writeFile: async () => {
        throw new Error("should not write");
      },
    };
    const tool = makeTool({ expectedRevision: sha256Short("alpha"), dryRun: false }, base);
    await expect(
      tool.execute({ input: patch("racy.txt", tag, "PUT 1.=1:\n+gamma") }),
    ).rejects.toThrow("changed while the edit was being prepared");
  });

  test("参数解析:非法类型整单拒绝,缺省保持旧行为", () => {
    expect(readEditContractArgs({ input: "[x#ABCD]" })).toEqual({ ok: true, contract: { dryRun: false } });
    expect(readEditContractArgs({ input: "[x#ABCD]", expectedRevision: "  abc  ", dryRun: true })).toEqual({
      ok: true,
      contract: { expectedRevision: "abc", dryRun: true },
    });
    expect(readEditContractArgs({ input: "[x#ABCD]", expectedRevision: 42 }).ok).toBe(false);
    expect(readEditContractArgs({ input: "[x#ABCD]", dryRun: "yes" }).ok).toBe(false);
  });

  test("声明面:补两个可选参数且不破坏原有 required", () => {
    const parameters = {
      type: "object",
      properties: { input: { type: "string" } },
      required: ["input"],
    };
    const withContract = editParametersWithContract(parameters);
    const properties = withContract.properties as Record<string, unknown>;
    expect(Object.keys(properties)).toEqual(["input", "expectedRevision", "dryRun"]);
    expect(withContract.required).toEqual(["input"]);
  });
});
