import { describe, expect, it } from "bun:test";
import { normalizeState } from "./state-load";
import { BUILTIN_MOEGIRL_SKILL_MIGRATION, BUILTIN_MOEGIRL_SKILL_NAME } from "../tools/builtin-skills";
import { defaultSettings } from "../app-config/defaults";

describe("内置 MCP 移除与萌百 skill 迁移", () => {
  it("normalizeState 剔除 builtin_fetch/builtin_moegirl 并一次性为助手启用萌百 skill", () => {
    const base = defaultSettings();
    const state = {
      settings: {
        ...base,
        mcpServers: [
          { id: "builtin_fetch", name: "@rikkahub/fetch", type: "builtin" },
          { id: "builtin_moegirl", name: "@rikkahub/moegirl", type: "builtin" },
          { id: "http1", name: "remote", type: "streamable_http", url: "https://example.com/mcp" },
        ],
        assistants: (base.assistants ?? []).map((a, idx) => ({
          ...a,
          mcpServers: ["builtin_fetch", "http1"],
          enabledSkills: idx === 0 ? [] : ["other-skill"],
        })),
      },
      appliedMigrations: [],
    } as unknown as Parameters<typeof normalizeState>[0];

    const first = normalizeState(state);
    expect(first.settings.mcpServers.map((m: unknown) => (m as { id: string }).id)).toEqual(["http1"]);
    expect(first.settings.assistants.every((a) => !a.mcpServers.includes("builtin_fetch"))).toBe(true);
    for (const a of first.settings.assistants) {
      expect(a.enabledSkills).toContain(BUILTIN_MOEGIRL_SKILL_NAME);
    }
    expect(first.appliedMigrations).toContain(BUILTIN_MOEGIRL_SKILL_MIGRATION);

    // 用户之后关掉萌百 skill：再次装载不应被迁移逻辑重新加回
    first.settings.assistants = first.settings.assistants.map((a) => ({ ...a, enabledSkills: [] }));
    const second = normalizeState(first);
    for (const a of second.settings.assistants) {
      expect(a.enabledSkills).not.toContain(BUILTIN_MOEGIRL_SKILL_NAME);
    }
    expect(second.settings.mcpServers.map((m: unknown) => (m as { id: string }).id)).toEqual(["http1"]);
  });
});
