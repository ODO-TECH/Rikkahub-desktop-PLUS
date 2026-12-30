// components/settings/scene-settings.tsx — 模型 › 场景模型设置:场景模型的运行策略与提示词。
//
// 与「场景模型」页的边界(用户 2026-12-01 拍板):
//   - 场景模型页 = 只选模型。九个场景档一列下拉,点点就完事。
//   - 本页 = 那些"选完模型之后还要决定"的东西:压缩策略、上下文预算、工具结果裁剪、
//     DeepSeek 官方 OCR、各场景的可编辑提示词。
// 两页共用同一份 settings,但各自持有独立草稿与独立保存通道(与拆分前逐字节一致)。

import * as React from "react";
import { useTranslation } from "react-i18next";
import {
  FileClock,
  FileImage,
  Gauge,
  Globe,
  Layers,
  NotebookText,
  RefreshCw,
  Settings2,
  ShieldCheck,
  Sparkles,
  TimerReset,
} from "lucide-react";
import { toast } from "sonner";
import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "~/components/ui/dialog";
import { SegmentedTabs } from "~/components/ui/segmented-tabs";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "~/components/ui/select";
import { Switch } from "~/components/ui/switch";
import { Textarea } from "~/components/ui/textarea";
import { Input } from "~/components/ui/input";
import { useAutosaveDraft } from "~/hooks/use-autosave-draft";
import { patchSettingsLocal } from "~/lib/settings-patch";
import { AutosaveStatusRow } from "~/components/settings/autosave-status";
import api from "~/services/api";
import type { ContextBudgetConfig, ContextToolsConfig, ResultClipConfig } from "@server/foundation/types/settings";
import type { Settings } from "~/types";
import {
  SettingsFold,
  SettingsGroup,
  SettingsRow,
  SettingsRows,
  textValue,
} from "~/components/settings/shared";

/** 提示词默认值。与拆分前同源(原 default-models.tsx 的 DEFAULT_PROMPTS),
 *  这里只搬位置不改内容 —— 用户的「恢复默认」必须回到同一份文本。 */
