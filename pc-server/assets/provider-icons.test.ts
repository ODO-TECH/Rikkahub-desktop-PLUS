// 供应商图标本地缓存/解析回归：缓存 id 严格受控、显式 icon 优先、非法引用回退兜底。
import { existsSync } from "node:fs";
import { describe, expect, test } from "bun:test";

import type { Provider } from "../foundation/types";
import { serveAIIcon } from "./icons";
import {
  collectReferencedCachedIconIds,
  deleteCachedIconIfUnreferenced,
  isSafeBuiltinIconFile,
  isValidCachedIconId,
  listBundledIconFiles,
  resolveCachedIconPath,
  resolveProviderIconFile,
  sanitizeProviderIcon,
  storeCachedIcon,
} from "./provider-icons";

describe("provider icon 校验与缓存", () => {
  test("内置文件名与缓存 id 拒绝路径穿越", () => {
    expect(isSafeBuiltinIconFile("openai.svg")).toBe(true);
    expect(isSafeBuiltinIconFile("../openai.svg")).toBe(false);
    expect(isSafeBuiltinIconFile("sub/openai.svg")).toBe(false);
    expect(isValidCachedIconId("0123456789abcdef.png")).toBe(true);
    expect(isValidCachedIconId("../0123456789abcdef.png")).toBe(false);
    expect(isValidCachedIconId("0123456789abcdef.exe")).toBe(false);
    expect(resolveCachedIconPath("../evil.png")).toBeNull();
  });

  test("sanitizeProviderIcon 只接受合法形状", () => {
    expect(sanitizeProviderIcon({ kind: "builtin", name: "openai.svg" })).toEqual({
      kind: "builtin",
      name: "openai.svg",
    });
    expect(sanitizeProviderIcon({ kind: "builtin", name: "../x.svg" })).toBeUndefined();
    expect(sanitizeProviderIcon({ kind: "cached", id: "0123456789abcdef.svg" })).toEqual({
      kind: "cached",
      id: "0123456789abcdef.svg",
      source: "favicon",
    });
    expect(sanitizeProviderIcon({ kind: "cached", id: "bad" })).toBeUndefined();
    expect(sanitizeProviderIcon({ kind: "url", url: "https://cdn.example.com/icon.png" })).toEqual({
      kind: "url",
      url: "https://cdn.example.com/icon.png",
    });
    expect(sanitizeProviderIcon({ kind: "url", url: "javascript:alert(1)" })).toBeUndefined();
    expect(sanitizeProviderIcon({ kind: "url", url: "data:image/png;base64,AAAA" })).toBeUndefined();
    expect(sanitizeProviderIcon({ kind: "url", url: "" })).toBeUndefined();
    expect(sanitizeProviderIcon("openai.svg")).toBeUndefined();
  });

  test("图标库包含扩充后的品牌图标", () => {
    const icons = listBundledIconFiles();
    expect(icons).toContain("openai.svg");
    expect(icons).toContain("aws.svg");
    expect(icons).toContain("vllm-color.svg");
    expect(icons).toContain("yuanbao-color.svg");
  });

  test("storeCachedIcon 落盘后可解析、引用计数决定清理", () => {
    const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
    const id = storeCachedIcon(bytes, ".png");
    expect(isValidCachedIconId(id)).toBe(true);
    const path = resolveCachedIconPath(id);
    expect(path).not.toBeNull();
    expect(existsSync(path!)).toBe(true);

    const providers = [{ id: "p1", name: "P", icon: { kind: "cached", id, source: "favicon" } }] as unknown as Provider[];
    expect(collectReferencedCachedIconIds(providers)).toEqual([id]);
    deleteCachedIconIfUnreferenced(id, providers);
    expect(existsSync(path!)).toBe(true);
    deleteCachedIconIfUnreferenced(id, []);
    expect(existsSync(path!)).toBe(false);
  });

  test("serveAIIcon 优先显式 builtin/cached，非法缓存引用回退角色兜底", async () => {
    const builtin = await serveAIIcon("unknown", "provider", { kind: "builtin", name: "openai.svg" });
    expect(builtin.headers.get("content-type")).toContain("svg");
    expect((await builtin.text()).length).toBeGreaterThan(100);

    const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 9, 9]);
    const id = storeCachedIcon(bytes, "png");
    const cached = await serveAIIcon("unknown", "provider", { kind: "cached", id, source: "favicon" });
    expect(cached.headers.get("content-type")).toContain("png");
    expect(new Uint8Array(await cached.arrayBuffer())).toEqual(bytes);

    expect(resolveProviderIconFile({ kind: "cached", id: "../evil.png", source: "favicon" })).toBeNull();
    const fallback = await serveAIIcon("no-such-vendor-xyz", "provider");
    expect(await fallback.text()).toContain("rk-prv-c");
  });
});
