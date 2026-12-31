import * as React from "react";
import { useTranslation } from "react-i18next";
import { Check, ChevronDown, ChevronUp, Pause, Play, Plus, RefreshCw, RotateCcw, Trash2, Users } from "lucide-react";
import { Button } from "~/components/ui/button";
import { useCurrentAssistant } from "~/hooks/use-current-assistant";
import api from "~/services/api";
import type { GroupChat, GroupMember, GroupTask } from "@server/foundation/types";

export interface GroupChatBarProps {
  conversationId: string;
  group?: GroupChat | null;
}

function newTaskId(): string {
  return typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `task-${Date.now()}-${Math.random()}`;
}

export function GroupChatBar({ conversationId, group }: GroupChatBarProps) {
  const { t } = useTranslation("page");
  const { settings, assistants } = useCurrentAssistant();
  const [expanded, setExpanded] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const [tasks, setTasks] = React.useState<GroupTask[]>([]);
  const [error, setError] = React.useState<string | null>(null);

  React.useEffect(() => {
    setTasks(group?.tasks ?? []);
  }, [group?.tasks]);

  if (!group) return null;

  const memberName = (member: GroupMember): string => {
    if (member.assistantId) {
      const assistant = assistants.find((item) => item.id === member.assistantId);
      return assistant?.name || member.assistantId.slice(0, 8);
    }
    if (member.modelId) {
      for (const provider of settings?.providers ?? []) {
        const model = provider.models?.find((item) => item.id === member.modelId || item.modelId === member.modelId);
        if (model) return model.displayName || model.modelId;
      }
      return member.modelId.slice(0, 8);
    }
    return member.id.slice(0, 8);
  };

  const subs = group.members.filter((member) => member.role === "SUB");
  const activeSubs = subs.filter((member) => member.enabled && !member.paused);
  const failedTasks = (group.tasks ?? []).filter((task) => task.failed);
  const phaseKey = `group_chat.phase_${group.phase}`;
  const phaseLabel = t(phaseKey, { defaultValue: group.phase });

  const runAction = async (action: () => Promise<unknown>) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const cleanTasks = () => tasks.map((task) => ({
    id: task.id,
    agentId: task.agentId,
    task: task.task,
    extraRequirement: task.extraRequirement ?? "",
    skipped: Boolean(task.skipped),
    failed: Boolean(task.failed),
    reasoningLevel: task.reasoningLevel ?? null,
  }));

  const handleConfirm = () => runAction(() => api.post(`conversations/${conversationId}/group/confirm`, { tasks: cleanTasks() }));
  const handleRetry = () => runAction(() => api.post(`conversations/${conversationId}/group/retry`));
  const handleSaveTasks = () => runAction(() => api.post(`conversations/${conversationId}/group/tasks`, { tasks: cleanTasks() }));
  const handleRunTasks = () => runAction(() => api.post(`conversations/${conversationId}/group/tasks/run`));
  const handleClear = () => runAction(() => api.post(`conversations/${conversationId}/group/clear`));
  const handlePlan = () => runAction(() => api.post(`conversations/${conversationId}/messages`, { parts: [{ type: "text", text: "/plan" }] }));
  const handleTogglePause = (member: GroupMember) => runAction(() => api.post(`conversations/${conversationId}/group/${member.paused ? "resume" : "pause"}`, { agentId: member.id }));

  const addTask = () => {
    const firstSub = activeSubs[0] ?? subs[0];
    if (!firstSub) return;
    setTasks((prev) => [...prev, {
      id: newTaskId(),
      agentId: firstSub.id,
      task: "",
      extraRequirement: "",
      skipped: false,
      failed: false,
      reasoningLevel: null,
    }]);
    setExpanded(true);
  };

  const updateTask = (id: string, patch: Partial<GroupTask>) => {
    setTasks((prev) => prev.map((task) => (task.id === id ? { ...task, ...patch } : task)));
  };

  const moveTask = (index: number, delta: number) => {
    setTasks((prev) => {
      const target = index + delta;
      if (target < 0 || target >= prev.length) return prev;
      const next = [...prev];
      const [item] = next.splice(index, 1);
      next.splice(target, 0, item);
      return next;
    });
  };

  return (
    <div className="mx-2 mb-1 rounded-xl border bg-card/60 px-3 py-2 text-xs">
      <div className="flex flex-wrap items-center gap-2">
        <Users className="size-4 shrink-0 text-muted-foreground" />
        <span className="font-medium">{t("group_chat.title", { defaultValue: "群聊" })}</span>
        <span className="rounded-full bg-muted px-2 py-0.5 text-[11px] font-medium">{phaseLabel}</span>
        <span className="text-muted-foreground">
          {t("group_chat.sub_summary", { defaultValue: "子 Agent {{active}}/{{total}}", active: activeSubs.length, total: subs.length })}
        </span>
        <div className="ml-auto flex flex-wrap items-center gap-1">
          {group.phase === "planning" || group.phase === "executing" ? (
            <RefreshCw className="size-4 animate-spin text-muted-foreground" />
          ) : null}
          {group.phase === "awaiting_plan" ? (
            <Button size="sm" className="h-7 px-2 text-xs" onClick={() => void handleConfirm()} disabled={busy}>
              <Check className="size-3.5" />
              {t("group_chat.confirm_plan", { defaultValue: "确认规划" })}
            </Button>
          ) : null}
          {failedTasks.length > 0 && group.phase === "idle" ? (
            <Button size="sm" variant="outline" className="h-7 px-2 text-xs" onClick={() => void handleRetry()} disabled={busy}>
              <RotateCcw className="size-3.5" />
              {t("group_chat.retry_failed", { defaultValue: "重试失败任务" })}
            </Button>
          ) : null}
          {group.phase === "idle" ? (
            <Button size="sm" variant="outline" className="h-7 px-2 text-xs" onClick={() => void handlePlan()} disabled={busy}>
              <Play className="size-3.5" />
              {t("group_chat.replan", { defaultValue: "重新规划" })}
            </Button>
          ) : null}
          <Button size="sm" variant="ghost" className="h-7 px-2 text-xs" onClick={() => setExpanded((value) => !value)}>
            {expanded ? <ChevronUp className="size-3.5" /> : <ChevronDown className="size-3.5" />}
            {t("group_chat.tasks", { defaultValue: "任务" })}
            {(group.tasks?.length ?? 0) > 0 ? ` (${group.tasks.length})` : ""}
          </Button>
        </div>
      </div>

      {expanded ? (
        <div className="mt-2 space-y-2 border-t pt-2">
          <div className="flex flex-wrap items-center gap-1.5">
            {group.members.map((member) => (
              <div key={member.id} className="flex items-center gap-1 rounded-full border bg-background/70 px-2 py-0.5">
                <span className="text-[11px]">
                  {member.role === "MAIN" ? t("group_chat.role_main", { defaultValue: "主 Agent" }) : member.role === "REVIEWER" ? t("group_chat.role_reviewer", { defaultValue: "审查 Agent" }) : t("group_chat.role_sub", { defaultValue: "子 Agent" })}
                </span>
                <span className="max-w-[140px] truncate text-[11px] font-medium">{memberName(member)}</span>
                {member.role === "SUB" ? (
                  <Button
                    size="icon"
                    variant="ghost"
                    className="size-5"
                    onClick={() => void handleTogglePause(member)}
                    disabled={busy}
                    title={member.paused ? t("group_chat.resume", { defaultValue: "恢复" }) : t("group_chat.pause", { defaultValue: "暂停" })}
                  >
                    {member.paused ? <Play className="size-3" /> : <Pause className="size-3" />}
                  </Button>
                ) : null}
              </div>
            ))}
          </div>

          <div className="space-y-1.5">
            {tasks.length === 0 ? (
              <div className="text-muted-foreground">
                {t("group_chat.no_tasks", { defaultValue: "暂无任务" })}
              </div>
            ) : null}
            {tasks.map((task, index) => (
              <div key={task.id} className="flex items-start gap-1.5 rounded-lg border bg-background/60 p-1.5">
                <div className="flex flex-col">
                  <Button size="icon" variant="ghost" className="size-5" onClick={() => moveTask(index, -1)} disabled={index === 0}>
                    <ChevronUp className="size-3" />
                  </Button>
                  <Button size="icon" variant="ghost" className="size-5" onClick={() => moveTask(index, 1)} disabled={index === tasks.length - 1}>
                    <ChevronDown className="size-3" />
                  </Button>
                </div>
                <select
                  className="h-7 max-w-[120px] rounded border border-input bg-background px-1 text-[11px]"
                  value={task.agentId}
                  onChange={(event) => updateTask(task.id, { agentId: event.target.value })}
                >
                  {subs.map((member) => (
                    <option key={member.id} value={member.id}>{memberName(member)}</option>
                  ))}
                </select>
                <div className="min-w-0 flex-1 space-y-1">
                  <textarea
                    className="min-h-7 w-full resize-y rounded border border-input bg-background px-1.5 py-1 text-[11px]"
                    rows={2}
                    value={task.task}
                    onChange={(event) => updateTask(task.id, { task: event.target.value })}
                    placeholder={t("group_chat.task_placeholder", { defaultValue: "任务内容" })}
                  />
                  <input
                    className="h-7 w-full rounded border border-input bg-background px-1.5 text-[11px]"
                    value={task.extraRequirement ?? ""}
                    onChange={(event) => updateTask(task.id, { extraRequirement: event.target.value })}
                    placeholder={t("group_chat.extra_placeholder", { defaultValue: "额外要求（可选）" })}
                  />
                </div>
                <label className="flex items-center gap-1 text-[11px] text-muted-foreground">
                  <input
                    type="checkbox"
                    checked={task.skipped}
                    onChange={(event) => updateTask(task.id, { skipped: event.target.checked })}
                  />
                  {t("group_chat.skip", { defaultValue: "跳过" })}
                </label>
                <Button
                  size="icon"
                  variant="ghost"
                  className="size-6"
                  onClick={() => setTasks((prev) => prev.filter((item) => item.id !== task.id))}
                >
                  <Trash2 className="size-3.5" />
                </Button>
              </div>
            ))}
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <Button size="sm" variant="outline" className="h-7 px-2 text-xs" onClick={addTask} disabled={subs.length === 0}>
              <Plus className="size-3.5" />
              {t("group_chat.add_task", { defaultValue: "添加任务" })}
            </Button>
            <Button size="sm" variant="outline" className="h-7 px-2 text-xs" onClick={() => void handleSaveTasks()} disabled={busy}>
              {t("group_chat.save_tasks", { defaultValue: "保存任务" })}
            </Button>
            <Button size="sm" variant="outline" className="h-7 px-2 text-xs" onClick={() => void handleRunTasks()} disabled={busy || tasks.length === 0}>
              <Play className="size-3.5" />
              {t("group_chat.run_tasks", { defaultValue: "执行任务" })}
            </Button>
            <Button size="sm" variant="ghost" className="h-7 px-2 text-xs text-destructive" onClick={() => void handleClear()} disabled={busy}>
              {t("group_chat.clear_plan", { defaultValue: "清除规划" })}
            </Button>
          </div>
          {error ? <div className="text-destructive">{error}</div> : null}
        </div>
      ) : null}
    </div>
  );
}
