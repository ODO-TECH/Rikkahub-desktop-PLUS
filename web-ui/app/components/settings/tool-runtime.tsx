// components/settings/tool-runtime.tsx — Agent 页的「工具运行环境」三块。
//
// 2026-12-01 用户反馈:这些设置原本混在「通用 › 应用」里,和应用级偏好(显示开关、
// 长文本粘贴、托盘)搅在一起,找不到也说不清。它们其实都在回答同一个问题——
// **Agent 调工具时的运行环境怎么配**:谁能被调用(子智能体白名单)、跑在什么隔离
// 里(受限沙盒)、用哪个 shell(终端路径)。因此整组搬到 Agent 页与本页并列。
//
// 三块的保存通道原样保留(各走各自的端点),搬的只是归属。

import * as React from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { Button } from "~/components/ui/button";
import { Checkbox } from "~/components/ui/checkbox";
import { Input } from "~/components/ui/input";
import {
  patchSettingsLocal,
  saveSubagentPatch,
} from "~/lib/settings-patch";
import api from "~/services/api";
import type { Settings } from "~/types";
import {
  SettingsAdvancedRegion,
  SettingsAdvancedToggle,
  SettingsField,
  SettingsGroup,
  SettingsRows,
  SettingsSwitchRow,
} from "~/components/settings/shared";
import {
  SUBAGENT_LIMITS,
  SUBAGENT_TOOL_WHITELIST,
  type SubagentConfig,
  type SubagentToolName,
} from "@server/foundation/types/settings/subagent-config";
import { isWindowsPlatform, getSystemInfo } from "~/lib/system-info";
import { extractErrorMessage } from "~/lib/error";

interface PageProps {
  settings: Settings;
  onSettings: (settings: Settings) => void;
}

// 子智能体数值项:区间单源自服务端 SUBAGENT_LIMITS(服务端写入校验同源),前端只拦截并提示。
const SUBAGENT_NUMBER_FIELDS = [
  {
    key: "maxConcurrency",
    labelKey: "settings:general.subagent_max_concurrency",
    hintKey: "settings:general.subagent_max_concurrency_hint",
    step: 1,
  },
  {
    key: "maxTasksPerCall",
    labelKey: "settings:general.subagent_max_tasks_per_call",
    hintKey: "settings:general.subagent_max_tasks_per_call_hint",
    step: 1,
  },
  {
    key: "tokenBudget",
    labelKey: "settings:general.subagent_token_budget",
    hintKey: "settings:general.subagent_token_budget_hint",
    step: 1000,
  },
] as const satisfies readonly {
  key: keyof typeof SUBAGENT_LIMITS;
  labelKey: string;
  hintKey: string;
  step: number;
}[];

/** 数值项:本地受控,失焦/回车提交;越界或非整数就地回退并 toast,不静默夹取。 */
function SubagentNumberField({
  labelKey,
  hintKey,
  value,
  range,
  step,
  onCommit,
}: {
  labelKey: string;
  hintKey: string;
  value: number;
  range: { readonly min: number; readonly max: number };
  step: number;
  onCommit: (next: number) => void;
}) {
  const { t } = useTranslation();
  const id = React.useId();
  const [text, setText] = React.useState(String(value));
  React.useEffect(() => {
    setText(String(value));
  }, [value]);
  const commit = () => {
    const next = Number(text.trim());
    if (!Number.isInteger(next) || next < range.min || next > range.max) {
      setText(String(value));
      toast.error(t("settings:general.subagent_invalid_range", { min: range.min, max: range.max }));
      return;
    }
    setText(String(next));
    if (next !== value) onCommit(next);
  };
  return (
    <SettingsField
      label={t(labelKey)}
      hint={t(hintKey, { min: range.min, max: range.max })}
      htmlFor={id}
    >
      <Input
        id={id}
        type="number"
        inputMode="numeric"
        min={range.min}
        max={range.max}
        step={step}
        value={text}
        className="w-40 tabular-nums"
        onChange={(event) => setText(event.target.value)}
        onBlur={commit}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            event.preventDefault();
            commit();
          } else if (event.key === "Escape") {
            setText(String(value));
          }
        }}
      />
    </SettingsField>
  );
}

