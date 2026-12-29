// favicon 显式获取的纯函数与安全边界回归（不发真实网络请求）。
import { describe, expect, test } from "bun:test";

import {
  assertPublicIconUrl,
  detectIconFormat,
  fetchProviderFavicon,
  isSafeStaticSvg,
  parseIconCandidates,
} from "./provider-icon-fetch";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]);
const SVG = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><path d="M0 0h10v10H0z" fill="#000"/></svg>');

describe("parseIconCandidates", () => {
  test("解析同源 link 图标并优先 SVG，附带 /favicon.ico 兜底", () => {
    const html = `
      <link rel="icon" href="/fav.png" sizes="32x32">
      <link rel="icon" type="image/svg+xml" href="/logo.svg">
      <link rel="apple-touch-icon" href="/touch.png" sizes="64x64">
      <link rel="icon" href="https://evil.example/x.svg">
    `;
    const urls = parseIconCandidates(html, new URL("https://api.example.com/v1"));
    expect(urls[0]).toBe("https://api.example.com/logo.svg");
    expect(urls).toContain("https://api.example.com/fav.png");
    expect(urls).toContain("https://api.example.com/touch.png");
    expect(urls).toContain("https://api.example.com/favicon.ico");
    expect(urls.some((u) => u.includes("evil.example"))).toBe(false);
  });

  test("无声明时只返回 /favicon.ico", () => {
    expect(parseIconCandidates("<html></html>", new URL("https://example.com/v1"))).toEqual([
      "https://example.com/favicon.ico",
    ]);
  });
});

describe("detectIconFormat / SVG 安全", () => {
  test("识别 PNG/SVG 并拒绝带脚本或外链的 SVG", () => {
    expect(detectIconFormat(PNG, "image/png")).toEqual({ ext: "png" });
    expect(detectIconFormat(SVG, "image/svg+xml", "https://x/logo.svg")).toEqual({ ext: "svg" });
    expect(isSafeStaticSvg('<svg><script>alert(1)</script></svg>')).toBe(false);
    expect(isSafeStaticSvg('<svg><image href="https://example.com/a.png"/></svg>')).toBe(false);
    expect(isSafeStaticSvg('<svg onload="alert(1)"></svg>')).toBe(false);
    expect(isSafeStaticSvg('<svg><path fill="url(#g)"/></svg>')).toBe(true);
    expect(detectIconFormat(new TextEncoder().encode("<svg><script>1</script></svg>"), "image/svg+xml")).toBeNull();
  });

  test("HTML 错误页不会被当作图标", () => {
    const html = new TextEncoder().encode("<html><body>not found</body></html>");
    expect(detectIconFormat(html, "text/html")).toBeNull();
  });
});

describe("SSRF 目的地守卫", () => {
  test("拒绝本机/内网/链路本地/元数据地址", async () => {
    for (const target of [
      "http://127.0.0.1:8080",
      "http://localhost:11451",
      "http://10.0.0.1",
      "http://192.168.1.1",
      "http://172.16.0.1",
      "http://169.254.169.254",
      "http://[::1]",
      "http://metadata.google.internal",
    ]) {
      await expect(assertPublicIconUrl(new URL(target))).rejects.toThrow();
    }
    await expect(assertPublicIconUrl(new URL("https://8.8.8.8/v1"))).resolves.toBeUndefined();
    await expect(fetchProviderFavicon("http://127.0.0.1:8080/v1")).rejects.toThrow();
    await expect(fetchProviderFavicon("not a url")).rejects.toThrow();
  });
});
