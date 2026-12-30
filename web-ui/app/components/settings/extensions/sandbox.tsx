// components/settings/extensions/sandbox.tsx — 拓展 › 云沙箱
//
// 云沙箱工作区的连接配置统一在这里管理(创建 / 编辑 / 测试 / 删除);
// 容器菜单与工作区列表仍可识别已有沙箱工作区,但不再就地编辑连接参数。
import * as React from "react";
import { useTranslation } from "react-i18next";
import { Cloud, Loader2, Trash2, TriangleAlert } from "lucide-react";
import { toast } from "sonner";

import { EditorShell, type SectionProps } from "~/components/settings/extensions/common";
import {
  SettingsDetailFooter,
  SettingsDetailHeader,
  SettingsEmpty,
  SettingsField,
  SettingsGroup,
  SettingsStack,
  textValue,
} from "~/components/settings/shared";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import {
  CreateSandboxWorkspaceDialog,
  DEFAULT_SANDBOX_DRAFT,
  SandboxFields,
  sandboxDraftFromWorkspace,
  type SandboxDraft,
} from "~/components/workspace/workspace-create-dialogs";
import { extractErrorMessage } from "~/lib/error";
import api from "~/services/api";
import { confirmDialog } from "~/stores/confirm-store";
import { useWorkspaceStore } from "~/stores/workspace-store";
import type { WorkspaceDto } from "~/types";

type TestState =
  | { kind: "idle" }
  | { kind: "testing" }
  | { kind: "ok" }
  | { kind: "error"; message: string };

