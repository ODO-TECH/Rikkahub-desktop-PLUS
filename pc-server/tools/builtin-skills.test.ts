import { describe, expect, it } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { skillsDir } from "../foundation/paths";
import { listSkills } from "./skills";
import { ensureBuiltinSkills, runSkillScript, BUILTIN_MOEGIRL_SKILL_NAME, markBuiltinMoegirlSkillDeleted } from "./builtin-skills";
import { openAiSkillTools } from "./definitions";

describe("内置萌百 skill（替代内置 MCP）", () => {
  it("播种 SKILL.md 与脚本到 skillsDir，并能被 listSkills 列出", () => {
    ensureBuiltinSkills();
    const root = join(skillsDir, BUILTIN_MOEGIRL_SKILL_NAME);
    expect(existsSync(join(root, "SKILL.md"))).toBe(true);
    expect(existsSync(join(root, "scripts", "cli.js"))).toBe(true);
    expect(existsSync(join(root, "scripts", "core.js"))).toBe(true);
    expect(existsSync(join(root, "scripts", "aliases.json"))).toBe(true);
    const skill = listSkills().find((item) => item.name === BUILTIN_MOEGIRL_SKILL_NAME);
    expect(skill).toBeDefined();
    const body = readFileSync(join(root, "SKILL.md"), "utf8");
    expect(body).toContain("scripts/cli.js");
    expect(body).not.toContain("优先用 MCP");
  });

  it("拒绝越出 scripts/ 目录或非 JS 文件路径", async () => {
    ensureBuiltinSkills();
    expect(() => runSkillScript(BUILTIN_MOEGIRL_SKILL_NAME, "../evil.js")).toThrow();
    expect(() => runSkillScript(BUILTIN_MOEGIRL_SKILL_NAME, "SKILL.md")).toThrow();
    expect(() => runSkillScript(BUILTIN_MOEGIRL_SKILL_NAME, "scripts/package.json")).toThrow();
    expect(() => runSkillScript(BUILTIN_MOEGIRL_SKILL_NAME, "scripts/missing.js")).toThrow();
    expect(() => runSkillScript(BUILTIN_MOEGIRL_SKILL_NAME, "scripts/cli.js", "not-array" as unknown)).toThrow();
  });

  it("use_skill schema 暴露 script 与 args", () => {
    ensureBuiltinSkills();
    const assistant = { name: "test", enabledSkills: [BUILTIN_MOEGIRL_SKILL_NAME] } as never;
    const tools = openAiSkillTools(assistant);
    expect(tools).toHaveLength(1);
    const params = tools[0].function.parameters as { properties: Record<string, unknown> };
    expect(params.properties.script).toBeDefined();
    expect(params.properties.args).toBeDefined();
  });

  it("通过当前运行时直接执行 scripts/cli.js --help（无需外部 node）", async () => {
    ensureBuiltinSkills();
    const out = await runSkillScript(BUILTIN_MOEGIRL_SKILL_NAME, "scripts/cli.js", ["--help"]);
    expect(out.exitCode).toBe(0);
    expect(out.content).toContain("萌娘百科检索 CLI");
    expect(out.content).toContain("search");
  }, 30000);

  it("删除标记只在目录不存在时阻止复活", () => {
    ensureBuiltinSkills();
    markBuiltinMoegirlSkillDeleted();
    const markerPath = join(skillsDir, "..", ".builtin-moegirl-skill-state");
    expect(readFileSync(markerPath, "utf8").trim()).toBe("deleted");
    ensureBuiltinSkills();
    expect(readFileSync(markerPath, "utf8").trim()).not.toBe("deleted");
  });
});
