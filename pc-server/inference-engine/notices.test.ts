// inference-engine/notices.test.ts — APP notice 片段(运行时通知)发给模型的口径回归。
import { describe, expect, test } from "bun:test";

import type { Message } from "../foundation/types";
import { contentPartsForApi } from "./message-builder";
import { expandNotices } from "./notices";
import { isEmptyAssistantPlaceholder } from "./parts";

const msg = (id: string, role: Message["role"], parts: Message["parts"]): Message => ({
  id,
  role,
  parts,
  annotations: [],
  createdAt: "2026-12-01T00:00:00.000Z",
  finishedAt: null,
  modelId: null,
  usage: null,
  translation: null,
});

describe("expandNotices", () => {
  test("没有 notice 的消息原样返回同一数组", () => {
    const messages = [msg("m1", "USER", [{ type: "text", text: "hi" }])];
    expect(expandNotices(messages)).toBe(messages);
  });

  test("助手消息中的 notice 在原位置拆成只带 text 的用户消息,其余片段按序保留", () => {
    const messages = [
      msg("a1", "ASSISTANT", [
        { type: "reasoning", reasoning: "想一想" },
        { type: "notice", title: "后台命令已退出", text: "bash exited with code 0" },
        { type: "text", text: "跑完了" },
      ]),
    ];
    const out = expandNotices(messages);
    expect(out.map((m) => m.role)).toEqual(["ASSISTANT", "USER", "ASSISTANT"]);
    expect(out[0]!.parts.map((p) => p.type)).toEqual(["reasoning"]);
    expect(out[1]!.id).toBe("a1:notice:1");
    expect(out[1]!.parts).toEqual([{ type: "text", text: "bash exited with code 0" }]);
    expect(out[2]!.parts).toEqual([{ type: "text", text: "跑完了" }]);
    // 同一历史两次拆分结果稳定(前缀缓存友好)
    expect(expandNotices(messages).map((m) => m.id)).toEqual(out.map((m) => m.id));
  });

  test("只有 notice 的用户消息:拆出来的仍是用户 text 消息", () => {
    const out = expandNotices([msg("u1", "USER", [{ type: "notice", title: "空闲通知", text: "任务完成" }])]);
    expect(out).toHaveLength(1);
    expect(out[0]!.role).toBe("USER");
    expect(out[0]!.parts).toEqual([{ type: "text", text: "任务完成" }]);
  });
});

describe("notice 与请求/占位判定", () => {
  test("contentPartsForApi 把 notice 的 text 发给模型(title 不进请求)", () => {
    const content = contentPartsForApi([
      { type: "notice", title: "只给界面看的标题", text: "发给模型的原文" },
    ]);
    expect(content).toEqual([{ type: "text", text: "发给模型的原文" }]);
  });

  test("带 notice 的助手消息不算空占位", () => {
    const assistant = msg("a1", "ASSISTANT", [{ type: "notice", title: "t", text: "x" }]);
    expect(isEmptyAssistantPlaceholder(assistant)).toBe(false);
    const empty = msg("a2", "ASSISTANT", []);
    expect(isEmptyAssistantPlaceholder(empty)).toBe(true);
  });
});