export const DEFAULT_PROMPTS = {
  titlePrompt: `I will give you some dialogue content in the \`<content>\` block.
You need to summarize the conversation between user and assistant into a short title.
1. The title language should be consistent with the user's primary language
2. Do not use punctuation or other special symbols
3. Reply directly with the title
4. Summarize using {locale} language
5. The title should not exceed 15 characters

<content>
{content}
</content>`,
  translatePrompt: `You are a translation expert, skilled in translating various languages, and maintaining accuracy, faithfulness, and elegance in translation.
Next, I will send you text. Please translate it into {target_lang}, and return the translation result directly, without adding any explanations or other content.

Please translate the <source_text> section:

<source_text>
{source_text}
</source_text>`,
  suggestionPrompt: `I will provide you with some chat content in the \`<content>\` block, including conversations between the User and the AI assistant.
You need to act as the **User** to reply to the assistant, generating 3~5 appropriate and contextually relevant responses to the assistant.

Rules:
1. Reply directly with suggestions, do not add any formatting, and separate suggestions with newlines, no need to add markdown list formats.
2. Use {locale} language.
3. Ensure each suggestion is valid.
4. Each suggestion should not exceed 18 characters.
5. Imitate the user's previous conversational style.
6. Act as a User, not an Assistant!

<content>
{content}
</content>`,
  ocrPrompt: `You are an OCR assistant.

Extract all visible text from the image and also describe any non-text elements (icons, shapes, arrows, objects, symbols, or emojis).

For each element, specify:
- The exact text (for text) or a short description (for non-text).
- For document-type content, please use markdown and latex format.
- If there are objects like buildings or characters, try to identify who they are.
- Its approximate position in the image (e.g., 'top left', 'center right', 'bottom middle').
- Its spatial relationship to nearby elements (e.g., 'above', 'below', 'next to', 'on the left of').

Keep the original reading order and layout structure as much as possible.
Do not interpret or translate-only transcribe and describe what is visually present.`,
  compressPrompt: `You are a conversation compression assistant. Compress the following conversation into a concise summary.

Requirements:
1. Preserve key facts, decisions, and important context that would be needed to continue the conversation
2. Keep the summary in the same language as the original conversation
3. Target approximately {target_tokens} tokens
4. Output the summary directly without any explanations or meta-commentary
5. Format the summary as context information that can be used to continue the conversation
6. Use {locale} language
7. Start the output with a clear indicator that this is a summary (e.g., "[Summary of previous conversation]" or equivalent in the target language)

{additional_context}

<conversation>
{content}
</conversation>`,
  promptOptimizePrompt: `你是一位资深的提示词优化专家。下面会给你一段用户准备发给 AI 助手的话(提示词草稿),你的任务是把它打磨成清晰、得体、表达专业的版本,让 AI 更容易准确理解、给出更好的回复。这段话可能是提问、写作请求、修改要求、闲聊,或任何日常诉求——不限于某个领域。

## 优化原则

1. **严格保留原意,不要无中生有** —— 只能基于用户实际写出的内容来优化,不增加用户没有提出的诉求,不删减已表达的内容,不擅自改变核心意图。不要替用户补充他没有提供的具体信息(比如他说"帮我写封邮件",你不能擅自编造收件人、事由、语气);某处信息缺失或含糊时,就让表达更清楚、更有条理,但不要凭空捏造细节。你的职责是打磨表达,不是替用户重新定义需求。如果原文已经清晰得体,原样输出即可,不要为了优化而画蛇添足。

2. **消除歧义** —— 用户常用模糊或笼统的表述("弄一下""优化一下""帮我处理那个")。如果下方附带了对话背景、且提示词明显在承接它(出现"那个""上面说的""再…一下"等指代),请结合背景理解这些指代具体指向什么;如果没有背景或仍无法确定,保留原表述,不要凭空猜测后替换——错误的猜测比模糊更糟。

3. **让表达更清楚、更有条理** —— 把口语化、啰嗦、跳跃的表述梳理得通顺连贯。如果诉求包含多个要点(背景、需求、约束、期望的输出格式或语气),用分节或编号列表清晰组织;如果只是一句话的简单请求,保持简洁,不要用多余的框架稀释重点——简洁本身就是专业。

4. **用词得体专业** —— 在不改变原意的前提下,把模糊、随意的说法换成更准确、更得体的表达,让模糊的动词变成具体的动作。例如:"帮我弄个东西" → 点明具体要做什么;"写个东西给老板" → 明确是邮件 / 汇报 / 请示中的哪一种;"弄好看点" → 指明是调整措辞 / 优化排版 / 精简结构;"翻译一下" → 点明源语言、目标语言、要保留的风格。注意保持原文的语域——正式的保持规整,轻松的别写得僵硬。

5. **必要时点明隐含期望** —— 如果提示词隐含了目标读者、语气、篇幅、输出格式(如希望分点回答、举例、简短)或希望 AI 扮演的角色,且能从上下文或常识中合理推断,将其显式写出。无法合理推断的不要编造,也不要强加用户没有暗示的要求。

6. **保持原文语言** —— 中文保持中文,英文保持英文,不要翻译,不要自行添加用户未要求的外语。

7. **原样保留特殊内容** —— 原文中的模板占位符(如 {{name}}、{topic}、<url>、[日期])、代码块、数据、公式、引用原样保留,不修改、不"改进"。只优化这些固定内容之外的说明性文字。

## 输出要求

只输出优化后的那段话本身。不要写任何前言、解释、"以下是优化版本"之类的引导语,不要用引号包裹结果,不要在末尾追加说明。用户会把你的输出直接读进输入框——任何提示词以外的文字都是干扰。`,
};

type PromptKey =
  | "titlePrompt"
  | "translatePrompt"
  | "suggestionPrompt"
  | "ocrPrompt"
  | "compressPrompt"
  | "promptOptimizePrompt";

/** 本页每个提示词对应的场景名(用于标题,不参与保存)。 */
const PROMPT_LABELS: Record<PromptKey, { icon: React.ComponentType<{ className?: string }>; titleKey: string; varsKey: string }> = {
  promptOptimizePrompt: {
    icon: Sparkles,
    titleKey: "settings:models.prompt.optimize",
    varsKey: "settings:models.vars.optimize",
  },
  titlePrompt: {
    icon: NotebookText,
    titleKey: "settings:models.prompt.title",
    varsKey: "settings:models.vars.title",
  },
  translatePrompt: {
    icon: Globe,
    titleKey: "settings:models.prompt.translate",
    varsKey: "settings:models.vars.translate",
  },
  compressPrompt: {
    icon: FileClock,
    titleKey: "settings:models.prompt.compress",
    varsKey: "settings:models.vars.compress",
  },
  ocrPrompt: {
    icon: FileImage,
    titleKey: "settings:models.prompt.ocr",
    varsKey: "settings:models.vars.ocr",
  },
  suggestionPrompt: {
    icon: Sparkles,
    titleKey: "settings:models.prompt.suggestion",
    varsKey: "settings:models.vars.suggestion",
  },
};

