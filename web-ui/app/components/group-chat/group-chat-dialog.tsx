import * as React from "react";
import { useTranslation } from "react-i18next";
import { Users, Trash2, Plus, RotateCcw, Save } from "lucide-react";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "~/components/ui/dialog";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { useCurrentAssistant } from "~/hooks/use-current-assistant";
import api from "~/services/api";
import type { GroupMember, GroupTemplate } from "@server/foundation/types";

type MemberSource = "assistant" | "model";
interface SubDraft { key: string; source: MemberSource; value: string; }
interface SubChoice { value: string; label: string; }

export interface GroupChatDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreated: (conversationId: string) => void;
}

function newKey(): string {
  return typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `sub-${Date.now()}-${Math.random()}`;
}

export function GroupChatDialog({ open, onOpenChange, onCreated }: GroupChatDialogProps) {
  const { t } = useTranslation("page");
  const { settings, assistants, currentAssistantId, currentAssistant } = useCurrentAssistant();
  const [mainSource, setMainSource] = React.useState<MemberSource>("assistant");
  const [mainValue, setMainValue] = React.useState("");
  const [reviewerSource, setReviewerSource] = React.useState<"none" | MemberSource>("none");
  const [reviewerValue, setReviewerValue] = React.useState("");
  const [subs, setSubs] = React.useState<SubDraft[]>([]);
  const [templates, setTemplates] = React.useState<GroupTemplate[]>([]);
  const [templateId, setTemplateId] = React.useState("");
  const [templateName, setTemplateName] = React.useState("");
  const [submitting, setSubmitting] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  const assistantChoices = React.useMemo<SubChoice[]>(
    () => assistants.map((a) => ({ value: a.id, label: a.name || a.id.slice(0, 8) })),
    [assistants],
  );
  const modelChoices = React.useMemo<SubChoice[]>(() => {
    const out: SubChoice[] = [];
    for (const provider of settings?.providers ?? []) {
      for (const model of provider.models ?? []) {
        out.push({ value: model.id, label: `${model.displayName || model.modelId} · ${provider.name}` });
      }
    }
    return out;
  }, [settings]);

  const loadTemplates = React.useCallback(async () => {
    try {
      const result = await api.get<{ templates: GroupTemplate[] }>("group-templates");
      setTemplates(result.templates ?? []);
    } catch {
      setTemplates([]);
    }
  }, []);

  React.useEffect(() => {
    if (!open) return;
    setError(null);
    if (!mainValue) {
      const fallback = currentAssistantId || assistants[0]?.id || "";
      setMainSource("assistant");
      setMainValue(fallback);
    }
    void loadTemplates();
  }, [open, mainValue, currentAssistantId, assistants, loadTemplates]);

  const choicesFor = (source: MemberSource) => (source === "assistant" ? assistantChoices : modelChoices);

  const applyTemplate = (template: GroupTemplate) => {
    const members = template.members ?? [];
    const main = members.find((m) => m.role === "MAIN");
    if (main) {
      if (main.assistantId) { setMainSource("assistant"); setMainValue(main.assistantId); }
      else if (main.modelId) { setMainSource("model"); setMainValue(main.modelId); }
    }
    const reviewer = members.find((m) => m.role === "REVIEWER");
    if (reviewer?.assistantId) { setReviewerSource("assistant"); setReviewerValue(reviewer.assistantId); }
    else if (reviewer?.modelId) { setReviewerSource("model"); setReviewerValue(reviewer.modelId); }
    else { setReviewerSource("none"); setReviewerValue(""); }
    setSubs(
      members
        .filter((m) => m.role === "SUB")
        .map((m) => ({
          key: newKey(),
          source: m.assistantId ? "assistant" : "model",
          value: m.assistantId || m.modelId || "",
        })),
    );
  };

  const addSub = () => {
    const source: MemberSource = assistantChoices.length > 0 ? "assistant" : "model";
    const value = choicesFor(source)[0]?.value ?? "";
    setSubs((prev) => [...prev, { key: newKey(), source, value }]);
  };

  const buildMembers = (): GroupMember[] => {
    const members: GroupMember[] = [];
    members.push({
      id: "",
      role: "MAIN",
      assistantId: mainSource === "assistant" ? mainValue || null : null,
      modelId: mainSource === "model" ? mainValue || null : null,
      enabled: true,
      paused: false,
    });
    if (reviewerSource !== "none" && reviewerValue) {
      members.push({
        id: "",
        role: "REVIEWER",
        assistantId: reviewerSource === "assistant" ? reviewerValue : null,
        modelId: reviewerSource === "model" ? reviewerValue : null,
        enabled: true,
        paused: false,
      });
    }
    for (const sub of subs) {
      if (!sub.value) continue;
      members.push({
        id: "",
        role: "SUB",
        assistantId: sub.source === "assistant" ? sub.value : null,
        modelId: sub.source === "model" ? sub.value : null,
        enabled: true,
        paused: false,
      });
    }
    return members;
  };

  const handleSubmit = async () => {
    const members = buildMembers();
    if (!members[0]?.assistantId && !members[0]?.modelId) {
      setError(t("group_chat.error_main_required", { defaultValue: "请选择主 Agent" }));
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      const response = await api.post<{ id: string }>("conversations/group", { members });
      onCreated(response.id);
      onOpenChange(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleSaveTemplate = async () => {
    const name = templateName.trim();
    if (!name) {
      setError(t("group_chat.error_template_name", { defaultValue: "请填写模板名称" }));
      return;
    }
    setError(null);
    try {
      const response = await api.post<{ template: GroupTemplate }>("group-templates", {
        name,
        members: buildMembers(),
      });
      setTemplateName("");
      setTemplates((prev) => [...prev.filter((item) => item.id !== response.template.id), response.template]);
      setTemplateId(response.template.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleDeleteTemplate = async () => {
    if (!templateId) return;
    try {
      await api.delete(`group-templates/${encodeURIComponent(templateId)}`);
      setTemplates((prev) => prev.filter((item) => item.id !== templateId));
      setTemplateId("");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const sourceSelect = (value: MemberSource, onChange: (next: MemberSource) => void) => (
    <select
      className="h-9 rounded-md border border-input bg-background px-2 text-sm"
      value={value}
      onChange={(event) => onChange(event.target.value as MemberSource)}
    >
      <option value="assistant">{t("group_chat.source_assistant", { defaultValue: "助手" })}</option>
      <option value="model">{t("group_chat.source_model", { defaultValue: "模型" })}</option>
    </select>
  );

  const memberSelect = (source: MemberSource, value: string, onChange: (next: string) => void) => (
    <select
      className="h-9 min-w-0 flex-1 rounded-md border border-input bg-background px-2 text-sm"
      value={value}
      onChange={(event) => onChange(event.target.value)}
    >
      <option value="">{t("group_chat.choose_member", { defaultValue: "选择成员" })}</option>
      {choicesFor(source).map((choice) => (
        <option key={choice.value} value={choice.value}>{choice.label}</option>
      ))}
    </select>
  );

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Users className="size-5" />
            {t("group_chat.new_title", { defaultValue: "新建群聊" })}
          </DialogTitle>
          <DialogDescription>
            {t("group_chat.new_desc", { defaultValue: "主 Agent 负责规划，审查 Agent 可选，子 Agent 负责执行任务。" })}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          {templates.length > 0 ? (
            <div className="flex items-center gap-2">
              <select
                className="h-9 min-w-0 flex-1 rounded-md border border-input bg-background px-2 text-sm"
                value={templateId}
                onChange={(event) => {
                  const id = event.target.value;
                  setTemplateId(id);
                  const template = templates.find((item) => item.id === id);
                  if (template) applyTemplate(template);
                }}
              >
                <option value="">{t("group_chat.template_placeholder", { defaultValue: "从模板载入…" })}</option>
                {templates.map((template) => (
                  <option key={template.id} value={template.id}>{template.name}</option>
                ))}
              </select>
              <Button variant="outline" size="sm" onClick={() => void handleDeleteTemplate()} disabled={!templateId}>
                <Trash2 className="size-4" />
              </Button>
            </div>
          ) : null}

          <div className="space-y-2 rounded-lg border p-3">
            <div className="text-sm font-medium">{t("group_chat.role_main", { defaultValue: "主 Agent" })}</div>
            <div className="flex gap-2">
              {sourceSelect(mainSource, (next) => {
                setMainSource(next);
                setMainValue(choicesFor(next)[0]?.value ?? "");
              })}
              {memberSelect(mainSource, mainValue, setMainValue)}
            </div>
          </div>

          <div className="space-y-2 rounded-lg border p-3">
            <div className="text-sm font-medium">{t("group_chat.role_reviewer", { defaultValue: "审查 Agent" })}</div>
            <div className="flex gap-2">
              <select
                className="h-9 rounded-md border border-input bg-background px-2 text-sm"
                value={reviewerSource}
                onChange={(event) => {
                  const next = event.target.value as "none" | MemberSource;
                  setReviewerSource(next);
                  if (next === "none") setReviewerValue("");
                  else setReviewerValue(choicesFor(next)[0]?.value ?? "");
                }}
              >
                <option value="none">{t("group_chat.reviewer_none", { defaultValue: "不启用" })}</option>
                <option value="assistant">{t("group_chat.source_assistant", { defaultValue: "助手" })}</option>
                <option value="model">{t("group_chat.source_model", { defaultValue: "模型" })}</option>
              </select>
              {reviewerSource !== "none" ? memberSelect(reviewerSource, reviewerValue, setReviewerValue) : null}
            </div>
            <div className="text-xs text-muted-foreground">
              {t("group_chat.reviewer_hint", { defaultValue: "审查查看工作规划并审批子 Agent 的工具调用。" })}
            </div>
          </div>

          <div className="space-y-2 rounded-lg border p-3">
            <div className="flex items-center justify-between">
              <div className="text-sm font-medium">{t("group_chat.role_sub", { defaultValue: "子 Agent" })}</div>
              <Button variant="outline" size="sm" onClick={addSub}>
                <Plus className="size-4" />
                {t("group_chat.add_sub", { defaultValue: "添加子 Agent" })}
              </Button>
            </div>
            {subs.length === 0 ? (
              <div className="text-xs text-muted-foreground">
                {t("group_chat.no_sub_hint", { defaultValue: "没有子 Agent 时，主 Agent 会直接完成工作。" })}
              </div>
            ) : null}
            {subs.map((sub, index) => (
              <div key={sub.key} className="flex items-center gap-2">
                {sourceSelect(sub.source, (next) => {
                  setSubs((prev) => prev.map((item) => item.key === sub.key ? { ...item, source: next, value: choicesFor(next)[0]?.value ?? "" } : item));
                })}
                {memberSelect(sub.source, sub.value, (next) => {
                  setSubs((prev) => prev.map((item) => item.key === sub.key ? { ...item, value: next } : item));
                })}
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label="remove"
                  onClick={() => setSubs((prev) => prev.filter((item) => item.key !== sub.key))}
                >
                  <Trash2 className="size-4" />
                </Button>
                {index === 0 ? null : null}
              </div>
            ))}
          </div>

          <div className="flex gap-2">
            <Input
              value={templateName}
              onChange={(event) => setTemplateName(event.target.value)}
              placeholder={t("group_chat.template_name_placeholder", { defaultValue: "模板名称" })}
            />
            <Button variant="outline" onClick={() => void handleSaveTemplate()}>
              <Save className="size-4" />
              {t("group_chat.save_template", { defaultValue: "保存模板" })}
            </Button>
          </div>
          {error ? <div className="text-sm text-destructive">{error}</div> : null}
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            {t("common:cancel", { defaultValue: "取消" })}
          </Button>
          <Button onClick={() => void handleSubmit()} disabled={submitting}>
            {submitting ? t("common:saving", { defaultValue: "保存中…" }) : t("group_chat.create", { defaultValue: "创建群聊" })}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
