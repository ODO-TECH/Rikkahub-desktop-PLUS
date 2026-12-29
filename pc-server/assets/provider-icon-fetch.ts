// assets/provider-icon-fetch.ts — 供应商图标的显式自动获取
// 仅在用户点击「从站点获取」时触发：读取 Base URL 同源的首页图标声明，再回退 /favicon.ico。
// 安全边界：拒绝内网/回环/链路本地/元数据地址（每一跳重定向都重新校验），限制响应大小、
// 内容格式与总超时；SVG 只接受无脚本、无外链的静态文件；不调用任何第三方图标代理。

import type { ProviderIcon } from "../foundation/types";
import { fetchWithTimeout } from "../foundation/net";
import { storeCachedIcon } from "./provider-icons";

const MAX_ICON_BYTES = 1024 * 1024;
const MAX_HTML_BYTES = 1024 * 1024;
const MAX_REDIRECTS = 5;
const FETCH_TIMEOUT_MS = 12_000;
const USER_AGENT = "RikkaHub-Desktop";

export class ProviderIconFetchError extends Error {}

const BLOCKED_HOSTNAMES = new Set([
  "localhost",
  "metadata.google.internal",
  "metadata",
  "169.254.169.254",
  "100.100.100.200",
]);

export function isBlockedIconAddress(address: string): boolean {
  const host = address.trim().toLowerCase().replace(/^\[/, "").replace(/\]$/, "");
  if (!host) return true;
  if (host.startsWith("127.") || host.startsWith("10.") || host.startsWith("0.")) return true;
  if (host.startsWith("169.254.")) return true;
  const cgnat = host.match(/^100\.(\d+)\./);
  if (cgnat) {
    const second = Number(cgnat[1]);
    if (second >= 64 && second <= 127) return true; // 100.64.0.0/10 运营商级 NAT
  }
  const private172 = host.match(/^172\.(\d+)\./);
  if (private172) {
    const second = Number(private172[1]);
    if (second >= 16 && second <= 31) return true;
  }
  if (/^192\.168\./.test(host)) return true;
  if (/^198\.1[89]\./.test(host)) return true;
  if (host === "0.0.0.0" || host === "::" || host === "::1") return true;
  if (host.includes(":")) {
    const mapped = host.match(/:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/)?.[1];
    if (mapped) return isBlockedIconAddress(mapped);
    if (/^fe[89ab]/.test(host)) return true; // fe80::/10 链路本地
    if (/^f[cd]/.test(host)) return true; // fc00::/7 唯一本地
  }
  return false;
}

export async function assertPublicIconUrl(url: URL): Promise<void> {
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new ProviderIconFetchError("只支持 http/https 站点");
  }
  if (url.username || url.password) {
    throw new ProviderIconFetchError("站点地址不能包含凭据");
  }
  const hostname = url.hostname.toLowerCase().replace(/^\[/, "").replace(/\]$/, "");
  if (
    BLOCKED_HOSTNAMES.has(hostname) ||
    hostname.endsWith(".localhost") ||
    isBlockedIconAddress(hostname)
  ) {
    throw new ProviderIconFetchError("不支持从本机或内网地址自动获取图标");
  }
  if (/^\d+(\.\d+){3}$/.test(hostname) || hostname.includes(":")) return;
  let records: Array<Bun.DNSLookup>;
  try {
    records = await Bun.dns.lookup(hostname);
  } catch {
    throw new ProviderIconFetchError(`无法解析域名：${hostname}`);
  }
  const hit = records.find((record) => isBlockedIconAddress(record.address));
  if (hit) {
    throw new ProviderIconFetchError(`域名 ${hostname} 解析到内网地址，已拒绝自动获取`);
  }
}

