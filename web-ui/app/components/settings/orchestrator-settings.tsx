import * as React from "react";
import { useTranslation } from "react-i18next";
import { Brain, CalendarClock, Gauge, Repeat, Route, Zap } from "lucide-react";
import { toast } from "sonner";
import {
  ORCHESTRATOR_EFFORTS,
  normalizeOrchestratorConfig,
} from "@server/foundation/types/settings/orchestrator-config";
import type { OrchestratorConfig } from "@server/foundation/types/settings";
import type { Settings } from "~/types";
import { useAutosaveDraft } from "~/hooks/use-autosave-draft";
import { patchSettingsLocal } from "~/lib/settings-patch";
import { getModelDisplayName } from "~/lib/display";
import api from "~/services/api";
import { Input } from "~/components/ui/input";
import { Switch } from "~/components/ui/switch";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { AutosaveStatusRow } from "./autosave-status";
import { SettingsGroup, SettingsRows, SettingsRow } from "./shared";

/**
 * 百万鬼夜行(双模型规划 + 执行)。
 *
 * 2026-12-01 用户拍板的两点:
 *  1. 名称固定为「百万鬼夜行」(直角引号,不用书名号),它是一套模式不是普通开关。
 *  2. **只有总开关留在外面**,模型/思考档/请求上限/规划频率全部收进卡内折叠区——
 *     关着的时候整页只需要看见一行,打开之后才需要决定那五个参数。
 */