export function CloudSandboxSection(_props: SectionProps) {
  const { t } = useTranslation();
  const { t: tp } = useTranslation("page");
  const workspaces = useWorkspaceStore((state) => state.workspaces);
  const refresh = useWorkspaceStore((state) => state.refresh);
  React.useEffect(() => {
    void refresh();
  }, [refresh]);

  const sandboxWorkspaces = React.useMemo(
    () => workspaces.filter((workspace) => workspace.type === "sandbox"),
    [workspaces],
  );
  const items = sandboxWorkspaces as unknown as Array<Record<string, unknown>>;

  const [selectedId, setSelectedId] = React.useState("");
  const [draft, setDraft] = React.useState<SandboxDraft>({ ...DEFAULT_SANDBOX_DRAFT });
  const [name, setName] = React.useState("");
  const [saving, setSaving] = React.useState(false);
  const [deleting, setDeleting] = React.useState(false);
  const [createOpen, setCreateOpen] = React.useState(false);
  const [testState, setTestState] = React.useState<TestState>({ kind: "idle" });

  const selected = sandboxWorkspaces.find((workspace) => workspace.id === selectedId) ?? null;
  const selectedExists = selected !== null;

  React.useEffect(() => {
    if (selectedExists) return;
    setSelectedId(sandboxWorkspaces[0]?.id ?? "");
  }, [sandboxWorkspaces, selectedExists]);

  React.useEffect(() => {
    if (!selected) {
      setDraft({ ...DEFAULT_SANDBOX_DRAFT });
      setName("");
      setTestState({ kind: "idle" });
      return;
    }
    setDraft(sandboxDraftFromWorkspace(selected));
    setName(selected.name);
    setTestState({ kind: "idle" });
  }, [selected?.id, selected?.name, selected?.sandboxConfig]);

  const hasStoredKey = !!selected?.sandboxConfig;
  const ready =
    !!draft.apiUrl.trim() &&
    !!draft.domain.trim() &&
    (!!draft.apiKey.trim() || hasStoredKey) &&
    !!draft.template.trim();
  const busy = saving || deleting;

  const runTest = async () => {
    if (!selected || !ready || testState.kind === "testing" || busy) return;
    setTestState({ kind: "testing" });
    try {
      await api.post("workspaces/sandbox/verify", { sandbox: draft, workspaceId: selected.id });
      setTestState({ kind: "ok" });
      toast.success(tp("workspace.sandbox.test_ok"));
    } catch (err) {
      const message = extractErrorMessage(err, tp("workspace.sandbox.test_failed"));
      setTestState({ kind: "error", message });
      toast.error(message);
    }
  };

  const save = async () => {
    if (!selected || !ready || busy) return;
    setSaving(true);
    try {
      const trimmedName = name.trim();
      await api.patch<{ workspace: WorkspaceDto }>(`workspaces/${selected.id}`, {
        sandbox: draft,
        ...(trimmedName && trimmedName !== selected.name ? { name: trimmedName } : {}),
      });
      await refresh();
      toast.success(t("settings:sandbox.saved"));
    } catch (err) {
      toast.error(extractErrorMessage(err, t("settings:sandbox.save_failed")));
    } finally {
      setSaving(false);
    }
  };

  const remove = async () => {
    if (!selected || busy) return;
    const confirmed = await confirmDialog({
      title: t("settings:sandbox.delete_confirm", { name: selected.name || t("settings:sandbox.untitled") }),
      description: t("settings:sandbox.delete_desc"),
      danger: true,
    });
    if (!confirmed) return;
    setDeleting(true);
    try {
      await api.delete(`workspaces/${selected.id}`, { parseJson: () => ({}) });
      await refresh();
      setSelectedId("");
      toast.success(t("settings:sandbox.deleted"));
    } catch (err) {
      toast.error(extractErrorMessage(err, t("settings:sandbox.delete_failed")));
    } finally {
      setDeleting(false);
    }
  };

  return (
    <>
      <EditorShell
        items={items}
        selectedId={selectedId}
        emptyLabel={t("settings:sandbox.empty")}
        onSelect={setSelectedId}
        onCreate={() => setCreateOpen(true)}
        titleOf={(item) => textValue(item.name) || t("settings:sandbox.untitled")}
        renderItem={(item) => (
          <div className="min-w-0 text-left">
            <div className="truncate">{textValue(item.name) || t("settings:sandbox.untitled")}</div>
            <div className="truncate text-xs text-[var(--ds-text-secondary)]">{textValue(item.root)}</div>
          </div>
        )}
      >
        {selected ? (
          <SettingsStack>
            <SettingsDetailHeader
              leading={
                <div className="flex size-9 shrink-0 items-center justify-center rounded-full bg-[var(--ds-surface-100)]">
                  <Cloud className="size-4 text-[var(--ds-icon)]" strokeWidth={1.75} />
                </div>
              }
              title={selected.name || t("settings:sandbox.untitled")}
              description={t("settings:sandbox.header_desc")}
            />
            <SettingsGroup
              title={t("settings:sandbox.connection")}
              description={t("settings:sandbox.connection_desc")}
              fields
            >
              <SettingsField label={t("settings:sandbox.name")} htmlFor="sandbox-workspace-name">
                <Input
                  id="sandbox-workspace-name"
                  className="max-w-sm"
                  value={name}
                  disabled={busy}
                  placeholder={t("settings:sandbox.name_placeholder")}
                  onChange={(event) => setName(event.target.value)}
                />
              </SettingsField>
              {selected.status === "missing" ? (
                <div className="flex items-start gap-2 rounded-[var(--ds-radius-md)] bg-warning/10 px-3 py-2 text-xs text-warning">
                  <TriangleAlert className="mt-0.5 size-3.5 shrink-0" strokeWidth={2} />
                  <span>{tp("workspace.sandbox.missing_hint")}</span>
                </div>
              ) : null}
              <SandboxFields
                value={draft}
                onChange={(next) => {
                  setDraft(next);
                  if (testState.kind !== "idle") setTestState({ kind: "idle" });
                }}
                disabled={busy}
                hasStoredKey={hasStoredKey}
              />
              <SettingsField
                label={tp("workspace.sandbox.test")}
                description={t("settings:sandbox.test_hint")}
              >
                <div className="flex flex-wrap items-center gap-3">
                  <Button
                    type="button"
                    size="compact"
                    variant="tertiary"
                    disabled={!ready || busy || testState.kind === "testing"}
                    onClick={() => void runTest()}
                  >
                    {testState.kind === "testing" ? <Loader2 className="size-4 animate-spin" /> : null}
                    {testState.kind === "testing"
                      ? tp("workspace.sandbox.testing")
                      : tp("workspace.sandbox.test")}
                  </Button>
                  {testState.kind === "ok" ? (
                    <span className="text-xs text-success">{tp("workspace.sandbox.test_ok")}</span>
                  ) : null}
                  {testState.kind === "error" ? (
                    <span className="text-xs text-destructive">{testState.message}</span>
                  ) : null}
                </div>
              </SettingsField>
            </SettingsGroup>
            <SettingsDetailFooter>
              <Button
                type="button"
                size="compact"
                variant="danger"
                disabled={busy}
                onClick={() => void remove()}
              >
                {deleting ? <Loader2 className="size-4 animate-spin" /> : <Trash2 className="size-4" />}
                {t("settings:sandbox.delete")}
              </Button>
              <Button type="button" size="compact" disabled={!ready || busy} onClick={() => void save()}>
                {saving ? <Loader2 className="size-4 animate-spin" /> : null}
                {t("settings:sandbox.save")}
              </Button>
            </SettingsDetailFooter>
          </SettingsStack>
        ) : (
          <SettingsEmpty size="md">{t("settings:sandbox.empty_desc")}</SettingsEmpty>
        )}
      </EditorShell>
      <CreateSandboxWorkspaceDialog
        open={createOpen}
        onOpenChange={setCreateOpen}
        onCreated={(workspace) => setSelectedId(workspace.id)}
      />
    </>
  );
}
