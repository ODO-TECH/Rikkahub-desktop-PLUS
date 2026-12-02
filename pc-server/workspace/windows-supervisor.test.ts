import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { superviseWindowsSandbox } from "./windows-supervisor";
import type { WindowsSandboxChild } from "./low-integrity";

describe("Windows sandbox browser handoff", () => {
  async function run(args: string[], entry = "http://localhost:17455/") {
    const root = mkdtempSync(join(tmpdir(), "reimu-browser-handoff-"));
    const path = join(root, "startup.json");
    const opened: string[] = [];
    let disposed = false;
    const child: WindowsSandboxChild = {
      pid: 100001,
      exitCode: () => 0,
      dispose: () => { disposed = true; },
    };
    writeFileSync(path, JSON.stringify({ pid: child.pid, uiOrigin: "http://localhost:17455/", uiEntry: entry }));
    try {
      const code = await superviseWindowsSandbox(child, {
        exe: process.execPath, args, cwd: root, env: { RIKKAHUB_SANDBOX_STARTUP_FILE: path },
      }, target => { opened.push(target); });
      return { code, opened, disposed };
    } finally { rmSync(root, { recursive: true, force: true }); }
  }

  test("unflagged startup opens the validated URL in the parent supervising the Low child", async () => {
    const result = await run([]);
    expect(result.opened).toEqual(["http://localhost:17455/"]);
    expect(result.disposed).toBe(true);
    expect(result.code).toBe(0);
  });

  test("no-open, development and Tauri retain their explicit browser-free behavior", async () => {
    for (const flag of ["--no-open", "--dev", "--ui-shell"]) {
      expect((await run([flag])).opened).toEqual([]);
    }
  });

  test("a compromised startup record cannot ask the normal parent to open a file or external site", async () => {
    for (const entry of ["file:///C:/Windows/notepad.exe", "http://example.com:17455/", "http://user:pass@localhost:17455/", "cmd /c calc"]) {
      expect((await run([], entry)).opened).toEqual([]);
    }
  });
});