export function OrchestratorSettings({ settings }: { settings: Settings }) {
  const { t } = useTranslation();
  const [draft, setDraft] = React.useState(() =>
    normalizeOrchestratorConfig(settings.orchestrator),
  );
  const models = settings.providers
    .filter((provider) => provider.enabled && provider.oauthStatus?.chatCapable !== false)
    .flatMap((provider) =>
      provider.models
        .filter((model) => model.type === "CHAT")
        .map((model) => ({ ...model, providerName: provider.name })),
    );
  const autosave = useAutosaveDraft(
    async () => {
      const result = await api.post<{ orchestrator: OrchestratorConfig }>(
        "settings/orchestrator",
        draft,
      );
      patchSettingsLocal({ orchestrator: result.orchestrator });
    },
    {
      delayMs: 500,
      onSaveError: (error) =>
        toast.error((error as Error).message || t("settings:models.autosave_failed")),
    },
  );
  React.useEffect(() => {
    if (!autosave.isDirty()) setDraft(normalizeOrchestratorConfig(settings.orchestrator));
  }, [settings.orchestrator, autosave.isDirty]);
  const patch = (value: Partial<OrchestratorConfig>) => {
    autosave.markDirty();
    setDraft((current) => ({ ...current, ...value }));
  };
  const modelSelect = (key: "plannerModelId" | "executorModelId") => (
    <Select
      value={draft[key] || "__none"}
      onValueChange={(value) => patch({ [key]: value === "__none" ? "" : value })}
    >
      <SelectTrigger className="w-60" aria-label={t(`settings:orchestrator.${key}`)}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        <SelectItem value="__none">
          {t(
            key === "plannerModelId"
              ? "settings:orchestrator.unconfigured"
              : "settings:orchestrator.follow_model",
          )}
        </SelectItem>
        {draft[key] && !models.some((model) => model.id === draft[key]) ? (
          <SelectItem value={draft[key]} disabled>
            {t("settings:orchestrator.unavailable")}
          </SelectItem>
        ) : null}
        {models.map((model) => (
          <SelectItem key={model.id} value={model.id}>
            {model.providerName} / {getModelDisplayName(model.displayName, model.modelId)}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
  const effortSelect = (key: "plannerEffort" | "executorEffort") => (
    <Select
      value={draft[key] || "__inherit"}
      onValueChange={(value) =>
        patch({ [key]: value === "__inherit" ? "" : value } as Partial<OrchestratorConfig>)
      }
    >
      <SelectTrigger className="w-60" aria-label={t(`settings:orchestrator.${key}`)}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {key === "executorEffort" ? (
          <SelectItem value="__inherit">{t("settings:orchestrator.follow_effort")}</SelectItem>
        ) : null}
        {ORCHESTRATOR_EFFORTS.map((effort) => (
          <SelectItem key={effort} value={effort}>
            {t(`settings:orchestrator.effort.${effort}`)}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );

  return (
    <SettingsGroup
      title={t("settings:orchestrator.title")}
      // 与默认模型页的行标题同级:它是一个功能的名字,不是小号分区标题。
      titleClassName="text-sm font-medium leading-normal text-[var(--ds-text-primary)]"
      description={t("settings:orchestrator.description")}
      action={
        <AutosaveStatusRow status={autosave.status} onRetry={() => void autosave.saveNow()} />
      }
      className="mt-4 border-t border-[var(--ds-divider)] pt-6"
    >
      <SettingsRows>
        <SettingsRow
          label={
            <span className="flex items-center gap-2">
              <Route className="size-4 shrink-0 text-[var(--ds-icon)]" />
              {t("settings:orchestrator.enabled")}
            </span>
          }
          description={<span className="block pl-6">{t("settings:orchestrator.cost")}</span>}
          control={
            <Switch
              checked={draft.enabled}
              onCheckedChange={(enabled) => patch({ enabled })}
              aria-label={t("settings:orchestrator.enabled")}
            />
          }
        />
        {/* 关闭时整组参数不渲染:这一行就是全部可见设置。打开后六个参数平铺,
            与上面其它场景档同一套行式设计(不套折叠区,上下观感一致)。 */}
        {draft.enabled ? (
          <>
            <SettingsRow
              label={
                <span className="flex items-center gap-2">
                  <Brain className="size-4 shrink-0 text-[var(--ds-icon)]" />
                  {t("settings:orchestrator.plannerModelId")}
                </span>
              }
              description={
                <span className="block pl-6">{t("settings:orchestrator.planner_desc")}</span>
              }
              control={modelSelect("plannerModelId")}
            />
            <SettingsRow
              label={
                <span className="flex items-center gap-2">
                  <Gauge className="size-4 shrink-0 text-[var(--ds-icon)]" />
                  {t("settings:orchestrator.plannerEffort")}
                </span>
              }
              description={
                <span className="block pl-6">{t("settings:orchestrator.effort_desc")}</span>
              }
              control={effortSelect("plannerEffort")}
            />
            <SettingsRow
              label={
                <span className="flex items-center gap-2">
                  <Zap className="size-4 shrink-0 text-[var(--ds-icon)]" />
                  {t("settings:orchestrator.executorModelId")}
                </span>
              }
              description={
                <span className="block pl-6">{t("settings:orchestrator.executor_desc")}</span>
              }
              control={modelSelect("executorModelId")}
            />
            <SettingsRow
              label={
                <span className="flex items-center gap-2">
                  <Gauge className="size-4 shrink-0 text-[var(--ds-icon)]" />
                  {t("settings:orchestrator.executorEffort")}
                </span>
              }
              description={
                <span className="block pl-6">
                  {t("settings:orchestrator.executor_effort_desc")}
                </span>
              }
              control={effortSelect("executorEffort")}
            />
            <SettingsRow
              label={
                <span className="flex items-center gap-2">
                  <Repeat className="size-4 shrink-0 text-[var(--ds-icon)]" />
                  {t("settings:orchestrator.plannerMaxRequests")}
                </span>
              }
              description={
                <span className="block pl-6">{t("settings:orchestrator.limit_description")}</span>
              }
              control={
                <Input
                  className="w-24"
                  type="number"
                  min={1}
                  max={8}
                  step={1}
                  value={draft.plannerMaxRequests}
                  aria-label={t("settings:orchestrator.plannerMaxRequests")}
                  onChange={(event) => {
                    const value = Number(event.target.value);
                    if (Number.isInteger(value) && value >= 1 && value <= 8)
                      patch({ plannerMaxRequests: value });
                  }}
                />
              }
            />
            <SettingsRow
              label={
                <span className="flex items-center gap-2">
                  <CalendarClock className="size-4 shrink-0 text-[var(--ds-icon)]" />
                  {t("settings:orchestrator.trigger")}
                </span>
              }
              description={
                <span className="block pl-6">{t("settings:orchestrator.trigger_desc")}</span>
              }
              control={
                <Select
                  value={draft.trigger}
                  onValueChange={(value) =>
                    patch({ trigger: value as OrchestratorConfig["trigger"] })
                  }
                >
                  <SelectTrigger className="w-60" aria-label={t("settings:orchestrator.trigger")}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="first-turn">
                      {t("settings:orchestrator.first_turn")}
                    </SelectItem>
                    <SelectItem value="always">{t("settings:orchestrator.always")}</SelectItem>
                  </SelectContent>
                </Select>
              }
            />
          </>
        ) : null}
      </SettingsRows>
    </SettingsGroup>
  );
}
