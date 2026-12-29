// backup/android-340-compat.test.ts — Android 3.4.0 备份互导兼容回归:
// ① 判别符清单同步(kimi 搜索 / notice part);② chatgpt/grok 账号订阅模型 UUID 保真映射到
// 桌面 OAuth 预置(不搬运移动端凭据);③ Android 3.4.0 默认内置未配置空壳供应商跳过。
import { describe, expect, test } from "bun:test";

import { ANDROID_MESSAGE_PART_TYPES, ANDROID_SEARCH_SERVICE_TYPES } from "../foundation/types/android-contract";
import { mergeAppProvidersIntoPc } from "./import";

const CODEX_PRESET_ID = "98d0557b-0700-41e5-b1d6-ee875a53ae5a";
const GROK_PRESET_ID = "5ec4bda4-5511-4e86-9c3f-b08d37d23dc1";
const XIAOLIHAI_ID = "66b91691-6ea3-43d5-9cbf-256adf719206";

describe("Android 3.4.0 契约判别符", () => {
  test("搜索服务认识 kimi;消息 part 认识 notice", () => {
    expect(ANDROID_SEARCH_SERVICE_TYPES.has("kimi")).toBe(true);
    expect(ANDROID_MESSAGE_PART_TYPES.has("notice")).toBe(true);
  });
});

describe("APP → PC 供应商合并(Android 3.4.0)", () => {
  test("chatgpt/grok 账号订阅:模型 UUID 保真合并进桌面 OAuth 预置,不携带移动端凭据", () => {
    const pc: any[] = [
      { id: CODEX_PRESET_ID, type: "openai", name: "ChatGPT", apiKey: "", authMode: "oauth", enabled: false, models: [] },
      { id: GROK_PRESET_ID, type: "openai", name: "Grok", apiKey: "", authMode: "oauth", enabled: false, models: [] },
    ];
    const merged: any[] = mergeAppProvidersIntoPc<any>(pc, [
      // Android 3.4.0 新增默认内置未配置空壳:必须跳过
      { id: XIAOLIHAI_ID, type: "openai", name: "小力孩文游AI", baseUrl: "https://wen.ygxnhzy.cn/v1", apiKey: "", models: [] },
      {
        id: "android-chatgpt-acc",
        type: "chatgpt",
        name: "ChatGPT",
        enabled: true,
        credential: { accessToken: "mobile-at", refreshToken: "mobile-rt" },
        models: [{ id: "app-codex-model-uuid", modelId: "gpt-5.4", displayName: "GPT-5.4", contextLength: 272000 }],
      },
      {
        id: "android-grok-acc",
        type: "grok",
        name: "Grok",
        enabled: true,
        credential: { accessToken: "grok-at", refreshToken: "grok-rt" },
        models: [{ id: "app-grok-model-uuid", modelId: "grok-4", displayName: "Grok 4", contextLength: 1000000 }],
      },
    ]);

    expect(merged.some((provider) => provider.id === XIAOLIHAI_ID)).toBe(false);
    expect(merged.some((provider) => provider.id === "android-chatgpt-acc")).toBe(false);
    expect(merged.some((provider) => provider.id === "android-grok-acc")).toBe(false);

    const codex = merged.find((provider) => provider.id === CODEX_PRESET_ID) as Record<string, any>;
    expect(codex.models).toHaveLength(1);
    expect(codex.models[0].id).toBe("app-codex-model-uuid");
    expect(codex.models[0].contextLength).toBe(272000);
    // 移动端凭据不得进入桌面预置
    expect(codex.oauth).toBeUndefined();
    expect(codex.credential).toBeUndefined();
    expect(codex.apiKey).toBe("");

    const grok = merged.find((provider) => provider.id === GROK_PRESET_ID) as Record<string, any>;
    expect(grok.models).toHaveLength(1);
    expect(grok.models[0].id).toBe("app-grok-model-uuid");
    expect(grok.oauth).toBeUndefined();
  });

  test("桌面预置已登录:不覆盖 oauth 凭据,且追加缺失的移动端模型 UUID", () => {
    const pc: any[] = [
      {
        id: CODEX_PRESET_ID,
        type: "openai",
        name: "ChatGPT",
        apiKey: "",
        authMode: "oauth",
        enabled: true,
        oauth: { flow: "openai-codex", credential: { access: "pc-at", refresh: "pc-rt", expires: 999 }, signedInAt: 1 },
        models: [{ id: "existing-model-uuid", modelId: "gpt-5.3-codex", displayName: "GPT-5.3 Codex" }],
      },
    ];
    const merged: any[] = mergeAppProvidersIntoPc<any>(pc, [
      {
        id: "android-chatgpt-acc-2",
        type: "chatgpt",
        name: "ChatGPT",
        enabled: true,
        models: [{ id: "app-codex-model-uuid-2", modelId: "gpt-5.4", displayName: "GPT-5.4", contextLength: 272000 }],
      },
    ]);
    const codex = merged[0] as Record<string, any>;
    expect(codex.enabled).toBe(true);
    expect(codex.oauth?.credential?.access).toBe("pc-at");
    expect(codex.models.map((model: any) => model.id)).toEqual(["existing-model-uuid", "app-codex-model-uuid-2"]);
  });

  test("同 modelId 的占位模型在未登录预置上被升级为 APP 的 UUID;已 id 存在不重复", () => {
    const pc: any[] = [
      {
        id: CODEX_PRESET_ID,
        type: "openai",
        name: "ChatGPT",
        apiKey: "",
        authMode: "oauth",
        enabled: false,
        models: [{ id: "catalog-gpt54", modelId: "gpt-5.4", displayName: "GPT-5.4" }],
      },
    ];
    const merged: any[] = mergeAppProvidersIntoPc<any>(pc, [
      {
        id: "android-chatgpt-acc-3",
        type: "chatgpt",
        name: "ChatGPT",
        models: [
          { id: "app-uuid-54", modelId: "gpt-5.4", displayName: "GPT-5.4", contextLength: 272000 },
          { id: "bad", modelId: "", displayName: "脏数据" },
        ],
      },
    ]);
    const codex = merged[0] as Record<string, any>;
    expect(codex.models).toHaveLength(1);
    expect(codex.models[0].id).toBe("app-uuid-54");
    expect(codex.models[0].contextLength).toBe(272000);
  });
});
