// components/settings/default-models.tsx — 模型 › 场景模型:只负责给每个场景挑一个模型。
//
// 2026-12-01 用户拍板的分界:本页**只选模型**,一行一个场景,下拉选完即走。
// 所有"选完模型之后还要决定"的东西(自动压缩、上下文预算、工具结果裁剪、DeepSeek OCR、
// 各场景提示词)搬到同级的「场景模型设置」页(scene-settings.tsx)。
// 保存通道仍是同一份 settings/default-models(按字段合并),拆页不影响后端契约。

import * as React from "react";
import { useTranslation } from "react-i18next";
import {
  ArrowDownWideNarrow,
  Bot,
  Brain,
  FileClock,
  FileImage,
  Globe,
  Layers,
  NotebookText,
  ScanText,
  Sparkles,
} from "lucide-react";
import { toast } from "sonner";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { Input } from "~/components/ui/input";
import { getModelDisplayName } from "~/lib/display";
import { useAutosaveDraft } from "~/hooks/use-autosave-draft";
import { patchSettingsLocal } from "~/lib/settings-patch";
import { AutosaveStatusRow } from "~/components/settings/autosave-status";
import api from "~/services/api";
import {
  OCR_DOC_ENGINES,
  PADDLE_OCR_JOBS_URL,
  PADDLE_OCR_MODELS,
} from "@server/foundation/types/settings/ocr-config";
import {
  PasswordInput,
  SettingsGroup,
  SettingsRow,
  SettingsRows,
  textValue,
} from "~/components/settings/shared";
import { OrchestratorSettings } from "./orchestrator-settings";
import type { Settings } from "~/types";

type ModelKey =
  | "chatModelId"
  | "fastModelId"
  | "translateModeId"
  | "ocrModelId"
  | "compressModelId"
  | "promptOptimizeModelId"
  | "embeddingModelId"
  | "rerankModelId"
  | "memoryModelId";

/** OCR 引擎与各引擎凭据。与模型档同一份草稿、同一条保存通道(settings/default-models
 *  按字段合并),因为它们在 UI 上是同一个场景卡的一部分(用户 2026-12-01 拍板:合并)。 */
type OcrDraft = {
  ocrDocEngine: string;
  deepseekOcrEnabled: boolean;
  deepseekOcrApiKey: string;
  deepseekOcrPurpose: string;
  paddleOcrToken: string;
  paddleOcrModel: string;
  mineruApiKey: string;
  mineruModelVersion: string;
  mineruTimeoutSeconds: number;
};

/** 兜底档:未设置时自动跟随会话当前模型(提示词优化/翻译/上下文压缩)。快速模型是静默档
 *  (未设置=标题用首条消息文本、建议不生成),OCR 是报错档(未设置=功能不可用)。 */
const FALLBACK_MODEL_KEYS = new Set<ModelKey>([
  "promptOptimizeModelId",
  "translateModeId",
  "compressModelId",
]);

type Draft = Record<ModelKey, string> & OcrDraft;

