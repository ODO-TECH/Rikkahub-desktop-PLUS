// components/settings/providers/icon-picker.tsx — 供应商图标选择器：本地图标库网格 + 显式从站点获取 favicon。
// 只有用户点击「从站点获取」才会发网络请求；失败时保留原图标并 toast 可解释错误。

import * as React from "react";
import { useTranslation } from "react-i18next";
import { Image as ImageIcon, Loader2, Search, Sparkles } from "lucide-react";
import { toast } from "sonner";
import { AIIcon } from "~/components/ui/ai-icon";
import { providerIconSrc } from "~/components/ui/ai-icon-url";
import { Button } from "~/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "~/components/ui/dialog";
import { Input } from "~/components/ui/input";
import api, { appendWebAuthQuery } from "~/services/api";
import type { ProviderIcon } from "~/types";

export function ProviderIconPicker({
  name,
  baseUrl,
  icon,
  onChange,
}: {
  name: string;
  baseUrl: string;
  icon?: ProviderIcon;
  onChange: (icon: ProviderIcon | undefined) => void;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = React.useState(false);
  const [icons, setIcons] = React.useState<string[]>([]);
  const [query, setQuery] = React.useState("");
  const [urlInput, setUrlInput] = React.useState("");
  const [loading, setLoading] = React.useState(false);
  const [fetching, setFetching] = React.useState(false);

  const loadIcons = () => {
    if (icons.length > 0 || loading) return;
    setLoading(true);
    api
      .get<{ icons: string[] }>("ai-icon/library")
      .then((result) => setIcons(Array.isArray(result.icons) ? result.icons : []))
      .catch(() => toast.error(t("settings:providers.icon_library_failed")))
      .finally(() => setLoading(false));
  };

  const fetchFromSite = async () => {
    const trimmed = baseUrl.trim();
    if (!trimmed) {
      toast.error(t("settings:providers.icon_fetch_need_url"));
      return;
    }
    setFetching(true);
    try {
      const result = await api.post<{ icon: ProviderIcon }>("provider-icon/fetch", { baseUrl: trimmed });
      if (result?.icon?.kind) {
        onChange(result.icon);
        toast.success(t("settings:providers.icon_fetched"));
      } else {
        toast.error(t("settings:providers.icon_fetch_failed"));
      }
    } catch (error) {
      toast.error(
        error instanceof Error && error.message
          ? error.message
          : t("settings:providers.icon_fetch_failed"),
      );
    } finally {
      setFetching(false);
    }
  };

  const filtered = React.useMemo(() => {
    const keyword = query.trim().toLowerCase();
    if (!keyword) return icons;
    return icons.filter((file) => file.toLowerCase().includes(keyword));
  }, [icons, query]);

  const applyUrl = () => {
    const value = urlInput.trim();
    if (!value) return;
    try {
      const parsed = new URL(value);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        toast.error(t("settings:providers.icon_url_invalid"));
        return;
      }
    } catch {
      toast.error(t("settings:providers.icon_url_invalid"));
      return;
    }
    onChange({ kind: "url", url: value });
    setOpen(false);
  };

  const optionClass =
    "flex flex-col items-center gap-1 rounded-[var(--ds-radius-md)] border border-transparent p-2 text-center transition-colors hover:bg-[var(--ds-on-surface-active)]";

  return (
    <div className="flex items-center gap-3">
      <AIIcon name={name} role="provider" icon={icon} size={36} />
      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
        <Button
          type="button"
          variant="secondary"
          size="compact"
          onClick={() => {
            setOpen(true);
            setUrlInput(icon?.kind === "url" ? icon.url : "");
            loadIcons();
          }}
        >
          <ImageIcon />
          {t("settings:providers.icon_choose")}
        </Button>
        <Button
          type="button"
          variant="tertiary"
          size="compact"
          onClick={() => void fetchFromSite()}
          disabled={fetching}
        >
          {fetching ? <Loader2 className="animate-spin" /> : <Sparkles />}
          {fetching ? t("settings:providers.icon_fetching") : t("settings:providers.icon_fetch")}
        </Button>
        {icon ? (
          <Button type="button" variant="ghost" size="compact" onClick={() => onChange(undefined)}>
            {t("settings:providers.icon_auto")}
          </Button>
        ) : null}
      </div>

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle>{t("settings:providers.icon_library_title")}</DialogTitle>
          </DialogHeader>
          <div className="flex items-center gap-2">
            <Input
              value={urlInput}
              onChange={(event) => setUrlInput(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  applyUrl();
                }
              }}
              placeholder={t("settings:providers.icon_url_placeholder")}
            />
            <Button type="button" variant="secondary" size="compact" onClick={applyUrl}>
              {t("settings:providers.icon_url_apply")}
            </Button>
          </div>
          <div className="relative">
            <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={t("settings:providers.icon_search_placeholder")}
              className="pl-9"
            />
          </div>
          <div className="max-h-[55svh] overflow-y-auto pr-1">
            {loading ? (
              <div className="flex justify-center py-8">
                <Loader2 className="animate-spin" />
              </div>
            ) : (
              <div className="grid grid-cols-[repeat(auto-fill,minmax(76px,1fr))] gap-2">
                <button
                  type="button"
                  onClick={() => {
                    onChange(undefined);
                    setOpen(false);
                  }}
                  className={`${optionClass} ${!icon ? "border-ring bg-[var(--ds-on-surface)]" : ""}`}
                  title={t("settings:providers.icon_auto")}
                >
                  <AIIcon name={name} role="provider" size={28} />
                  <span className="w-full truncate text-[11px]">
                    {t("settings:providers.icon_auto")}
                  </span>
                </button>
                {filtered.map((file) => {
                  const active = icon?.kind === "builtin" && icon.name === file;
                  return (
                    <button
                      key={file}
                      type="button"
                      onClick={() => {
                        onChange({ kind: "builtin", name: file });
                        setOpen(false);
                      }}
                      className={`${optionClass} ${active ? "border-ring bg-[var(--ds-on-surface)]" : ""}`}
                      title={file}
                    >
                      <img
                        src={appendWebAuthQuery(providerIconSrc(name, "provider", { kind: "builtin", name: file }))}
                        alt={file}
                        className="size-7 object-contain"
                        loading="lazy"
                        decoding="async"
                      />
                      <span className="w-full truncate text-[11px]">
                        {file.replace(/\.[^.]+$/, "")}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
