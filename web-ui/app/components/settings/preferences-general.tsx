// components/settings/preferences-general.tsx — 偏好设置 › 常规:Enter 发送与快捷键、长文本粘贴、托盘。
// 长文本与托盘从旧「通用 › 应用」拆出;快捷键来自旧「个性化 › 快捷键」,共用 displaySetting。

import * as React from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { KeybindingSettings } from "~/components/keybinding-settings";
import { Input } from "~/components/ui/input";
import { patchDisplay } from "~/lib/settings-patch";
import { normalizeLongTextThreshold } from "~/lib/long-text-paste";
import { isTauriEnvironment } from "~/lib/system-info";
import type { Settings } from "~/types";
import {
  SettingsField,
  SettingsGroup,
  SettingsRows,
  SettingsStack,
  SettingsSwitchRow,
} from "~/components/settings/shared";

interface PageProps {
  settings: Settings;
  onSettings: (settings: Settings) => void;
}

export function PreferencesGeneralSection({ settings }: PageProps) {
  const { t } = useTranslation();
  const longTextThresholdId = React.useId();
  const display = settings.displaySetting;

  // 长文本粘贴转 txt:PC 独立字段(见 defaults.ts 注释),默认开、阈值 5000。
  const longTextEnabled = display.pcPasteLongTextAsFile !== false;
  const longTextThreshold = normalizeLongTextThreshold(display.pcPasteLongTextThreshold);
  const [thresholdText, setThresholdText] = React.useState(String(longTextThreshold));
  React.useEffect(() => {
    setThresholdText(String(longTextThreshold));
  }, [longTextThreshold]);
  const commitLongTextThreshold = () => {
    const next = normalizeLongTextThreshold(thresholdText);
    setThresholdText(String(next));
    if (next !== longTextThreshold) patchDisplay({ pcPasteLongTextThreshold: next });
  };

  // --- 关闭时最小化到托盘 —— 仅桌面壳渲染 ---
  // 该设置存在 Rust 侧的 user-config.json(跟数据目录同处),不走后端 API/SSE,
  // 因为窗口关闭的瞬间需要 Rust 直接读到它,而不是等前端回传。
  // 是否桌面壳同步可知,首帧即决定板块在不在;开关真值异步读,读到之前禁用、不显示勾选态
  // (否则关过托盘的用户会先看到 ON 再跳 OFF)。
  const tauri = isTauriEnvironment();
  const [minimizeToTray, setMinimizeToTray] = React.useState<boolean | null>(null);
  React.useEffect(() => {
    if (!tauri) return;
    let cancelled = false;
    void (async () => {
      try {
        const { invoke } = await import("@tauri-apps/api/core");
        const value = await invoke<boolean>("get_minimize_to_tray");
        if (!cancelled) setMinimizeToTray(value);
      } catch (err) {
        console.warn("[tray] get_minimize_to_tray failed", err);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [tauri]);

  return (
    <SettingsStack>
      <KeybindingSettings
        leading={
          <SettingsSwitchRow
            label={t("settings:general.opt.send_on_enter")}
            description={t("settings:hotkeys.send_on_enter_desc")}
            checked={settings.displaySetting.sendOnEnter !== false}
            onCheckedChange={(checked) => patchDisplay({ sendOnEnter: checked })}
          />
        }
      />

      <SettingsGroup
        title={t("settings:general.long_text_title")}
        description={t("settings:general.long_text_desc")}
        fields
      >
        <SettingsSwitchRow
          label={t("settings:general.long_text_as_file")}
          description={t("settings:general.long_text_as_file_hint")}
          checked={longTextEnabled}
          onCheckedChange={(checked) => patchDisplay({ pcPasteLongTextAsFile: checked })}
        />
        <SettingsField
          label={t("settings:general.long_text_threshold")}
          hint={t("settings:general.long_text_threshold_hint")}
          htmlFor={longTextThresholdId}
        >
          <div className="flex items-center gap-2">
            <Input
              id={longTextThresholdId}
              type="number"
              inputMode="numeric"
              min={500}
              max={50000}
              step={500}
              value={thresholdText}
              disabled={!longTextEnabled}
              className="w-40 tabular-nums"
              onChange={(event) => setThresholdText(event.target.value)}
              onBlur={commitLongTextThreshold}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  commitLongTextThreshold();
                } else if (event.key === "Escape") {
                  setThresholdText(String(longTextThreshold));
                }
              }}
            />
            <span className="text-xs text-[var(--ds-text-secondary)]">
              {t("settings:general.long_text_threshold_unit")}
            </span>
          </div>
        </SettingsField>
      </SettingsGroup>

      {tauri && (
        <SettingsGroup
          title={t("settings:general.tray_title")}
          description={t("settings:general.tray_desc")}
        >
          <SettingsRows>
            <SettingsSwitchRow
              label={t("settings:general.minimize_to_tray")}
              description={t("settings:general.minimize_to_tray_hint")}
              checked={minimizeToTray === true}
              disabled={minimizeToTray === null}
              onCheckedChange={async (checked) => {
                // 乐观更新:先改 UI,失败回滚。invoke 走 Tauri command 写 user-config.json。
                const prev = minimizeToTray;
                setMinimizeToTray(checked);
                try {
                  const { invoke } = await import("@tauri-apps/api/core");
                  await invoke("set_minimize_to_tray", { enabled: checked });
                } catch (err) {
                  setMinimizeToTray(prev);
                  toast.error(t("settings:common.save_failed"));
                  console.warn("[tray] set_minimize_to_tray failed", err);
                }
              }}
            />
          </SettingsRows>
        </SettingsGroup>
      )}
    </SettingsStack>
  );
}