export function DefaultModelsSection({
  settings,
}: {
  settings: Settings;
  onSettings: (settings: Settings) => void;
}) {
  const { t } = useTranslation();
  // 本页全部是宿主引擎角色(默认聊天/标题/翻译/压缩/OCR…),仅工作区的订阅供应商
  // (Claude Pro/Max,chatCapable=false)不列——宿主闸门会拒绝,选了即陷阱。
  // 同理排除嵌入/重排模型:它们只走 /embeddings、/rerank,发给 chat/completions 一定 400。
  const allModels = settings.providers.flatMap((provider) =>
    provider.enabled && provider.oauthStatus?.chatCapable !== false
      ? (provider.models ?? [])
          .filter((model) => model.type !== "EMBEDDING" && model.type !== "RERANK")
          .map((model) => ({ ...model, providerName: provider.name }))
      : [],
  );
  // 嵌入 / 重排是「按类型点名」的场景档:只列该类型且供应商已启用的模型。
  const modelsOfType = (type: "EMBEDDING" | "RERANK") =>
    settings.providers
      .filter((provider) => provider.enabled !== false)
      .flatMap((provider) =>
        (provider.models ?? [])
          .filter((model) => model.type === type)
          .map((model) => ({ ...model, providerName: provider.name })),
      );
  const embeddingModels = modelsOfType("EMBEDDING");
  const rerankModels = modelsOfType("RERANK");
  const [draft, setDraft] = React.useState<Draft>({
    chatModelId: textValue(settings.chatModelId),
    fastModelId: textValue(settings.fastModelId),
    translateModeId: textValue(settings.translateModeId),
    ocrModelId: textValue(settings.ocrModelId),
    compressModelId: textValue(settings.compressModelId),
    promptOptimizeModelId: textValue(settings.promptOptimizeModelId),
    embeddingModelId: textValue(settings.embeddingModelId),
    rerankModelId: textValue(settings.rerankModelId),
    memoryModelId: textValue(settings.memoryModelId),
    // 文档解析引擎:空串/未知值由后端归一到 "none",这里先兜住渲染期的空值。
    ocrDocEngine: textValue(settings.ocrDocEngine) || "none",
    deepseekOcrEnabled: settings.deepseekOcrEnabled === true,
    deepseekOcrApiKey: textValue(settings.deepseekOcrApiKey),
    deepseekOcrPurpose: textValue(settings.deepseekOcrPurpose) || "text_recognition",
    paddleOcrToken: textValue(settings.paddleOcrToken),
    paddleOcrModel: textValue(settings.paddleOcrModel) || "PaddleOCR-VL-1.6",
    mineruApiKey: textValue(settings.mineruApiKey),
    mineruModelVersion: textValue(settings.mineruModelVersion) || "pipeline",
    mineruTimeoutSeconds: Number(settings.mineruTimeoutSeconds ?? 600),
  });
  const autosave = useAutosaveDraft(
    async () => {
      await api.post("settings/default-models", draft);
      patchSettingsLocal(draft);
    },
    {
      delayMs: 500,
      onSaveError: (error) =>
        toast.error((error as Error).message || t("settings:models.autosave_failed")),
    },
  );
  const patchDraft = (patch: Partial<Draft>) => {
    autosave.markDirty();
    setDraft((current) => ({ ...current, ...patch }));
  };
  // 每个场景档位的候选模型集合:聊天类场景共用 allModels(已排除嵌入/重排),
  // 图像/嵌入/重排各自按能力点名。抽成函数是为了让行渲染也能拿到候选数,
  // 好在一个模型都没有时给出「去哪儿补」的提示。
  // 记忆模型走 chat/completions,后端按 type === "CHAT" 严格解析;
  // 图像模型混进来会静默降级成「记忆模型未配置」,所以这里先按 CHAT 收窄。
  const chatModels = allModels.filter((model) => String(model.type ?? "").toUpperCase() === "CHAT");
  const sceneOptions = (key: ModelKey) =>
    key === "embeddingModelId"
      ? embeddingModels
      : key === "rerankModelId"
        ? rerankModels
        : key === "memoryModelId"
          ? chatModels
          : allModels;
  const modelSelect = (key: ModelKey) => {
    const options = sceneOptions(key);
    // 「未设置」的含义按功能分三档(与后端行为一一对应,勿随意增删档位):
    //   兜底档(优化/翻译/压缩)→ 跟随主模型;静默档(快速模型)→ 标题用首条消息文本、
    //   建议不生成;报错档(OCR/图像生成)→ 功能不可用,用时提示去配置。
    const showEmptyInTrigger = FALLBACK_MODEL_KEYS.has(key);
    const emptyLabel = FALLBACK_MODEL_KEYS.has(key)
      ? t("settings:models.not_set_fallback")
      : key === "fastModelId"
        ? t("settings:models.not_set")
        : t("settings:models.not_set_disabled");
    // 当前值是否指向真实存在的模型 —— 与后端 modelExists 同口径(扫全部供应商,不限 enabled)。
    // 存在但不在候选里(供应商被停用)时补一条禁用项照实显示,否则 SelectValue 渲染空白;
    // 不存在(出厂 AUTO 哨兵 id / 模型已删除的残留 id)则归到首项,与后端"视作未配置"对齐。
    const selected = settings.providers
      .flatMap((provider) => (provider.models ?? []).map((model) => ({ model, provider })))
      .find((entry) => entry.model.id === draft[key]);
    const listed = options.some((model) => model.id === draft[key]);
    return (
      <Select
        value={selected ? draft[key] : "__none"}
        onValueChange={(value) => patchDraft({ [key]: value === "__none" ? "" : value })}
      >
        <SelectTrigger className="w-full">
          <SelectValue>
            {/* 空字符串 children 拦住 Radix 把选中项文本门户搬进触发器:未设置=空白;
                一旦选中真实模型改回 undefined,门户恢复、触发器正常显示模型名。 */}
            {selected ? undefined : showEmptyInTrigger ? undefined : ""}
          </SelectValue>
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="__none">{emptyLabel}</SelectItem>
          {selected && !listed ? (
            <SelectItem value={draft[key]}>
              {selected.provider.name} /{" "}
              {getModelDisplayName(selected.model.displayName, selected.model.modelId)}
            </SelectItem>
          ) : null}
          {options.map((model) => (
            <SelectItem key={`${key}-${model.id}`} value={model.id}>
              {model.providerName} / {getModelDisplayName(model.displayName, model.modelId)}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    );
  };
  const features: Array<{
    modelKey: ModelKey;
    icon: React.ComponentType<{ className?: string }>;
    title: string;
    description: string;
    /** 有值 = 候选为空时在该行描述后补一句「去供应商页把模型类型标为 XX」。 */
    emptyTypeLabelKey?: string;
  }> = [
    {
      modelKey: "chatModelId",
      icon: Bot,
      title: t("settings:models.feature.chat.title"),
      description: t("settings:models.feature.chat.desc"),
    },
    {
      modelKey: "promptOptimizeModelId",
      icon: Sparkles,
      title: t("settings:models.feature.optimize.title"),
      description: t("settings:models.feature.optimize.desc"),
    },
    {
      modelKey: "fastModelId",
      icon: NotebookText,
      title: t("settings:models.feature.fast.title"),
      description: t("settings:models.feature.fast.desc"),
    },
    {
      modelKey: "translateModeId",
      icon: Globe,
      title: t("settings:models.feature.translate.title"),
      description: t("settings:models.feature.translate.desc"),
    },
    {
      modelKey: "compressModelId",
      icon: FileClock,
      title: t("settings:models.feature.compress.title"),
      description: t("settings:models.feature.compress.desc"),
    },
    {
      modelKey: "ocrModelId",
      icon: FileImage,
      title: t("settings:models.feature.ocr.vision_group"),
      description: t("settings:models.feature.ocr.vision_group_desc"),
    },
    {
      modelKey: "embeddingModelId",
      icon: Layers,
      title: t("settings:models.feature.embedding.title"),
      description: t("settings:models.feature.embedding.desc"),
      emptyTypeLabelKey: "settings:model_edit.type_embedding",
    },
    {
      modelKey: "rerankModelId",
      icon: ArrowDownWideNarrow,
      title: t("settings:models.feature.rerank.title"),
      description: t("settings:models.feature.rerank.desc"),
      emptyTypeLabelKey: "settings:model_edit.type_rerank",
    },
    {
      modelKey: "memoryModelId",
      icon: Brain,
      title: t("settings:models.feature.memory.title"),
      description: t("settings:models.feature.memory.desc"),
      emptyTypeLabelKey: "settings:model_edit.type_chat",
    },
  ];

  return (
    <>
      <SettingsGroup
        description={t("settings:models.scene_only_note")}
        action={
          <AutosaveStatusRow status={autosave.status} onRetry={() => void autosave.saveNow()} />
        }
      >
        <SettingsRows className="mt-2">
          {features.map((feature) => {
            const Icon = feature.icon;
            // 候选为空 = 该档位没人可选,下拉里只剩「未设置」,看着像坏了。补一句指向供应商页的提示。
            const emptyHint =
              feature.emptyTypeLabelKey && sceneOptions(feature.modelKey).length === 0 ? (
                <span className="mt-1 block text-[var(--ds-text-secondary)]">
                  {t("settings:models.scene_empty", { type: t(feature.emptyTypeLabelKey) })}
                </span>
              ) : null;
            return (
              <React.Fragment key={feature.modelKey}>
                <SettingsRow
                  label={
                    <span className="flex items-center gap-2">
                      <Icon className="size-4 shrink-0 text-[var(--ds-icon)]" />
                      {feature.title}
                    </span>
                  }
                  description={
                    <span className="block pl-6">
                      {feature.description}
                      {emptyHint}
                    </span>
                  }
                  control={
                    <div className="w-60 max-w-full min-w-0">{modelSelect(feature.modelKey)}</div>
                  }
                />
              </React.Fragment>
            );
          })}
        </SettingsRows>

        {/* 文档解析 + 各引擎凭据是同一个功能,内部不加分割线;行距靠 SettingsRow 自身留白。 */}
        <div>
          <SettingsRow
            label={
              <span className="flex items-center gap-2">
                <ScanText className="size-4 shrink-0 text-[var(--ds-icon)]" />
                {t("settings:models.feature.ocr.doc_group")}
              </span>
            }
            description={
              <span className="block pl-6">{t("settings:models.feature.ocr.doc_group_desc")}</span>
            }
            control={
              <div className="w-60 max-w-full min-w-0">
                <Select
                  value={draft.ocrDocEngine}
                  onValueChange={(ocrDocEngine) => patchDraft({ ocrDocEngine })}
                >
                  <SelectTrigger
                    className="w-full"
                    aria-label={t("settings:models.feature.ocr.engine_label")}
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {OCR_DOC_ENGINES.map((engine) => (
                      <SelectItem key={engine} value={engine}>
                        {t(`settings:models.feature.ocr.engine.${engine}`)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            }
          />

          {draft.ocrDocEngine === "deepseek" ? (
            <>
              <SettingsRow
                className="pl-6"
                label={t("settings:models.feature.ocr.deepseek_key_title")}
                description={t("settings:models.feature.ocr.deepseek_key_desc")}
                control={
                  <div className="w-60 max-w-full min-w-0">
                    <PasswordInput
                      value={draft.deepseekOcrApiKey}
                      onChange={(deepseekOcrApiKey) => patchDraft({ deepseekOcrApiKey })}
                      placeholder="sk-..."
                      aria-label={t("settings:models.feature.ocr.deepseek_key_title")}
                    />
                  </div>
                }
              />
              <SettingsRow
                className="pl-6"
                label={t("settings:models.feature.ocr.deepseek_purpose_title")}
                description={t("settings:models.feature.ocr.deepseek_purpose_desc")}
                control={
                  <div className="w-60 max-w-full min-w-0">
                    <Select
                      value={draft.deepseekOcrPurpose}
                      onValueChange={(deepseekOcrPurpose) => patchDraft({ deepseekOcrPurpose })}
                    >
                      <SelectTrigger
                        className="w-full"
                        aria-label={t("settings:models.feature.ocr.deepseek_purpose_title")}
                      >
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="text_recognition">
                          {t("settings:models.feature.ocr.purpose_text")}
                        </SelectItem>
                        <SelectItem value="rich_layout_recognition">
                          {t("settings:models.feature.ocr.purpose_rich")}
                        </SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                }
              />
            </>
          ) : null}
          {draft.ocrDocEngine === "paddle" ? (
            <>
              <SettingsRow
                className="pl-6"
                label={t("settings:models.feature.ocr.paddle_token_title")}
                description={t("settings:models.feature.ocr.paddle_token_desc")}
                control={
                  <div className="w-60 max-w-full min-w-0">
                    <PasswordInput
                      value={draft.paddleOcrToken}
                      onChange={(paddleOcrToken) => patchDraft({ paddleOcrToken })}
                      aria-label={t("settings:models.feature.ocr.paddle_token_title")}
                    />
                  </div>
                }
              />
              <SettingsRow
                className="pl-6"
                label={t("settings:models.feature.ocr.paddle_model_title")}
                description={t("settings:models.feature.ocr.paddle_model_desc")}
                control={
                  <div className="w-60 max-w-full min-w-0">
                    <Select
                      value={draft.paddleOcrModel}
                      onValueChange={(paddleOcrModel) => patchDraft({ paddleOcrModel })}
                    >
                      <SelectTrigger
                        className="w-full"
                        aria-label={t("settings:models.feature.ocr.paddle_model_title")}
                      >
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {PADDLE_OCR_MODELS.map((model) => (
                          <SelectItem key={model} value={model}>
                            {model}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                }
              />
              {/* 子行不含图标,备注也顶格,与子行文字左对齐。 */}
              <p className="pb-1 pl-6 text-xs text-[var(--ds-text-tertiary)]">
                {t("settings:models.feature.ocr.paddle_endpoint_note", {
                  endpoint: PADDLE_OCR_JOBS_URL,
                })}
              </p>
            </>
          ) : null}
          {draft.ocrDocEngine === "mineru" ? (
            <>
              <SettingsRow
                className="pl-6"
                label={t("settings:models.feature.ocr.mineru_key_title")}
                description={t("settings:models.feature.ocr.mineru_key_desc")}
                control={
                  <div className="w-60 max-w-full min-w-0">
                    <PasswordInput
                      value={draft.mineruApiKey}
                      onChange={(mineruApiKey) => patchDraft({ mineruApiKey })}
                      aria-label={t("settings:models.feature.ocr.mineru_key_title")}
                    />
                  </div>
                }
              />
              <SettingsRow
                className="pl-6"
                label={t("settings:models.feature.ocr.mineru_model_title")}
                description={t("settings:models.feature.ocr.mineru_model_desc")}
                control={
                  <div className="w-60 max-w-full min-w-0">
                    <Select
                      value={draft.mineruModelVersion}
                      onValueChange={(mineruModelVersion) => patchDraft({ mineruModelVersion })}
                    >
                      <SelectTrigger
                        className="w-full"
                        aria-label={t("settings:models.feature.ocr.mineru_model_title")}
                      >
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="pipeline">
                          {t("settings:models.feature.ocr.mineru_model_pipeline")}
                        </SelectItem>
                        <SelectItem value="vlm">
                          {t("settings:models.feature.ocr.mineru_model_vlm")}
                        </SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                }
              />
              <SettingsRow
                className="pl-6"
                label={t("settings:models.feature.ocr.mineru_timeout_title")}
                description={t("settings:models.feature.ocr.mineru_timeout_desc")}
                control={
                  <Input
                    className="w-24"
                    inputMode="numeric"
                    value={String(draft.mineruTimeoutSeconds)}
                    aria-label={t("settings:models.feature.ocr.mineru_timeout_title")}
                    onChange={(event) => {
                      const n = Math.round(Number(event.target.value));
                      if (Number.isFinite(n))
                        patchDraft({ mineruTimeoutSeconds: Math.min(3600, Math.max(30, n)) });
                    }}
                  />
                }
              />
            </>
          ) : null}
        </div>
      </SettingsGroup>
      {/* 「百万鬼夜行」与场景档并列:总开关关着时只显示一行,打开后六个参数平铺。 */}
      <OrchestratorSettings settings={settings} />
    </>
  );
}