/** 从 HTML 中解析 <link rel="icon"> / apple-touch-icon 候选（仅同源），并附带 /favicon.ico 兜底。 */
export function parseIconCandidates(html: string, pageUrl: URL): string[] {
  const origin = pageUrl.origin;
  const scored: Array<{ url: string; score: number; order: number }> = [];
  const seen = new Set<string>();
  let order = 0;

  const linkRe = /<link\b[^>]*>/gi;
  for (const match of html.matchAll(linkRe)) {
    const tag = match[0];
    const attrs: Record<string, string> = {};
    const attrRe = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g;
    for (const attr of tag.matchAll(attrRe)) {
      attrs[attr[1].toLowerCase()] = (attr[2] ?? attr[3] ?? attr[4] ?? "").trim();
    }
    const rel = (attrs.rel ?? "").toLowerCase().split(/\s+/).filter(Boolean);
    if (!rel.includes("icon") && !rel.includes("apple-touch-icon") && !rel.includes("apple-touch-icon-precomposed")) {
      continue;
    }
    const href = attrs.href ?? "";
    if (!href) continue;
    let target: URL;
    try {
      target = new URL(href, pageUrl);
    } catch {
      continue;
    }
    if ((target.protocol !== "http:" && target.protocol !== "https:") || target.origin !== origin) continue;
    const key = target.href;
    if (seen.has(key)) continue;
    seen.add(key);

    const isSvg = /svg/i.test(attrs.type ?? "") || /\.svg(?:$|[?#])/i.test(target.pathname);
    const isApple = rel.includes("apple-touch-icon") || rel.includes("apple-touch-icon-precomposed");
    const size = Number.parseInt(attrs.sizes?.match(/(\d+)x/)?.[1] ?? "", 10);
    let score = isSvg ? 0 : isApple ? 1 : 2;
    if (!isSvg && Number.isFinite(size)) score += Math.abs(size - 64) / 1000;
    scored.push({ url: key, score, order: order++ });
  }

  const fallback = `${origin}/favicon.ico`;
  if (!seen.has(fallback)) scored.push({ url: fallback, score: 10, order: order++ });
  return scored.sort((a, b) => a.score - b.score || a.order - b.order).map((item) => item.url);
}

function looksLikeSvg(text: string): boolean {
  const stripped = text.replace(/^\uFEFF/, "").trimStart();
  const withoutProlog = stripped
    .replace(/^<\?xml[\s\S]*?\?>/i, "")
    .replace(/^(?:<!--[\s\S]*?-->\s*)+/, "")
    .trimStart();
  return /^<svg[\s>]/i.test(withoutProlog);
}

export function isSafeStaticSvg(text: string): boolean {
  const lower = text.toLowerCase();
  if (
    /<script\b/i.test(lower) ||
    /<foreignobject\b/i.test(lower) ||
    /<iframe\b/i.test(lower) ||
    /<embed\b/i.test(lower) ||
    /<object\b/i.test(lower) ||
    /<!entity\b/i.test(lower) ||
    /javascript\s*:/i.test(lower) ||
    /\bon[a-z]{2,}\s*=/i.test(text)
  ) {
    return false;
  }
  const refRe = /(?:xlink:href|href)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;
  for (const match of text.matchAll(refRe)) {
    const value = (match[1] ?? match[2] ?? "").trim();
    if (value && !value.startsWith("#")) return false;
  }
  const urlRe = /url\s*\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*))\s*\)/gi;
  for (const match of text.matchAll(urlRe)) {
    const value = (match[1] ?? match[2] ?? match[3] ?? "").trim();
    if (value && !value.startsWith("#")) return false;
  }
  return true;
}

export interface DetectedIconFormat {
  ext: "svg" | "png" | "jpg" | "ico" | "webp";
}