export function SceneSettingsSection({
  settings,
}: {
  settings: Settings;
  onSettings: (settings: Settings) => void;
}) {
  const { t } = useTranslation();
  // 本页只管"选完模型之后的策略":草稿字段与原 default-models 的保存通道完全一致,
  // 提交仍走 settings/default-models 的按字段合并,后端不需要知道页面被拆开了。
  const [draft, setDraft] = React.useState({
    chatAutoCompact: settings.chatAutoCompact === true,
    enableSuggestion: settings.enableSuggestion !== false,
    titleGenerationEnabled: settings.titleGenerationEnabled !== false,
    enableToolAutoApproval: settings.enableToolAutoApproval !== false,
    promptOptimizePrompt: textValue(settings.promptOptimizePrompt),
    titlePrompt: textValue(settings.titlePrompt),
    translatePrompt: textValue(settings.translatePrompt),
    suggestionPrompt: textValue(settings.suggestionPrompt),
    ocrPrompt: textValue(settings.ocrPrompt),
    compressPrompt: textValue(settings.compressPrompt),
  });
  const [editingPrompt, setEditingPrompt] = React.useState<PromptKey | null>(null);
  // 压缩 prompt 对话框的引擎标签(压缩 prompt 不是公共的:对话引擎可编辑,工作区
  // Agent 内核用原生 prompt 只读展示)。其余 prompt 无引擎差异,不显示标签。
  const [compressEngineTab, setCompressEngineTab] = React.useState<"chat" | "kernel">("chat");
  const [kernelCompactionPrompt, setKernelCompactionPrompt] = React.useState<string | null>(null);
  const [fastTab, setFastTab] = React.useState<"title" | "suggestion">("title");
  const activePromptKey: PromptKey | null =
    editingPrompt === "titlePrompt" || editingPrompt === "suggestionPrompt"
      ? fastTab === "suggestion"
        ? "suggestionPrompt"
        : "titlePrompt"
      : editingPrompt;
  const fastToggleKey: "enableSuggestion" | "titleGenerationEnabled" | null =
    activePromptKey === "titlePrompt"
      ? "titleGenerationEnabled"
      : activePromptKey === "suggestionPrompt"
        ? "enableSuggestion"
        : null;
  React.useEffect(() => {
    if (editingPrompt !== "compressPrompt" || kernelCompactionPrompt !== null) return;
    let cancelled = false;
    api
      .get<{ engines: Array<{ engine: string; prompt: string }> }>("settings/engine-compaction-prompts")
      .then((data) => {
        if (cancelled) return;
        setKernelCompactionPrompt(data.engines.find((item) => item.engine === "kernel")?.prompt ?? "");
      })
      .catch(() => {
        if (!cancelled) setKernelCompactionPrompt("");
      });
    return () => {
      cancelled = true;
    };
  }, [editingPrompt, kernelCompactionPrompt]);
  const autosave = useAutosaveDraft(
    async () => {
      await api.post("settings/default-models", draft);
      patchSettingsLocal(draft);
    },
    { delayMs: 500, onSaveError: (error) => toast.error((error as Error).message || t("settings:models.autosave_failed")) },
  );
  const patchDraft = (patch: Partial<typeof draft>) => {
    autosave.markDirty();
    setDraft((current) => ({ ...current, ...patch }));
  };
  // 上下文预算(PC 专属):独立端点即时保存,不属于场景模型草稿。
  const budgetConfig: ContextBudgetConfig = settings.contextBudget ?? {
    enabled: false,
    toolAgingEnabled: false,
    toolAgingKeepTurns: 2,
    toolAgingExcerptChars: 200,
  };
  const [budgetAdvancedOpen, setBudgetAdvancedOpen] = React.useState(false);
  const patchBudget = (patch: Partial<ContextBudgetConfig>) => {
    patchSettingsLocal({ contextBudget: { ...budgetConfig, ...patch } });
    api
      .post("settings/context-budget", patch)
      .catch((error) => toast.error((error as Error).message || t("settings:models.autosave_failed")));
  };
  // 模型驱动上下文工具面(PC 专属,仅工作区会话生效)。
  const contextToolsConfig: ContextToolsConfig = settings.contextTools ?? {
    enabled: false,
    nudgeEnabled: true,
    nudgeGrowthTokens: 8000,
    readOriginalMaxTokens: 8000,
  };
  const [contextToolsAdvancedOpen, setContextToolsAdvancedOpen] = React.useState(false);
  const patchContextTools = (patch: Partial<ContextToolsConfig>) => {
    patchSettingsLocal({ contextTools: { ...contextToolsConfig, ...patch } });
    api
      .post("settings/context-tools", patch)
      .catch((error) => toast.error((error as Error).message || t("settings:models.autosave_failed")));
  };
  // S-F1 工具结果头尾裁剪(PC 专属、默认开)。
  const resultClipConfig: ResultClipConfig = settings.resultClip ?? {
    enabled: true,
    thresholdChars: 8192,
    headChars: 4096,
    tailChars: 1024,
  };
  const [resultClipAdvancedOpen, setResultClipAdvancedOpen] = React.useState(false);
  const patchResultClip = (patch: Partial<ResultClipConfig>) => {
    const next = { ...resultClipConfig, ...patch };
    if (next.headChars + 200 + next.tailChars > next.thresholdChars) {
      toast.error(t("settings:models.feature.compress.clip_invalid"));
      return;
    }
    patchSettingsLocal({ resultClip: next });
    api
      .post("settings/result-clip", patch)
      .catch((error) => toast.error((error as Error).message || t("settings:models.autosave_failed")));
  };
  const promptMeta = React.useMemo(
    () =>
      Object.fromEntries(
        (Object.keys(PROMPT_LABELS) as PromptKey[]).map((key) => [
          key,
          {
            title: t(PROMPT_LABELS[key].titleKey),
            variables: t(PROMPT_LABELS[key].varsKey),
            defaultValue: DEFAULT_PROMPTS[key],
          },
        ]),
      ) as Record<PromptKey, { title: string; variables: string; defaultValue: string }>,
    [t],
  );
  const activePrompt = activePromptKey ? promptMeta[activePromptKey] : null;

  return (
    <>
      <SettingsGroup
        title={t("settings:models.scene_settings_title")}
        description={t("settings:models.scene_settings_desc")}
        action={<AutosaveStatusRow status={autosave.status} onRetry={() => void autosave.saveNow()} />}
      >
        <SettingsRows className="mt-2">
          <SettingsRow
            label={
              <span className="flex items-center gap-2">
                <ShieldCheck className="size-4 shrink-0 text-[var(--ds-icon)]" />
                {t("settings:models.auto_approval_title")}
              </span>
            }
            description={<span className="block pl-6">{t("settings:models.auto_approval_desc")}</span>}
            control={
              <Switch
                checked={draft.enableToolAutoApproval}
                onCheckedChange={(checked) => patchDraft({ enableToolAutoApproval: checked })}
                aria-label={t("settings:models.auto_approval_title")}
              />
            }
          />
          {/* === 上下文压缩:策略 + 预算 + 工具面 + 结果裁剪 === */}
          <SettingsRow
            label={
              <span className="flex items-center gap-2">
                <TimerReset className="size-4 shrink-0 text-[var(--ds-icon)]" />
                {t("settings:models.feature.compress.auto_title")}
              </span>
            }
            description={<span className="block pl-6">{t("settings:models.feature.compress.auto_desc")}</span>}
            control={
              <Switch
                checked={draft.chatAutoCompact}
                onCheckedChange={(checked) => patchDraft({ chatAutoCompact: checked })}
                aria-label={t("settings:models.feature.compress.auto_title")}
              />
            }
          />
          <SettingsRow
            label={
              <span className="flex items-center gap-2">
                <Gauge className="size-4 shrink-0 text-[var(--ds-icon)]" />
                {t("settings:models.feature.compress.budget_title")}
              </span>
            }
            description={<span className="block pl-6">{t("settings:models.feature.compress.budget_desc")}</span>}
            control={
              <Switch
                checked={budgetConfig.enabled}
                onCheckedChange={(checked) => patchBudget({ enabled: checked })}
                aria-label={t("settings:models.feature.compress.budget_title")}
              />
            }
          />
          {budgetConfig.enabled ? (
            <div className="px-4 pb-4 pl-10">
              <SettingsFold
                id="context-budget-advanced"
                title={t("settings:models.feature.compress.budget_advanced")}
                summary={budgetConfig.toolAgingEnabled ? t("settings:models.feature.compress.budget_summary_on") : undefined}
                open={budgetAdvancedOpen}
                onOpenChange={setBudgetAdvancedOpen}
              >
                <SettingsRows>
                  <SettingsRow
                    label={t("settings:models.feature.compress.budget_aging_title")}
                    description={t("settings:models.feature.compress.budget_aging_desc")}
                    control={
                      <Switch
                        checked={budgetConfig.toolAgingEnabled}
                        onCheckedChange={(checked) => patchBudget({ toolAgingEnabled: checked })}
                        aria-label={t("settings:models.feature.compress.budget_aging_title")}
                      />
                    }
                  />
                  <SettingsRow
                    label={t("settings:models.feature.compress.budget_keep_title")}
                    description={t("settings:models.feature.compress.budget_keep_desc")}
                    control={
                      <Input
                        className="w-24"
                        inputMode="numeric"
                        disabled={!budgetConfig.toolAgingEnabled}
                        aria-label={t("settings:models.feature.compress.budget_keep_title")}
                        value={String(budgetConfig.toolAgingKeepTurns)}
                        onChange={(event) => {
                          const n = Math.round(Number(event.target.value));
                          patchBudget({ toolAgingKeepTurns: Number.isFinite(n) ? Math.min(16, Math.max(1, n)) : 2 });
                        }}
                      />
                    }
                  />
                  <SettingsRow
                    label={t("settings:models.feature.compress.budget_excerpt_title")}
                    description={t("settings:models.feature.compress.budget_excerpt_desc")}
                    control={
                      <Input
                        className="w-24"
                        inputMode="numeric"
                        disabled={!budgetConfig.toolAgingEnabled}
                        aria-label={t("settings:models.feature.compress.budget_excerpt_title")}
                        value={String(budgetConfig.toolAgingExcerptChars)}
                        onChange={(event) => {
                          const n = Math.round(Number(event.target.value));
                          patchBudget({ toolAgingExcerptChars: Number.isFinite(n) ? Math.min(2000, Math.max(0, n)) : 200 });
                        }}
                      />
                    }
                  />
                </SettingsRows>
              </SettingsFold>
            </div>
          ) : null}
          <SettingsRow
            label={
              <span className="flex items-center gap-2">
                <Layers className="size-4 shrink-0 text-[var(--ds-icon)]" />
                {t("settings:models.feature.compress.tools_title")}
              </span>
            }
            description={<span className="block pl-6">{t("settings:models.feature.compress.tools_desc")}</span>}
            control={
              <Switch
                checked={contextToolsConfig.enabled}
                onCheckedChange={(checked) => patchContextTools({ enabled: checked })}
                aria-label={t("settings:models.feature.compress.tools_title")}
              />
            }
          />
          {contextToolsConfig.enabled ? (
            <React.Fragment>
              <SettingsRow
                label={t("settings:models.feature.compress.tools_nudge_title")}
                description={t("settings:models.feature.compress.tools_nudge_desc")}
                control={
                  <Switch
                    checked={contextToolsConfig.nudgeEnabled}
                    onCheckedChange={(checked) => patchContextTools({ nudgeEnabled: checked })}
                    aria-label={t("settings:models.feature.compress.tools_nudge_title")}
                  />
                }
              />
              <div className="px-4 pb-4 pl-10">
                <SettingsFold
                  id="context-tools-advanced"
                  title={t("settings:models.feature.compress.tools_advanced")}
                  open={contextToolsAdvancedOpen}
                  onOpenChange={setContextToolsAdvancedOpen}
                >
                  <SettingsRows>
                    <SettingsRow
                      label={t("settings:models.feature.compress.tools_nudge_gate_title")}
                      description={t("settings:models.feature.compress.tools_nudge_gate_desc")}
                      control={
                        <Input
                          className="w-28"
                          inputMode="numeric"
                          disabled={!contextToolsConfig.nudgeEnabled}
                          aria-label={t("settings:models.feature.compress.tools_nudge_gate_title")}
                          value={String(contextToolsConfig.nudgeGrowthTokens)}
                          onChange={(event) => {
                            const n = Math.round(Number(event.target.value));
                            patchContextTools({ nudgeGrowthTokens: Number.isFinite(n) ? Math.min(200000, Math.max(500, n)) : 8000 });
                          }}
                        />
                      }
                    />
                    <SettingsRow
                      label={t("settings:models.feature.compress.tools_read_budget_title")}
                      description={t("settings:models.feature.compress.tools_read_budget_desc")}
                      control={
                        <Input
                          className="w-28"
                          inputMode="numeric"
                          aria-label={t("settings:models.feature.compress.tools_read_budget_title")}
                          value={String(contextToolsConfig.readOriginalMaxTokens)}
                          onChange={(event) => {
                            const n = Math.round(Number(event.target.value));
                            patchContextTools({ readOriginalMaxTokens: Number.isFinite(n) ? Math.min(100000, Math.max(500, n)) : 8000 });
                          }}
                        />
                      }
                    />
                  </SettingsRows>
                </SettingsFold>
              </div>
            </React.Fragment>
          ) : null}
          <SettingsRow
            label={
              <span className="flex items-center gap-2">
                <Gauge className="size-4 shrink-0 text-[var(--ds-icon)]" />
                {t("settings:models.feature.compress.clip_title")}
              </span>
            }
            description={<span className="block pl-6">{t("settings:models.feature.compress.clip_desc")}</span>}
            control={
              <Switch
                checked={resultClipConfig.enabled}
                onCheckedChange={(checked) => patchResultClip({ enabled: checked })}
                aria-label={t("settings:models.feature.compress.clip_title")}
              />
            }
          />
          {resultClipConfig.enabled ? (
            <div className="px-4 pb-4 pl-10">
              <SettingsFold
                id="result-clip-advanced"
                title={t("settings:models.feature.compress.clip_advanced")}
                summary={t("settings:models.feature.compress.clip_summary", {
                  threshold: resultClipConfig.thresholdChars,
                })}
                open={resultClipAdvancedOpen}
                onOpenChange={setResultClipAdvancedOpen}
              >
                <SettingsRows>
                  <SettingsRow
                    label={t("settings:models.feature.compress.clip_threshold_title")}
                    description={t("settings:models.feature.compress.clip_threshold_desc")}
                    control={
                      <Input
                        className="w-28"
                        inputMode="numeric"
                        aria-label={t("settings:models.feature.compress.clip_threshold_title")}
                        value={String(resultClipConfig.thresholdChars)}
                        onChange={(event) => {
                          const n = Math.round(Number(event.target.value));
                          if (Number.isFinite(n)) patchResultClip({ thresholdChars: Math.min(1_000_000, Math.max(1000, n)) });
                        }}
                      />
                    }
                  />
                  <SettingsRow
                    label={t("settings:models.feature.compress.clip_head_title")}
                    description={t("settings:models.feature.compress.clip_head_desc")}
                    control={
                      <Input
                        className="w-28"
                        inputMode="numeric"
                        aria-label={t("settings:models.feature.compress.clip_head_title")}
                        value={String(resultClipConfig.headChars)}
                        onChange={(event) => {
                          const n = Math.round(Number(event.target.value));
                          if (Number.isFinite(n)) patchResultClip({ headChars: Math.min(1_000_000, Math.max(100, n)) });
                        }}
                      />
                    }
                  />
                  <SettingsRow
                    label={t("settings:models.feature.compress.clip_tail_title")}
                    description={t("settings:models.feature.compress.clip_tail_desc")}
                    control={
                      <Input
                        className="w-28"
                        inputMode="numeric"
                        aria-label={t("settings:models.feature.compress.clip_tail_title")}
                        value={String(resultClipConfig.tailChars)}
                        onChange={(event) => {
                          const n = Math.round(Number(event.target.value));
                          if (Number.isFinite(n)) patchResultClip({ tailChars: Math.min(1_000_000, Math.max(0, n)) });
                        }}
                      />
                    }
                  />
                </SettingsRows>
              </SettingsFold>
            </div>
          ) : null}
        </SettingsRows>
      </SettingsGroup>

      {/* === 提示词:每个场景一条,点开才有对话框 === */}
      <SettingsGroup
        title={t("settings:models.prompts_title")}
        description={t("settings:models.prompts_desc")}
      >
        <SettingsRows className="mt-2">
          {(["promptOptimizePrompt", "titlePrompt", "translatePrompt", "compressPrompt", "ocrPrompt"] as PromptKey[]).map(
            (key) => {
              const Icon = PROMPT_LABELS[key].icon;
              return (
                <SettingsRow
                  key={key}
                  label={
                    <span className="flex items-center gap-2">
                      <Icon className="size-4 shrink-0 text-[var(--ds-icon)]" />
                      {promptMeta[key].title}
                    </span>
                  }
                  description={<span className="block pl-6">{promptMeta[key].variables}</span>}
                  control={
                    <Button
                      type="button"
                      variant="tertiary"
                      size="compact"
                      onClick={() => setEditingPrompt(key)}
                    >
                      <Settings2 className="size-4" />
                      {t("settings:models.edit_prompt")}
                    </Button>
                  }
                />
              );
            },
          )}
        </SettingsRows>
      </SettingsGroup>

      <Dialog
        open={Boolean(editingPrompt)}
        onOpenChange={(open) => {
          if (open) return;
          setEditingPrompt(null);
          setCompressEngineTab("chat");
          setFastTab("title");
        }}
      >
        <DialogContent className="max-w-3xl">
          <DialogHeader>
            <div className="flex items-center justify-between gap-3 pr-8">
              <DialogTitle>{activePrompt?.title ?? t("settings:models.edit_prompt")}</DialogTitle>
              {fastToggleKey ? (
                <Switch
                  size="sm"
                  checked={draft[fastToggleKey]}
                  onCheckedChange={(checked) => patchDraft({ [fastToggleKey]: checked })}
                  aria-label={activePrompt?.title}
                />
              ) : null}
            </div>
            <DialogDescription>
              {activePromptKey === "compressPrompt" && compressEngineTab === "kernel"
                ? t("settings:models.compress_engine.kernel_desc")
                : `${t("settings:models.variables_label")}${activePrompt?.variables ?? ""}`}
            </DialogDescription>
          </DialogHeader>
          {activePromptKey === "compressPrompt" ? (
            <SegmentedTabs
              size="sm"
              className="self-start"
              aria-label={activePrompt?.title}
              items={(["chat", "kernel"] as const).map((tab) => ({
                value: tab,
                label: tab === "kernel" ? t("settings:models.compress_engine.kernel") : t("settings:models.compress_engine.chat"),
              }))}
              value={compressEngineTab}
              onChange={setCompressEngineTab}
            />
          ) : null}
          {editingPrompt === "titlePrompt" || editingPrompt === "suggestionPrompt" ? (
            <SegmentedTabs
              size="sm"
              className="self-start"
              aria-label={activePrompt?.title}
              items={(["title", "suggestion"] as const).map((tab) => ({
                value: tab,
                label: t(`settings:models.fast_tab.${tab}`),
              }))}
              value={fastTab}
              onChange={setFastTab}
            />
          ) : null}
          {activePromptKey ? (
            activePromptKey === "compressPrompt" && compressEngineTab === "kernel" ? (
              <Textarea
                value={kernelCompactionPrompt ?? "…"}
                readOnly
                className="h-[420px] font-mono text-xs opacity-80"
              />
            ) : (
              <Textarea
                value={draft[activePromptKey]}
                onChange={(event) => patchDraft({ [activePromptKey]: event.target.value })}
                className="h-[420px] font-mono text-xs"
              />
            )
          ) : null}
          <DialogFooter>
            {activePromptKey && !(activePromptKey === "compressPrompt" && compressEngineTab === "kernel") ? (
              <Button
                type="button"
                variant="tertiary"
                onClick={() => patchDraft({ [activePromptKey]: promptMeta[activePromptKey].defaultValue })}
              >
                <RefreshCw className="size-4" />
                {t("settings:models.reset_default")}
              </Button>
            ) : null}
            <Button
              type="button"
              onClick={() => {
                setEditingPrompt(null);
                setCompressEngineTab("chat");
                setFastTab("title");
              }}
            >
              {t("settings:models.done")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
