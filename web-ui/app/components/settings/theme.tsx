// components/settings/theme.tsx — 偏好设置 › 主题:明暗模式、内置主题色与自定义主题。
// 侧栏底栏原有的主题菜单(颜色模式 / 主题色 / 自定义主题)整体搬进设置,侧栏不再露出入口。

import * as React from "react";
import { useTranslation } from "react-i18next";
import { Check, Pencil, Plus, Trash2 } from "lucide-react";
import { toast } from "sonner";

import { CustomThemeDialog } from "~/components/custom-theme-dialog";
import { Button } from "~/components/ui/button";
import { SegmentedControl } from "~/components/ui/segmented-tabs";
import {
  BUILTIN_COLOR_THEMES,
  useTheme,
  type CustomThemeCss,
  type ThemeMode,
  type UserTheme,
} from "~/components/theme-provider";
import { SettingsGroup, SettingsRows, SettingsStack } from "~/components/settings/shared";
import { cn } from "~/lib/utils";

const THEME_LABELS: Record<string, string> = {
  default: "settings:theme.color_default",
  sakura: "settings:theme.color_sakura",
  ocean: "settings:theme.color_ocean",
  black: "settings:theme.color_black",
  minimal: "settings:theme.color_minimal",
  claude: "settings:theme.color_claude",
};

// 主题色卡的两段预览色(底 / 主色),仅作辨识用,不参与真实主题变量计算。
const THEME_PREVIEW: Record<string, [string, string]> = {
  default: ["#f7f7f8", "#5b5bd6"],
  sakura: ["#fff5f8", "#e85d8a"],
  ocean: ["#f2f8fb", "#2f7fa3"],
  black: ["#141414", "#d4d4d4"],
  minimal: ["#ffffff", "#171717"],
  claude: ["#faf9f5", "#d97757"],
  vermillion: ["#fff7f3", "#d9480f"],
};

const MODE_OPTIONS: ThemeMode[] = ["system", "light", "dark"];

export function ThemeSection() {
  const { t } = useTranslation();
  const { theme, setTheme, colorTheme, setColorTheme, userThemes, addUserTheme, updateUserTheme, deleteUserTheme } =
    useTheme();
  const [editor, setEditor] = React.useState<{
    open: boolean;
    mode: "create" | "edit";
    editing: UserTheme | null;
  }>({ open: false, mode: "create", editing: null });

  const handleSave = React.useCallback(
    ({ name, css }: { name: string; css: CustomThemeCss }) => {
      if (editor.mode === "edit" && editor.editing) {
        updateUserTheme(editor.editing.id, { name, css });
        toast.success(t("settings:theme.theme_updated"));
      } else {
        const created = addUserTheme({ name, css });
        setColorTheme(created.id);
        toast.success(t("settings:theme.theme_created"));
      }
    },
    [addUserTheme, editor.editing, editor.mode, setColorTheme, t, updateUserTheme],
  );

  const handleDelete = React.useCallback(
    (id: string) => {
      deleteUserTheme(id);
      toast.success(t("settings:theme.theme_deleted"));
    },
    [deleteUserTheme, t],
  );

  return (
    <SettingsStack>
      <SettingsGroup title={t("settings:theme.mode_title")}>
        <SegmentedControl
          aria-label={t("settings:theme.mode_title")}
          items={MODE_OPTIONS.map((mode) => ({
            value: mode,
            label: t(`settings:theme.mode_${mode}`),
          }))}
          value={theme}
          onChange={setTheme}
        />
      </SettingsGroup>

      <SettingsGroup title={t("settings:theme.builtin_title")}>
        <div className="grid gap-2 pt-1 sm:grid-cols-2 lg:grid-cols-3">
          {BUILTIN_COLOR_THEMES.map((value) => {
            const selected = colorTheme === value;
            const labelKey = THEME_LABELS[value];
            const label = labelKey ? t(labelKey) : value === "vermillion" ? "Vermillion" : value;
            const preview = THEME_PREVIEW[value] ?? ["#f4f4f5", "#52525b"];
            return (
              <button
                key={value}
                type="button"
                aria-pressed={selected}
                className={cn(
                  "flex items-center gap-3 rounded-[var(--ds-radius-md)] px-3 py-2 text-left text-sm outline-none transition-colors",
                  "focus-visible:ring-2 focus-visible:ring-ring/50",
                  selected
                    ? "bg-[var(--ds-surface-100)] text-[var(--ds-text-primary)] shadow-[var(--ds-elevation-100)]"
                    : "text-[var(--ds-text-secondary)] hover:bg-[var(--ds-on-surface)]",
                )}
                onClick={() => setColorTheme(value)}
              >
                <span
                  aria-hidden
                  className="flex size-8 shrink-0 overflow-hidden rounded-md border border-[var(--ds-divider)]"
                >
                  <span className="flex-1" style={{ backgroundColor: preview[0] }} />
                  <span className="flex-1" style={{ backgroundColor: preview[1] }} />
                </span>
                <span className="min-w-0 flex-1 truncate">{label}</span>
                {selected ? <Check className="size-4 shrink-0" /> : null}
              </button>
            );
          })}
        </div>
      </SettingsGroup>

      <SettingsGroup
        title={t("settings:theme.custom_title")}
        action={
          <Button
            type="button"
            variant="ghost"
            size="compact"
            onClick={() => setEditor({ open: true, mode: "create", editing: null })}
          >
            <Plus className="size-4" />
            {t("settings:theme.new_custom_theme")}
          </Button>
        }
      >
        {userThemes.length === 0 ? (
          <p className="pt-1 text-xs text-[var(--ds-text-tertiary)]">{t("settings:theme.custom_empty")}</p>
        ) : (
          <SettingsRows>
            {userThemes.map((userTheme) => {
              const selected = userTheme.id === colorTheme;
              return (
                <div key={userTheme.id} className="flex items-center gap-2 py-2">
                  <button
                    type="button"
                    className="flex min-w-0 flex-1 items-center gap-2 text-left text-sm text-[var(--ds-text-primary)]"
                    onClick={() => setColorTheme(userTheme.id)}
                  >
                    <span className="min-w-0 truncate">{userTheme.name}</span>
                    {selected ? <Check className="size-4 shrink-0" /> : null}
                  </button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    aria-label={t("settings:theme.edit_theme")}
                    title={t("settings:theme.edit_theme")}
                    onClick={() => setEditor({ open: true, mode: "edit", editing: userTheme })}
                  >
                    <Pencil className="size-3.5" />
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    aria-label={t("settings:theme.delete_theme")}
                    title={t("settings:theme.delete_theme")}
                    className="text-[var(--ds-text-secondary)] hover:text-destructive"
                    onClick={() => handleDelete(userTheme.id)}
                  >
                    <Trash2 className="size-3.5" />
                  </Button>
                </div>
              );
            })}
          </SettingsRows>
        )}
      </SettingsGroup>

      <CustomThemeDialog
        open={editor.open}
        onOpenChange={(open) => setEditor((prev) => ({ ...prev, open }))}
        mode={editor.mode}
        editing={editor.editing}
        onSave={handleSave}
      />
    </SettingsStack>
  );
}
