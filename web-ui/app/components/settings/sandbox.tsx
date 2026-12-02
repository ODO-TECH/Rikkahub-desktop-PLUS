// components/settings/sandbox.tsx — General › Application: system sandbox.
import * as React from "react";
import { useTranslation } from "react-i18next";
import { Loader2, RotateCcw } from "lucide-react";
import { toast } from "sonner";
import { Button } from "~/components/ui/button";
import { Notice } from "~/components/ui/notice";
import { StatusBadge } from "~/components/ui/status-badge";
import { Textarea } from "~/components/ui/textarea";
import { useAppRestart } from "~/hooks/use-app-restart";
import { isDesktopShell } from "~/lib/system-info";
import { patchSettingsLocal } from "~/lib/settings-patch";
import { loadSandboxStatus, type SandboxStatusDto } from "~/lib/sandbox-status";
import api from "~/services/api";
import type { Settings } from "~/types";
import {
  SettingsField,
  SettingsGroup,
  SettingsRow,
  SettingsRows,
  SettingsSwitchRow,
} from "~/components/settings/shared";

function SandboxResourceDetails({ status }: { status: SandboxStatusDto }) {
  const { t } = useTranslation("settings");
  const resources = status.resources;
  if (!resources) return null;
  const unlimited = t("data.sandbox_resource_unlimited");
  const available = resources.state === "enforced" || resources.state === "unlimited";
  return (
    <Notice className="mt-3">
      {available
        ? t("data.sandbox_resource_values", {
            memory: resources.memoryBytes
              ? `${Math.round(resources.memoryBytes / 1024 / 1024)} MiB`
              : unlimited,
            tasks: resources.processLimit ?? unlimited,
            cpus: resources.cpus ?? unlimited,
          })
        : t("data.sandbox_resource_unavailable")}
      <div className="mt-1">{t("data.sandbox_resource_hint")}</div>
    </Notice>
  );
}

