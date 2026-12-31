// components/settings/theme.tsx — 偏好设置 › 主题:明暗模式、内置主题色、自定义主题与字体字号。
// 侧栏底栏原有的主题菜单(颜色模式 / 主题色 / 自定义主题)整体搬进设置,侧栏不再露出入口。

import * as React from "react";
import { useTranslation } from "react-i18next";
import { Check, Pencil, Plus, Trash2 } from "lucide-react";
import { toast } from "sonner";

import { CustomThemeDialog } from "~/components/custom-theme-dialog";
import { FontPickerPair } from "~/components/font-picker";
import { CHAT_CJK_OVERRIDE_FAMILY, UI_CJK_OVERRIDE_FAMILY } from "~/lib/font-chain";
import { Button } from "~/components/ui/button";
import { SegmentedControl } from "~/components/ui/segmented-tabs";
import { Slider } from "~/components/ui/slider";
import { patchDisplay } from "~/lib/settings-patch";
import {
  BUILTIN_COLOR_THEMES,
  useTheme,
  type CustomThemeCss,
  type ThemeMode,
  type UserTheme,
} from "~/components/theme-provider";
import {
  SettingsField,
  SettingsGroup,
  SettingsRows,
  SettingsStack,
  textValue,
} from "~/components/settings/shared";
import type { SettingsSectionProps } from "~/components/settings/settings-registry";
import { cn } from "~/lib/utils";

const THEME_LABELS: Record<string, string> = {
  sakura: "settings:theme.color_sakura",
  ocean: "settings:theme.color_ocean",
  black: "settings:theme.color_black",
  minimal: "settings:theme.color_minimal",
  claude: "settings:theme.color_claude",
};

// 主题色卡的两段预览色(底 / 主色),仅作辨识用,不参与真实主题变量计算。
const THEME_PREVIEW: Record<string, [string, string]> = {
  sakura: ["#fff5f8", "#e85d8a"],
  ocean: ["#f2f8fb", "#2f7fa3"],
  black: ["#141414", "#d4d4d4"],
  minimal: ["#ffffff", "#171717"],
  claude: ["#faf9f5", "#d97757"],
  vermillion: ["#fff7f3", "#d9480f"],
};

const MODE_OPTIONS: ThemeMode[] = ["system", "light", "dark"];

const FONT_PREVIEW_FALLBACK =
  '"Noto Sans SC", "Microsoft YaHei", ui-sans-serif, system-ui, sans-serif';

export function ThemeSection({ settings }: SettingsSectionProps) {
  const { t } = useTranslation();
  const { theme, setTheme, colorTheme, setColorTheme, userThemes, addUserTheme, updateUserTheme, deleteUserTheme } =
    useTheme();
  const display = settings.displaySetting;
  // 界面字号滑块的本地镜像值。受控 Slider 的 value 若等 POST→SSE 往返才更新,松手时 thumb 会
  // 被旧 value 弹回(用户体验为"拖过去又弹回来")。改用:onValueChange 只动本地(立即跟随),
  // onValueCommit(松手)才提交后端。display 变化时(重置按钮 / SSE 推送 / Ctrl+滚轮)同步回本地。
  const uiFontSizeValue = display.uiFontSize ?? 1;
  const [uiFontSlider, setUiFontSlider] = React.useState(uiFontSizeValue);
  React.useEffect(() => {
    setUiFontSlider(uiFontSizeValue);
  }, [uiFontSizeValue]);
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

      <SettingsGroup title={t("settings:general.font_title")} fields>
        <div className="grid gap-5 md:grid-cols-2">
          <FontPickerPair
            label={t("settings:general.ui_font")}
            enValue={textValue(display.uiFontFamily)}
            cjkValue={textValue(display.uiFontFamilyCjk)}
            fallbackFamily={FONT_PREVIEW_FALLBACK}
            cjkOverrideFamily={UI_CJK_OVERRIDE_FAMILY}
            onChangeEn={(value, family) =>
              patchDisplay({ uiFontFamily: value, uiFontFamilyCss: family })
            }
            onChangeCjk={(value, family) =>
              patchDisplay({ uiFontFamilyCjk: value, uiFontFamilyCjkCss: family })
            }
          />
          {/* 预览兜底固定为默认链,不跟随界面字体——否则改界面字体时对话预览块跟着变,
              用户会误以为两个设置联动(内测反馈)。未设对话字体时实际聊天区仍继承界面字体。 */}
          <FontPickerPair
            label={t("settings:general.chat_font")}
            enValue={textValue(display.chatFontFamily)}
            cjkValue={textValue(display.chatFontFamilyCjk)}
            fallbackFamily={FONT_PREVIEW_FALLBACK}
            cjkOverrideFamily={CHAT_CJK_OVERRIDE_FAMILY}
            onChangeEn={(value, family) =>
              patchDisplay({ chatFontFamily: value, chatFontFamilyCss: family })
            }
            onChangeCjk={(value, family) =>
              patchDisplay({ chatFontFamilyCjk: value, chatFontFamilyCjkCss: family })
            }
          />
        </div>
        <SettingsField
          label={t("settings:general.ui_font_size")}
          hint={t("settings:general.ui_font_size_hint")}
          trailing={
            <>
              <span className="text-xs tabular-nums text-[var(--ds-text-secondary)]">
                {Math.round(uiFontSlider * 100)}%
              </span>
              <Button
                type="button"
                variant="ghost"
                size="compact"
                disabled={(display.uiFontSize ?? null) === null}
                onClick={() => patchDisplay({ uiFontSize: null })}
              >
                {t("settings:general.reset")}
              </Button>
            </>
          }
        >
          <Slider
            value={[uiFontSlider]}
            min={0.85}
            max={1.8}
            step={0.01}
            aria-label={t("settings:general.ui_font_size")}
            onValueChange={(value) => setUiFontSlider(value[0])}
            onValueCommit={(value) => {
              const next = value[0];
              // 1.00 视为"默认",存 null 以保持根字号完全等同于浏览器默认,
              // 避免任何浮点误差引入的默认态视觉偏差。
              const normalized = Math.abs(next - 1) < 0.001 ? null : Number(next.toFixed(2));
              patchDisplay({ uiFontSize: normalized });
            }}
          />
        </SettingsField>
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
