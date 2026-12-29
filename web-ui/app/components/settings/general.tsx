// components/settings/general.tsx — 偏好设置 › 界面(对话显示 + 字体字号)与个人资料。
// 长文本/托盘/快捷键已拆到 preferences-general.tsx;主题在 theme.tsx。全部经 lib/settings-patch 只提交改动字段。

import * as React from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { AvatarCropper } from "~/components/avatar-cropper";
import { FontPickerPair } from "~/components/font-picker";
import { CHAT_CJK_OVERRIDE_FAMILY, UI_CJK_OVERRIDE_FAMILY } from "~/lib/font-chain";
import { Button } from "~/components/ui/button";
import { Slider } from "~/components/ui/slider";
import { patchDisplay, saveDisplayPatch } from "~/lib/settings-patch";
import type { AssistantAvatar, Settings } from "~/types";
import {
  InlineEditText,
  SettingsField,
  SettingsGroup,
  SettingsRows,
  SettingsStack,
  SettingsSwitchRow,
  textValue,
} from "~/components/settings/shared";
import { extractErrorMessage } from "~/lib/error";

interface PageProps {
  settings: Settings;
  onSettings: (settings: Settings) => void;
}

// 「显示思考内容」不在此列:思考卡流式中恒展开(字段保留透传,PC 不再读取)。
// 「Enter 发送」在快捷键页。
// 第三项是可选说明:只给「不只是视觉开关」的项用,普通显示开关沿用无说明的排布。
const DISPLAY_TOGGLES = [
  ["showUserAvatar", "settings:general.opt.show_user_avatar"],
  ["showModelName", "settings:general.opt.show_model_name"],
  ["showModelIcon", "settings:general.opt.show_model_icon"],
  ["showAssistantBubble", "settings:general.opt.show_assistant_bubble"],
  ["showTokenUsage", "settings:general.opt.show_token_usage"],
  ["enableAutoScroll", "settings:general.opt.auto_scroll"],
  // 工具调用折成一行:默认开(与上排一样是「不写即开」),关掉回到每步带内联预览的旧形态。
  ["toolTraceCompact", "settings:general.opt.tool_trace_compact"],
  // 计划面板:默认开。它比上面几项多做一件事——向模型挂上 update_plan 工具,
  // 关掉后模型不再发布新计划,但历史里已写下的计划照常显示(面板读消息流,不读开关)。
  ["planPanel", "settings:general.opt.plan_panel", "settings:general.opt.plan_panel_hint"],
] as const;

const FONT_PREVIEW_FALLBACK =
  '"Noto Sans SC", "Microsoft YaHei", ui-sans-serif, system-ui, sans-serif';

/** 通用 › 个人资料:头像 + 昵称。分节纵排(标题在上、内容在下),头像点按即换,
 *  昵称行内编辑(显式提交,不走防抖自动保存)。不用 SettingsRow 的左右分栏——
 *  头像行与文字行高差大,左右分栏会把右侧控件顶到行中央、上下错落,右侧也形
 *  不成统一对齐列;纵排让两节共享同一条左基线,标题与内容垂直相邻,读起来顺。 */
export function ProfileSection({ settings }: PageProps) {
  const { t } = useTranslation();
  const display = settings.displaySetting;
  const nickname = textValue(display.userNickname);
  const saveNickname = async (userNickname: string) => {
    try {
      await saveDisplayPatch({ userNickname });
    } catch (error) {
      toast.error(extractErrorMessage(error, t("settings:common.save_failed")));
    }
  };

  return (
    <SettingsStack>
      <SettingsGroup title={t("settings:general.avatar")}>
        <div className="flex items-center gap-4 pt-1">
          <AvatarCropper
            value={display.userAvatar ?? { type: "dummy" }}
            fallbackName={nickname || t("settings:general.nickname")}
            onChange={(avatar: AssistantAvatar) => saveDisplayPatch({ userAvatar: avatar })}
            avatarClassName="size-16"
          />
        </div>
      </SettingsGroup>
      <SettingsGroup title={t("settings:general.nickname")}>
        <div className="pt-1">
          <InlineEditText
            value={nickname}
            placeholder={t("settings:general.nickname_unset")}
            ariaLabel={t("settings:general.nickname")}
            allowEmpty
            className="text-sm"
            onCommit={saveNickname}
          />
        </div>
      </SettingsGroup>
    </SettingsStack>
  );
}

/** 偏好设置 › 界面:对话区显示开关 + 字体与字号。 */
export function InterfaceSection({ settings }: PageProps) {
  const { t } = useTranslation();
  const display = settings.displaySetting;

  // 界面字号滑块的本地镜像值。受控 Slider 的 value 若等 POST→SSE 往返才更新,松手时 thumb 会
  // 被旧 value 弹回(用户体验为"拖过去又弹回来")。改用:onValueChange 只动本地(立即跟随),
  // onValueCommit(松手)才提交后端。display 变化时(重置按钮 / SSE 推送 / Ctrl+滚轮)同步回本地。
  const uiFontSizeValue = display.uiFontSize ?? 1;
  const [uiFontSlider, setUiFontSlider] = React.useState(uiFontSizeValue);
  React.useEffect(() => {
    setUiFontSlider(uiFontSizeValue);
  }, [uiFontSizeValue]);

  return (
    <SettingsStack>
      <SettingsGroup title={t("settings:general.display_title")}>
        <SettingsRows>
          {DISPLAY_TOGGLES.map(([key, labelKey, descriptionKey]) => (
            <SettingsSwitchRow
              key={key}
              label={t(labelKey)}
              description={descriptionKey ? t(descriptionKey) : undefined}
              checked={display[key] !== false}
              onCheckedChange={(checked) => patchDisplay({ [key]: checked })}
            />
          ))}
          {/* 默认关:上排开关是「不写即开」(!== false),此项是「不写即关」,不能进表。 */}
          <SettingsSwitchRow
            label={t("settings:general.opt.collapse_all_steps")}
            checked={display.collapseAllSteps === true}
            onCheckedChange={(checked) => patchDisplay({ collapseAllSteps: checked })}
          />
        </SettingsRows>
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
    </SettingsStack>
  );
}