export function SandboxSection({ settings }: { settings: Settings }) {
  const { t } = useTranslation();
  const desktopShell = isDesktopShell();
  const { restarting, restartWith } = useAppRestart();
  // ── 受限沙盒(S2b):Windows 低完整性机制才给开关;容器由挂载表决定,只给提示。──
  const [sandbox, setSandbox] = React.useState<SandboxStatusDto | null>(null);
  const [sandboxSaving, setSandboxSaving] = React.useState(false);
  React.useEffect(() => {
    void loadSandboxStatus().then(setSandbox);
  }, []);
  const sandboxOn = settings.sandboxRestricted === true;
  const saveSandbox = React.useCallback(
    async (checked: boolean): Promise<boolean> => {
      setSandboxSaving(true);
      try {
        await api.post("settings/sandbox-restricted", { sandboxRestricted: checked });
        patchSettingsLocal({ sandboxRestricted: checked });
        return true;
      } catch (error) {
        toast.error(
          error instanceof Error ? error.message : t("settings:data.sandbox_save_failed"),
        );
        return false;
      } finally {
        setSandboxSaving(false);
      }
    },
    [t],
  );
  // 开关(下次启动生效)与运行实测分开陈述:开着开关但还没重启 = 待重启;
  // 重启过但实测仍未生效 = 启动编排降级了,以 notes 的说明为准,不粉饰。
  const sandboxPending = sandboxOn !== (sandbox?.tier === "restricted");
  const sandboxBadge = sandbox?.boundaryActive
    ? t("settings:data.sandbox_badge_enforced")
    : sandbox?.measured === "unknown"
      ? t("settings:data.sandbox_badge_unknown")
      : t("settings:data.sandbox_badge_not_enforced");

  // ── 沙盒额外可写目录(全局):技能调用的外部工具目录等。启动编排阶段才标注,
  //    所以保存后要重启才生效;从列表删掉的目录会在下次启动还原为 Medium(只读)。──
  const persistedSandboxDirs = (settings.sandboxExtraWritableDirs ?? []).join("\n");
  const [sandboxDirsDraft, setSandboxDirsDraft] = React.useState(persistedSandboxDirs);
  const [sandboxDirsSaving, setSandboxDirsSaving] = React.useState(false);
  React.useEffect(() => {
    setSandboxDirsDraft(persistedSandboxDirs);
  }, [persistedSandboxDirs]);
  const saveSandboxDirs = React.useCallback(async (): Promise<boolean> => {
    const dirs = sandboxDirsDraft
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    setSandboxDirsSaving(true);
    try {
      const result = await api.post<{ dirs: string[] }>("settings/sandbox-extra-dirs", { dirs });
      patchSettingsLocal({ sandboxExtraWritableDirs: result.dirs });
      setSandboxDirsDraft(result.dirs.join("\n"));
      toast.success(t("settings:data.sandbox_extra_dirs_saved"));
      return true;
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : t("settings:data.sandbox_extra_dirs_failed"),
      );
      return false;
    } finally {
      setSandboxDirsSaving(false);
    }
  }, [sandboxDirsDraft, t]);

  return (
    <>
      {sandbox && sandbox.mechanism === "container_mounts" ? (
        <SettingsGroup
          title={t("settings:data.sandbox_title")}
          description={t("settings:data.sandbox_desc")}
        >
          <Notice className="mt-3">{t("settings:data.sandbox_container_hint")}</Notice>
          <SandboxResourceDetails status={sandbox} />
        </SettingsGroup>
      ) : null}
      {sandbox && (sandbox.configurable ?? sandbox.mechanism === "windows_integrity") ? (
        <SettingsGroup
          title={t("settings:data.sandbox_title")}
          description={t("settings:data.sandbox_desc")}
          action={
            <StatusBadge tone={sandbox.boundaryActive ? "success" : "neutral"}>
              {sandboxBadge}
            </StatusBadge>
          }
        >
          <SettingsRows className="mt-3 rounded-[var(--ds-radius-md)] border border-[var(--ds-divider)] px-4">
            <SettingsSwitchRow
              label={t("settings:data.sandbox_switch")}
              description={t("settings:data.sandbox_switch_hint")}
              checked={sandboxOn}
              disabled={sandboxSaving || restarting}
              onCheckedChange={(checked) => void saveSandbox(checked)}
            />
            <SettingsRow
              label={t("settings:data.sandbox_measured")}
              description={t("settings:data.sandbox_measured_desc")}
              control={
                <span className="text-sm text-[var(--ds-text-secondary)]">{sandboxBadge}</span>
              }
            />
          </SettingsRows>
          <SandboxResourceDetails status={sandbox} />
          {/* 沙盒例外:技能调用的外部工具目录等。声明在配置文件里,标注由下次启动的
              Medium 准备进程执行——运行中的低完整性进程无权给自己扩权。 */}
          <SettingsField
            className="mt-4"
            label={t("settings:data.sandbox_extra_dirs")}
            description={t("settings:data.sandbox_extra_dirs_desc")}
            trailing={
              <Button
                type="button"
                size="compact"
                variant="tertiary"
                disabled={sandboxDirsSaving}
                onClick={() => void saveSandboxDirs()}
              >
                {sandboxDirsSaving ? <Loader2 className="animate-spin" /> : null}
                {t("settings:data.sandbox_extra_dirs_save")}
              </Button>
            }
          >
            <Textarea
              value={sandboxDirsDraft}
              onChange={(event) => setSandboxDirsDraft(event.target.value)}
              placeholder={t("settings:data.sandbox_extra_dirs_placeholder")}
              className="field-sizing-fixed h-20 max-h-40 overflow-y-auto font-mono text-xs"
              spellCheck={false}
            />
          </SettingsField>
          {/* 后端的差异说明(探针失败原因、各目录标注结果、降级原因)——只在受限档
              且有事可说时出现,是最诚实的故障定位入口。 */}
          {sandbox.tier === "restricted" && sandbox.notes.length > 0 ? (
            <ul className="mt-3 space-y-1 text-xs text-[var(--ds-text-secondary)]">
              {sandbox.notes.map((note, index) => (
                <li key={index} className="break-all">
                  {note}
                </li>
              ))}
            </ul>
          ) : null}
          {sandboxPending ? (
            <Notice className="mt-3" tone="warning">
              {t("settings:data.sandbox_restart_pending")}
            </Notice>
          ) : null}
          {desktopShell && sandboxPending ? (
            <div className="mt-3">
              <Button
                type="button"
                variant="tertiary"
                size="compact"
                onClick={() => void restartWith(() => saveSandbox(sandboxOn))}
                disabled={sandboxSaving || restarting}
              >
                {restarting ? <Loader2 className="animate-spin" /> : <RotateCcw />}
                {t("settings:data.sandbox_restart_now")}
              </Button>
            </div>
          ) : null}
        </SettingsGroup>
      ) : null}
    </>
  );
}
