// tools/builtin-skills.ts — 内置 Skill 播种与脚本执行
// 内置萌娘百科检索 skill（同步自本机 moegirl-wiki 技能）替代原内置萌百 MCP。
// 不再内置任何 MCP 服务器。

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { dataDir, skillsDir } from "../foundation/paths";
import { safeSkillFile } from "./skills";
import { MOEGIRL_WIKI_FILES, MOEGIRL_WIKI_REVISION } from "./builtin-skills-assets";

export const BUILTIN_MOEGIRL_SKILL_NAME = "moegirl-wiki";
export const BUILTIN_MOEGIRL_SKILL_MIGRATION = "builtin-moegirl-skill-v1";

const MAX_STDOUT_CHARS = 120_000;
const MAX_STDERR_CHARS = 16_000;

function builtinMarkerPath() {
  return join(skillsDir, "..", ".builtin-moegirl-skill-state");
}

/** 把内置萌百 skill 写入 <dataDir>/skills/moegirl-wiki。
 *  - 目录存在时同步内嵌文件（保证版本升级后脚本与说明同步更新）；
 *  - 若用户把整个目录删除过（标记为 deleted），尊重用户删除选择不再复活。 */
export function ensureBuiltinSkills() {
  const skillRoot = resolve(skillsDir, BUILTIN_MOEGIRL_SKILL_NAME);
  const marker = builtinMarkerPath();
  if (!existsSync(skillRoot) && existsSync(marker) && readFileSync(marker, "utf8").trim() === "deleted") {
    return [];
  }
  mkdirSync(skillRoot, { recursive: true });
  for (const [rel, content] of Object.entries(MOEGIRL_WIKI_FILES)) {
    const target = resolve(skillRoot, rel);
    const relCheck = relative(skillRoot, target);
    if (!relCheck || relCheck.startsWith("..") || isAbsolute(relCheck)) {
      throw new Error("Invalid builtin skill file path: " + rel);
    }
    mkdirSync(dirname(target), { recursive: true });
    if (!existsSync(target) || readFileSync(target, "utf8") !== content) {
      writeFileSync(target, content, "utf8");
    }
  }
  try {
    writeFileSync(marker, MOEGIRL_WIKI_REVISION, "utf8");
  } catch {
    // 标记写失败不影响技能可用。
  }
  return [BUILTIN_MOEGIRL_SKILL_NAME];
}

export function markBuiltinMoegirlSkillDeleted() {
  try {
    writeFileSync(builtinMarkerPath(), "deleted", "utf8");
  } catch {}
}

export interface SkillScriptRunResult {
  name: string;
  script: string;
  exitCode: number;
  content: string;
  stderr?: string;
}

/** 直接用当前 JS 运行时执行技能 scripts/ 下的 .js/.mjs/.cjs 脚本（不经 shell）。
 *  - 源码运行下 process.execPath 是 bun/node；编译成 rikkahub-pc.exe 后仍是 Bun 运行时，
 *    通过 BUN_BE_BUN=1 让它以 CLI 方式执行目标脚本。
 *  - 不依赖系统 PATH 中的 node，也不把参数拼进 shell 命令串，无注入风险。 */
export function runSkillScript(
  skillName: string,
  scriptRel: string,
  rawArgs: unknown = [],
  timeoutMs = 90_000,
): Promise<SkillScriptRunResult> {
  const rel = String(scriptRel ?? "").trim().split(String.fromCharCode(92)).join("/");
  if (!rel || rel.startsWith("/") || /^[A-Za-z]:/.test(rel) || !rel.startsWith("scripts/")) {
    throw new Error("Script path must be a relative path inside the skill's scripts/ directory (e.g. 'scripts/cli.js').");
  }
  const dot = rel.lastIndexOf(".");
  const ext = dot >= 0 ? rel.slice(dot).toLowerCase() : "";
  if (ext !== ".js" && ext !== ".mjs" && ext !== ".cjs") {
    throw new Error("Only .js / .mjs / .cjs scripts can be executed via use_skill.");
  }
  const target = safeSkillFile(skillName, rel);
  if (!target || !existsSync(target)) {
    throw new Error("Script '" + rel + "' not found in skill '" + skillName + "'");
  }
  const scriptsRoot = safeSkillFile(skillName, "scripts");
  if (!scriptsRoot) throw new Error("Skill directory not found.");
  const relToScripts = relative(resolve(scriptsRoot), resolve(target));
  if (!relToScripts || relToScripts.startsWith("..") || isAbsolute(relToScripts)) {
    throw new Error("Script path escapes scripts/ directory.");
  }
  if (!Array.isArray(rawArgs)) {
    throw new Error("'args' must be an array of strings.");
  }
  if (rawArgs.length > 32) throw new Error("'args' supports at most 32 items.");
  const args = rawArgs.map((item) => {
    const s = String(item ?? "");
    if (s.includes(String.fromCharCode(0))) throw new Error("Script arguments cannot contain NUL bytes.");
    if (s.length > 8000) throw new Error("Script argument too long (max 8000 chars).");
    return s;
  });
  const cacheDir = join(dataDir, "cache", "moegirl-wiki");
  mkdirSync(cacheDir, { recursive: true });

  return new Promise<SkillScriptRunResult>((resolvePromise, reject) => {
    const child = spawn(process.execPath, [target, ...args], {
      cwd: dirname(target),
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        BUN_BE_BUN: "1",
        MOEGIRL_WIKI_CACHE: process.env.MOEGIRL_WIKI_CACHE || cacheDir,
      },
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      try { child.kill(); } catch {}
      settled = true;
      reject(new Error("Skill script timed out after " + Math.round(timeoutMs / 1000) + "s: " + rel));
    }, timeoutMs);
    if (typeof timer.unref === "function") timer.unref();

    child.stdout?.on("data", (chunk: Buffer | string) => {
      if (stdout.length < MAX_STDOUT_CHARS * 2) stdout += String(chunk);
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      if (stderr.length < MAX_STDERR_CHARS * 2) stderr += String(chunk);
    });
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise({
        name: skillName,
        script: rel,
        exitCode: typeof code === "number" ? code : 1,
        content: stdout.slice(0, MAX_STDOUT_CHARS).trim(),
        ...(stderr.trim() ? { stderr: stderr.trim().slice(0, MAX_STDERR_CHARS) } : {}),
      });
    });
  });
}
