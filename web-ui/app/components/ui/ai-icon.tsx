import * as React from "react";

import {
  type AIIconRole,
  iconForName,
  isMonochromeBrandIcon,
  isSquareFullBleedBrandIcon,
} from "@server/assets/icon-rules";

import { cn } from "~/lib/utils";
import { appendWebAuthQuery } from "~/services/api";
import type { ProviderIcon } from "~/types";
import { isHttpIconUrl, providerIconSrc } from "./ai-icon-url";

export interface AIIconProps {
  name: string;
  role?: AIIconRole;
  size?: number;
  loading?: boolean;
  className?: string;
  imageClassName?: string;
  /** 显式图标覆盖（内置图标库文件或本地 favicon 缓存）。缺省走名称匹配。 */
  icon?: ProviderIcon | null;
}

function toFallbackText(name: string): string {
  const trimmed = name.trim();
  if (trimmed.length === 0) {
    return "A";
  }

  return trimmed.slice(0, 1).toUpperCase();
}

export function AIIcon({
  name,
  role = "model",
  size = 24,
  loading = false,
  className,
  imageClassName,
  icon,
}: AIIconProps) {
  const normalizedName = name.trim() || "auto";
  const fallbackText = toFallbackText(normalizedName);
  const explicitBuiltin = icon?.kind === "builtin" ? icon.name : null;
  const explicitCached = icon?.kind === "cached" ? icon.id : null;
  const explicitUrl = icon?.kind === "url" && isHttpIconUrl(icon.url) ? icon.url : null;
  const matchedIcon = React.useMemo(
    () => explicitBuiltin ?? iconForName(normalizedName),
    [explicitBuiltin, normalizedName],
  );
  const hasPresetBrandIcon =
    matchedIcon !== null || explicitCached !== null || explicitUrl !== null;
  const isMonochrome = isMonochromeBrandIcon(matchedIcon);
  const isSquareFullBleed =
    isSquareFullBleedBrandIcon(matchedIcon) || explicitCached !== null || explicitUrl !== null;
  const src = React.useMemo(
    () =>
      explicitUrl ?? appendWebAuthQuery(providerIconSrc(normalizedName, role, icon)),
    [normalizedName, role, icon, explicitUrl],
  );
  const [loadFailed, setLoadFailed] = React.useState(false);

  React.useEffect(() => {
    setLoadFailed(false);
  }, [src]);

  const useFallbackText = !hasPresetBrandIcon || loadFailed;

  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center justify-center overflow-hidden",
        useFallbackText
          ? "rounded-full bg-ai-icon-bg"
          : isSquareFullBleed
            ? "rounded-[22%]"
            : "rounded-none",
        loading && "animate-pulse",
        className,
      )}
      style={{ width: size, height: size }}
      aria-label={normalizedName}
      title={normalizedName}
    >
      {useFallbackText ? (
        <span className="text-micro font-medium text-muted-foreground">{fallbackText}</span>
      ) : (
        <img
          src={src}
          alt={normalizedName}
          data-monochrome-brand={isMonochrome ? "true" : undefined}
          className={cn(
            "h-[92%] w-[92%] object-contain",
            isMonochrome && "dark:invert dark:opacity-90",
            imageClassName,
          )}
          loading="lazy"
          decoding="async"
          onError={() => {
            setLoadFailed(true);
          }}
        />
      )}
    </span>
  );
}
