import type { ProviderIcon } from "~/types";

/** 自定义图标 URL 仅接受 http/https（拒绝 javascript:、data: 等协议）。 */
export function isHttpIconUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

/** 组装 /api/ai-icon 的查询串：无显式 icon 时保持旧版按 name 匹配的回退路径。 */
export function providerIconSrc(
  name: string,
  role: string,
  icon?: ProviderIcon | null,
  version = 6,
): string {
  const params = new URLSearchParams();
  params.set("name", name);
  params.set("role", role);
  if (icon?.kind === "builtin") {
    params.set("iconKind", "builtin");
    params.set("iconName", icon.name);
  } else if (icon?.kind === "cached") {
    params.set("iconKind", "cached");
    params.set("iconId", icon.id);
  }
  params.set("v", String(version));
  return `/api/ai-icon?${params.toString()}`;
}
