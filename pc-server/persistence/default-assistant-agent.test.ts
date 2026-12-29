// persistence/default-assistant-agent.test.ts — 默认配置精简回归(0.2.4):
// ① 默认助手统一为单个名为「Agent」的助手(携带通用系统提示词);
// ② 已废弃的 RikkaHub 搜索引擎从默认清单与存量 state/备份里清理,选中下标不漂移;
// ③ 默认助手合一迁移四象限与 APP 导入空壳清理。
import { describe, expect, test } from "bun:test";

import { defaultSettings, defaultState } from "../app-config/defaults";
import { DEFAULT_ASSISTANT_ID } from "../conversations";
import { DEFAULT_ASSISTANT_NAME, SECOND_DEFAULT_ASSISTANT_ID } from "../assistants";
import { reconcileSingleDefaultAssistant } from "../assistants/default-migration";
import { normalizeState, SINGLE_DEFAULT_ASSISTANT_MIGRATION } from "./state-load";

describe("默认配置精简", () => {
  test("默认助手只有一个,名为 Agent 且携带通用系统提示词", () => {
    const settings = defaultSettings();
    expect(settings.assistants).toHaveLength(1);
    expect(settings.assistants[0]!.id).toBe(DEFAULT_ASSISTANT_ID);
    expect(settings.assistants[0]!.name).toBe(DEFAULT_ASSISTANT_NAME);
    expect(settings.assistants[0]!.name).toBe("Agent");
    expect(settings.assistants[0]!.systemPrompt.length).toBeGreaterThan(0);
    expect(settings.assistantId).toBe(DEFAULT_ASSISTANT_ID);
  });

  test("默认搜索清单不再包含已废弃的 rikkahub", () => {
    const settings = defaultSettings();
    expect(settings.searchServices.some((service) => String((service as { type?: string })?.type) === "rikkahub")).toBe(false);
    expect(settings.searchServices[0]).toMatchObject({ type: "bing_local" });
  });

  test("存量 state 里的 rikkahub 被清理,且选中下标按原选中 id 重算不漂移", () => {
    const normalized = normalizeState({
      settings: {
        assistants: [],
        searchServices: [
          { type: "rikkahub", id: "r1", name: "RikkaHub" },
          { type: "bing_local", id: "b1", name: "Bing" },
          { type: "tavily", id: "t1", name: "Tavily", apiKey: "k" },
        ],
        searchServiceSelected: 2,
      } as never,
    });
    const services = normalized.settings.searchServices;
    expect(services.some((service) => String((service as { type?: string })?.type) === "rikkahub")).toBe(false);
    // 原选中项是第 3 项 tavily;删掉第 1 项 rikkahub 后 tavily 落在下标 1
    expect(String((services[normalized.settings.searchServiceSelected] as { id?: string })?.id)).toBe("t1");
  });

  test("只选了 rikkahub 的存量 state:清理后回落到默认清单首项", () => {
    const normalized = normalizeState({
      settings: {
        assistants: [],
        searchServices: [{ type: "rikkahub", id: "r1", name: "RikkaHub" }],
        searchServiceSelected: 0,
      } as never,
    });
    expect(normalized.settings.searchServices.length).toBeGreaterThan(0);
    expect(
      normalized.settings.searchServices.some((service) => String((service as { type?: string })?.type) === "rikkahub"),
    ).toBe(false);
    expect(normalized.settings.searchServiceSelected).toBe(0);
  });

  test("空名默认助手回填为 Agent;用户自定义名称不动", () => {
    const normalized = normalizeState({
      settings: {
        assistants: [
          { id: DEFAULT_ASSISTANT_ID, name: "", systemPrompt: "" },
          { id: SECOND_DEFAULT_ASSISTANT_ID, name: "", systemPrompt: "示例" },
          { id: "custom-1", name: "我的助手", systemPrompt: "" },
        ],
      } as never,
    });
    const byId = new Map(normalized.settings.assistants.map((assistant) => [assistant.id, assistant]));
    expect(byId.get(DEFAULT_ASSISTANT_ID)?.name).toBe("Agent");
    expect(byId.get(SECOND_DEFAULT_ASSISTANT_ID)?.name).toBe("Agent");
    expect(byId.get("custom-1")?.name).toBe("我的助手");
  });
});

