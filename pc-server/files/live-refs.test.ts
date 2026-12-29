// files/live-refs.test.ts — 附件存活引用提名(纯函数部分)回归。
// 真实磁盘回收走单源裁决(需活库/状态),这里锁住「哪些文件会被提名为候选」的口径。
import { describe, expect, test } from "bun:test";

import type { GeneratedImage, GeneratedMediaRecord } from "../foundation/types";
import { collectMessagePartFileIds, generatedImageFileIds, generatedMediaFileIds } from "./live-refs";

describe("collectMessagePartFileIds", () => {
  test("从消息 parts/节点结构里提取 /api/files/<id>/content 引用", () => {
    const ids = collectMessagePartFileIds([
      { type: "image", url: "/api/files/12/content" },
      { type: "text", text: "见 /api/files/13/content 和 /api/files/12/content" },
      { type: "document", url: "/api/files/14/content" },
    ]);
    expect([...ids].sort((a, b) => a - b)).toEqual([12, 13, 14]);
  });

  test("无引用返回空集合;data URL 不算文件引用", () => {
    expect(collectMessagePartFileIds([{ type: "image", url: "data:image/png;base64,AAAA" }]).size).toBe(0);
    expect(collectMessagePartFileIds(undefined).size).toBe(0);
    expect(collectMessagePartFileIds(null).size).toBe(0);
  });
});

describe("generatedImageFileIds / generatedMediaFileIds", () => {
  test("生图条目:产物 + 参考底图都提名", () => {
    const image = {
      id: "1",
      prompt: "p",
      fileId: 42,
      url: "/api/files/42/content",
      fileName: "a.png",
      mime: "image/png",
      model: "m",
      modelId: "mid",
      type: "image_edit",
      sourceFileIds: [7, 8],
      createdAt: 1,
    } satisfies GeneratedImage;
    expect(generatedImageFileIds(image).sort((a, b) => a - b)).toEqual([7, 8, 42]);
  });

  test("媒体台账条目:首个产出 + outputs 全量都提名", () => {
    const media = {
      id: "m1",
      kind: "image",
      status: "succeeded",
      providerId: "p",
      providerType: "openai",
      modelId: "mid",
      prompt: "p",
      params: {},
      fileId: 100,
      url: "/api/files/100/content",
      outputs: [
        { fileId: 100, url: "/api/files/100/content", mime: "image/png" },
        { fileId: 101, url: "/api/files/101/content", mime: "image/png" },
      ],
      providerTaskId: null,
      conversationId: null,
      nodeId: null,
      toolCallId: null,
      error: null,
      createdAt: 1,
      updatedAt: 1,
    } satisfies GeneratedMediaRecord;
    expect(generatedMediaFileIds(media).sort((a, b) => a - b)).toEqual([100, 101]);
  });
});