/** 子智能体:开关直放,并发/任务上限/token 预算/工具白名单收进卡内折叠区。 */
export function SubagentSection({ settings }: PageProps) {
  const { t } = useTranslation();
  const subagent = settings.subagent;
  const [advanced, setAdvanced] = React.useState(false);
  const advancedId = React.useId();
  const patchSubagent = (patch: Partial<SubagentConfig>) => {
    void saveSubagentPatch(patch).catch((error: unknown) => {
      toast.error(extractErrorMessage(error, t("settings:common.save_failed")));
    });
  };
  const toggleSubagentTool = (tool: SubagentToolName, checked: boolean) => {
    const next = new Set<SubagentToolName>(subagent.allowedTools);
    if (checked) next.add(tool);
    else next.delete(tool);
    // 存储顺序恒按白名单顺序,避免勾选先后影响展示/序列化。
    patchSubagent({ allowedTools: SUBAGENT_TOOL_WHITELIST.filter((name) => next.has(name)) });
  };
  return (
    <SettingsGroup
      title={t("settings:general.subagent_title")}
      description={t("settings:general.subagent_desc")}
      action={
        <SettingsAdvancedToggle
          open={advanced}
          onOpenChange={setAdvanced}
          controls={[advancedId]}
          attention={subagent.allowedTools.includes("bash")}
        />
      }
    >
      <SettingsRows>
        <SettingsSwitchRow
          label={t("settings:general.subagent_enabled")}
          description={t("settings:general.subagent_enabled_hint")}
          checked={subagent.enabled}
          onCheckedChange={(checked) => patchSubagent({ enabled: checked })}
        />
        <SettingsAdvancedRegion id={advancedId} open={advanced}>
          <div className="space-y-5 pt-3 pb-3">
            {SUBAGENT_NUMBER_FIELDS.map((field) => (
              <SubagentNumberField
                key={field.key}
                labelKey={field.labelKey}
                hintKey={field.hintKey}
                value={subagent[field.key]}
                range={SUBAGENT_LIMITS[field.key]}
                step={field.step}
                onCommit={(next) => patchSubagent({ [field.key]: next })}
              />
            ))}
            <SettingsField
              label={t("settings:general.subagent_tools")}
              hint={t("settings:general.subagent_tools_hint")}
            >
              <div className="grid gap-x-4 gap-y-2 sm:grid-cols-2">
                {SUBAGENT_TOOL_WHITELIST.map((tool) => (
                  <label key={tool} className="flex items-center gap-2 text-sm">
                    <Checkbox
                      checked={subagent.allowedTools.includes(tool)}
                      onCheckedChange={(checked) => toggleSubagentTool(tool, checked === true)}
                    />
                    <span className="font-mono text-xs text-[var(--ds-text-primary)]">{tool}</span>
                    {tool === "bash" && subagent.allowedTools.includes(tool) ? (
                      <span className="text-mini text-[var(--ds-warning)]">
                        {t("settings:general.subagent_bash_warning")}
                      </span>
                    ) : null}
                  </label>
                ))}
              </div>
            </SettingsField>
          </div>
        </SettingsAdvancedRegion>
      </SettingsRows>
    </SettingsGroup>
  );
}

/**
 * 终端(Bash)路径:仅 Windows 渲染(Linux/Mac 用系统 shell,无此设置)。
 * shellPath 是机器级绝对路径,存后端 settings(走 SSE 同步);输入框本地受控,
 * 提交(失焦/回车)才 POST。后端校验 .exe + existsSync,失败 toast 并回滚到上次值。
 */
export function ShellPathSection({ settings }: PageProps) {
  const { t } = useTranslation();
  const id = React.useId();
  const [isWindows, setIsWindows] = React.useState(isWindowsPlatform());
  const [shellPath, setShellPath] = React.useState(settings.shellPath ?? "");
  const [busy, setBusy] = React.useState(false);
  React.useEffect(() => {
    let cancelled = false;
    void getSystemInfo().then(() => {
      if (!cancelled) setIsWindows(isWindowsPlatform());
    });
    return () => {
      cancelled = true;
    };
  }, []);
  // SSE 推送/外部改动时同步回输入框(用户没在编辑时)。
  React.useEffect(() => {
    setShellPath(settings.shellPath ?? "");
  }, [settings.shellPath]);

  const submit = async () => {
    const trimmed = shellPath.trim();
    if (trimmed === (settings.shellPath ?? "")) return; // 无变化不打扰
    setBusy(true);
    try {
      await api.post("settings/shell-path", { shellPath: trimmed });
      patchSettingsLocal({ shellPath: trimmed });
      toast.success(t("settings:general.shell_recheck_ok"));
    } catch (err) {
      setShellPath(settings.shellPath ?? ""); // 回滚
      toast.error(extractErrorMessage(err, t("settings:general.shell_path_invalid")));
    } finally {
      setBusy(false);
    }
  };

  if (!isWindows) return null;
  return (
    <SettingsGroup
      title={t("settings:general.shell_title")}
      description={t("settings:general.shell_path_hint")}
      fields
    >
      <SettingsField label={t("settings:general.shell_path")} htmlFor={id}>
        <div className="flex items-center gap-2">
          <Input
            id={id}
            value={shellPath}
            disabled={busy}
            placeholder={t("settings:general.shell_path_placeholder")}
            className="min-w-0 flex-1 font-mono text-xs"
            onChange={(event) => setShellPath(event.target.value)}
            onBlur={() => void submit()}
            onKeyDown={(event) => {
              if (event.key === "Enter") void submit();
            }}
          />
          <Button type="button" variant="tertiary" size="compact" className="shrink-0" disabled={busy} onClick={() => void submit()}>
            {t("settings:general.shell_recheck")}
          </Button>
        </div>
      </SettingsField>
    </SettingsGroup>
  );
}