describe("默认助手合一迁移", () => {
  function stateWith(assistants: Array<Record<string, unknown>>) {
    const base = defaultState();
    return {
      ...base,
      settings: { ...base.settings, assistants: assistants as unknown as typeof base.settings.assistants },
    };
  }

  test("两个默认助手均闲置:删 2 号,1 号补齐系统提示词并写迁移标记", () => {
    const state = stateWith([
      { id: DEFAULT_ASSISTANT_ID, name: "Agent", systemPrompt: "", chatModelId: null, avatar: { type: "dummy" }, localTools: [], memoryWriteScope: "tool_default_global", memoryOrganizeEveryNTurns: 5, messageTemplate: "{{ message }}", reasoningLevel: "AUTO", streamOutput: true, backgroundOpacity: 1, tags: [], presetMessages: [], quickMessageIds: [], regexes: [], customHeaders: [], customBodies: [], mcpServers: [], modeInjectionIds: [], lorebookIds: [], enabledSkills: [], mcpToolOverrides: {} },
      { id: SECOND_DEFAULT_ASSISTANT_ID, name: "示例助手", systemPrompt: "", chatModelId: null, avatar: { type: "dummy" }, localTools: [], memoryWriteScope: "tool_default_global", memoryOrganizeEveryNTurns: 5, messageTemplate: "{{ message }}", reasoningLevel: "AUTO", streamOutput: true, backgroundOpacity: 1, tags: [], presetMessages: [], quickMessageIds: [], regexes: [], customHeaders: [], customBodies: [], mcpServers: [], modeInjectionIds: [], lorebookIds: [], enabledSkills: [], mcpToolOverrides: {} },
    ]);
    const changed = reconcileSingleDefaultAssistant(state, {
      conversationCountsByAssistant: new Map(),
      memoryAssistantIds: new Set(),
    });
    expect(changed).toBe(true);
    expect(state.settings.assistants.map((assistant) => assistant.id)).toEqual([DEFAULT_ASSISTANT_ID]);
    expect(state.settings.assistants[0]!.systemPrompt.length).toBeGreaterThan(0);
    expect(state.appliedMigrations).toContain(SINGLE_DEFAULT_ASSISTANT_MIGRATION);
    // 幂等:第二次运行不再改动
    expect(
      reconcileSingleDefaultAssistant(state, {
        conversationCountsByAssistant: new Map(),
        memoryAssistantIds: new Set(),
      }),
    ).toBe(false);
  });

  test("两个默认助手都在用:均保留,不删不改", () => {
    const state = stateWith([
      { id: DEFAULT_ASSISTANT_ID, name: "Agent", systemPrompt: "我是定制的人设" },
      { id: SECOND_DEFAULT_ASSISTANT_ID, name: "示例助手", systemPrompt: "另一个定制人设" },
    ]);
    const changed = reconcileSingleDefaultAssistant(state, {
      conversationCountsByAssistant: new Map([[DEFAULT_ASSISTANT_ID, 2], [SECOND_DEFAULT_ASSISTANT_ID, 1]]),
      memoryAssistantIds: new Set(),
    });
    expect(changed).toBe(false);
    expect(state.settings.assistants).toHaveLength(2);
  });

  test("APP 导入空壳清理(androidImportGuardOnly):闲置 2 号被剔除,在用则保留", () => {
    const idle = stateWith([
      { id: DEFAULT_ASSISTANT_ID, name: "Agent", systemPrompt: "" },
      { id: SECOND_DEFAULT_ASSISTANT_ID, name: "Agent", systemPrompt: "" },
    ]);
    expect(
      reconcileSingleDefaultAssistant(
        idle,
        { conversationCountsByAssistant: new Map(), memoryAssistantIds: new Set() },
        { androidImportGuardOnly: true },
      ),
    ).toBe(true);
    expect(idle.settings.assistants.map((assistant) => assistant.id)).toEqual([DEFAULT_ASSISTANT_ID]);

    const inUse = stateWith([
      { id: DEFAULT_ASSISTANT_ID, name: "Agent", systemPrompt: "" },
      { id: SECOND_DEFAULT_ASSISTANT_ID, name: "Agent", systemPrompt: "" },
    ]);
    expect(
      reconcileSingleDefaultAssistant(
        inUse,
        { conversationCountsByAssistant: new Map([[SECOND_DEFAULT_ASSISTANT_ID, 3]]), memoryAssistantIds: new Set() },
        { androidImportGuardOnly: true },
      ),
    ).toBe(false);
    expect(inUse.settings.assistants).toHaveLength(2);
  });
});
