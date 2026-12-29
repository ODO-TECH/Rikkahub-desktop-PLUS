// 供应商图标 URL 组装回归：无显式图标保持旧路径，builtin/cached 携带对应参数。
import { describe, expect, test } from "bun:test";

import { isHttpIconUrl, providerIconSrc } from "~/components/ui/ai-icon-url";

describe("providerIconSrc", () => {
  test("缺省只带 name/role/version", () => {
    const src = providerIconSrc("Qwen", "provider");
    expect(src).toContain("name=Qwen");
    expect(src).toContain("role=provider");
    expect(src).not.toContain("iconKind");
    expect(src).not.toContain("iconName");
  });

  test("builtin 与 cached 分别携带参数", () => {
    const builtin = providerIconSrc("X", "provider", { kind: "builtin", name: "openai.svg" });
    expect(builtin).toContain("iconKind=builtin");
    expect(builtin).toContain("iconName=openai.svg");
    const cached = providerIconSrc("X", "provider", { kind: "cached", id: "0123456789abcdef.png", source: "favicon" });
    expect(cached).toContain("iconKind=cached");
    expect(cached).toContain("iconId=0123456789abcdef.png");
  });

  test("自定义图标 URL 只接受 http/https", () => {
    expect(isHttpIconUrl("https://cdn.example.com/icon.png")).toBe(true);
    expect(isHttpIconUrl("http://cdn.example.com/icon.png")).toBe(true);
    expect(isHttpIconUrl("javascript:alert(1)")).toBe(false);
    expect(isHttpIconUrl("data:image/png;base64,AAAA")).toBe(false);
    expect(isHttpIconUrl("not a url")).toBe(false);
  });
});