export function detectIconFormat(
  bytes: Uint8Array,
  contentType: string,
  urlHint = "",
): DetectedIconFormat | null {
  if (bytes.length === 0) return null;
  const startsWith = (sig: number[], offset = 0) =>
    bytes.length >= offset + sig.length && sig.every((value, index) => bytes[offset + index] === value);

  if (startsWith([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return { ext: "png" };
  if (startsWith([0xff, 0xd8, 0xff])) return { ext: "jpg" };
  if (startsWith([0x00, 0x00, 0x01, 0x00])) return { ext: "ico" };
  if (
    startsWith([0x52, 0x49, 0x46, 0x46]) &&
    bytes.length >= 12 &&
    bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
  ) {
    return { ext: "webp" };
  }

  const type = contentType.toLowerCase();
  const looksSvg =
    type.includes("image/svg+xml") ||
    /\.svg(?:$|[?#])/i.test(urlHint) ||
    looksLikeSvg(new TextDecoder().decode(bytes.subarray(0, Math.min(bytes.length, 4096))));
  if (looksSvg) {
    const text = new TextDecoder().decode(bytes);
    if (looksLikeSvg(text) && isSafeStaticSvg(text)) return { ext: "svg" };
  }
  return null;
}

async function readCappedBytes(response: Response, maxBytes: number): Promise<Uint8Array | null> {
  const declared = Number(response.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > maxBytes) return null;
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let kept = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value?.length) continue;
    if (kept + value.length > maxBytes) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
    kept += value.length;
  }
  const out = new Uint8Array(kept);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

interface GuardedFetchResult {
  url: URL;
  contentType: string;
  bytes: Uint8Array;
}

async function fetchGuarded(
  url: URL,
  accept: string,
  timeoutMs: number,
  maxBytes: number,
): Promise<GuardedFetchResult | null> {
  const deadline = Date.now() + timeoutMs;
  let target = url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    await assertPublicIconUrl(target);
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new ProviderIconFetchError("获取图标超时");
    const response = await fetchWithTimeout(target.href, {
      method: "GET",
      redirect: "manual",
      headers: { "User-Agent": USER_AGENT, Accept: accept },
      timeoutMs: remaining,
    });
    const location = response.headers.get("location");
    if (location && response.status >= 300 && response.status < 400) {
      if (hop >= MAX_REDIRECTS) throw new ProviderIconFetchError("重定向次数过多");
      let next: URL;
      try {
        next = new URL(location, target);
      } catch {
        throw new ProviderIconFetchError("重定向地址无效");
      }
      target = next;
      continue;
    }
    if (!response.ok) return null;
    const bytes = await readCappedBytes(response, maxBytes);
    if (bytes === null) throw new ProviderIconFetchError("图标响应超过大小限制");
    return {
      url: target,
      contentType: response.headers.get("content-type") ?? "",
      bytes,
    };
  }
  return null;
}

/** 显式从 Base URL 同源站点获取 favicon；成功后按内容哈希存入本地缓存。 */
export async function fetchProviderFavicon(baseUrl: string): Promise<ProviderIcon> {
  let parsed: URL;
  try {
    parsed = new URL(baseUrl.trim());
  } catch {
    throw new ProviderIconFetchError("Base URL 无效");
  }
  await assertPublicIconUrl(parsed);
  const pageUrl = new URL("/", parsed.origin);

  const candidates: string[] = [];
  try {
    const page = await fetchGuarded(pageUrl, "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8", FETCH_TIMEOUT_MS, MAX_HTML_BYTES);
    if (page) {
      const html = new TextDecoder().decode(page.bytes);
      candidates.push(...parseIconCandidates(html, page.url));
    }
  } catch (error) {
    if (error instanceof ProviderIconFetchError && /不支持|拒绝|无效|内网/.test(error.message)) throw error;
    // 首页获取失败不致命：继续尝试 /favicon.ico
  }
  const fallback = `${pageUrl.origin}/favicon.ico`;
  if (!candidates.includes(fallback)) candidates.push(fallback);

  let lastError: string = "未找到可用的站点图标";
  for (const candidate of candidates) {
    try {
      const target = new URL(candidate);
      const fetched = await fetchGuarded(target, "image/svg+xml,image/png,image/*;q=0.8,*/*;q=0.5", FETCH_TIMEOUT_MS, MAX_ICON_BYTES);
      if (!fetched) continue;
      const format = detectIconFormat(fetched.bytes, fetched.contentType, fetched.url.href);
      if (!format) continue;
      const id = storeCachedIcon(fetched.bytes, format.ext);
      return { kind: "cached", id, source: "favicon" };
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
  }
  throw new ProviderIconFetchError(lastError);
}
