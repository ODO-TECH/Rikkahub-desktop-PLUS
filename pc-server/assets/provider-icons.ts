// assets/provider-icons.ts — 供应商图标解析与本地 favicon 缓存
// 纪律：只做路径/文件/校验，不读 state、不发网络请求。缓存目录在 dataDir 下，
// 文件名只能是 sha256 前 16 位 + 允许扩展名，拒绝任何路径穿越。

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { executableDir, providerIconCacheDir, rootDir } from "../foundation/paths";
import type { Provider, ProviderIcon } from "../foundation/types";

export const BUILTIN_ICON_FILE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*\.(svg|png|jpg|jpeg|webp)$/i;
export const CACHED_ICON_ID_RE = /^[a-f0-9]{16}\.(svg|png|jpg|jpeg|ico|webp)$/;
const CACHE_EXTENSIONS = new Set(["svg", "png", "jpg", "jpeg", "ico", "webp"]);

export function isSafeBuiltinIconFile(name: string): boolean {
  return BUILTIN_ICON_FILE_RE.test(name) && name === basename(name);
}

export function isValidCachedIconId(id: string): boolean {
  return CACHED_ICON_ID_RE.test(id) && id === basename(id);
}

export function resolveBundledIconPath(iconFile: string): string | null {
  if (!isSafeBuiltinIconFile(iconFile)) return null;
  const candidates = [
    resolve(executableDir, "icons", iconFile),
    resolve(rootDir, "icons", iconFile),
  ];
  return candidates.find((candidate) => existsSync(candidate)) ?? null;
}

/** 列出本地图标库（内置静态资源）里的合法文件名，供自定义供应商选择器使用。 */
export function listBundledIconFiles(): string[] {
  const names = new Set<string>();
  for (const dir of [join(executableDir, "icons"), join(rootDir, "icons")]) {
    if (!existsSync(dir)) continue;
    for (const entry of readdirSync(dir)) {
      if (isSafeBuiltinIconFile(entry)) names.add(entry);
    }
  }
  return [...names].sort((a, b) => a.localeCompare(b));
}

export function resolveCachedIconPath(id: string): string | null {
  if (!isValidCachedIconId(id)) return null;
  const target = resolve(providerIconCacheDir, id);
  const root = resolve(providerIconCacheDir);
  if (!target.startsWith(root) || !existsSync(target)) return null;
  return target;
}

export function resolveProviderIconFile(icon?: ProviderIcon | null): string | null {
  if (!icon || typeof icon !== "object") return null;
  if (icon.kind === "builtin") return resolveBundledIconPath(icon.name);
  if (icon.kind === "cached") return resolveCachedIconPath(icon.id);
  return null;
}

/** 校验并规范化来自设置/备份的 icon 字段；非法形状一律丢弃（返回 undefined）。 */
export function sanitizeProviderIcon(value: unknown): ProviderIcon | undefined {
  if (!value || typeof value !== "object") return undefined;
  const raw = value as Record<string, unknown>;
  if (raw.kind === "builtin") {
    const name = typeof raw.name === "string" ? raw.name.trim() : "";
    return isSafeBuiltinIconFile(name) ? { kind: "builtin", name } : undefined;
  }
  if (raw.kind === "cached") {
    const id = typeof raw.id === "string" ? raw.id.trim() : "";
    return isValidCachedIconId(id) ? { kind: "cached", id, source: "favicon" } : undefined;
  }
  if (raw.kind === "url") {
    const url = typeof raw.url === "string" ? raw.url.trim() : "";
    if (!url || url.length > 2048) return undefined;
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
      return { kind: "url", url: parsed.href };
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/** 把下载到的图标按内容哈希落盘，返回缓存 id（sha256 前 16 位 + 扩展名）。 */
export function storeCachedIcon(bytes: Uint8Array, ext: string): string {
  const normalizedExt = ext.replace(/^\./, "").toLowerCase();
  if (!CACHE_EXTENSIONS.has(normalizedExt)) throw new Error(`Unsupported icon extension: ${ext}`);
  mkdirSync(providerIconCacheDir, { recursive: true });
  const hash = createHash("sha256").update(bytes).digest("hex").slice(0, 16);
  const id = `${hash}.${normalizedExt}`;
  const target = join(providerIconCacheDir, id);
  if (!existsSync(target)) writeFileSync(target, bytes);
  return id;
}

/** 删除不再被任何 Provider 引用的缓存图标；未传引用时只做存在性检查，不越界。 */
export function deleteCachedIconIfUnreferenced(id: string, providers: readonly Provider[]): void {
  if (!isValidCachedIconId(id)) return;
  if (providers.some((provider) => provider.icon?.kind === "cached" && provider.icon.id === id)) return;
  const target = resolveCachedIconPath(id);
  if (!target) return;
  try {
    unlinkSync(target);
  } catch {
    /* 已被删除或正被占用：下次保存/删除时再清理即可 */
  }
}

/** 收集一组 Provider 引用的 cached 图标 id（用于备份导出）。 */
export function collectReferencedCachedIconIds(providers: readonly Provider[]): string[] {
  const ids = new Set<string>();
  for (const provider of providers) {
    if (provider.icon?.kind === "cached" && isValidCachedIconId(provider.icon.id)) {
      ids.add(provider.icon.id);
    }
  }
  return [...ids];
}
