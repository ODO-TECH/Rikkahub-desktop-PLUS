// backup/import.ts — 备份导入（PC json/zip 与 Android zip，含 Android 会话/文件/记忆导入）
// 纪律：Android 互导契约（FTS5 影子表排除、MemoryEntity、settings 合并、迁移常量）冻结，只准原样搬迁。
// 例外（显式申辩）：Room 28+ 把 MemoryEntity 换成 memory_file（Markdown 记忆），旧读写路径在
// 3.x 备份上会静默丢全部记忆。表在场探测 + 新表优先属于「跟进上游迁移」的契约修复，见
// importAndroidConversations / backup/export.ts insertMemoriesIntoDb 的块注释。
// 部分辅助暂经 ../server 导入，3.5 拆 api/ 时收敛。

import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { writeExtractedTextSidecar } from "../files/index";
import { dirname, extname, join, sep } from "node:path";
import { Database } from "bun:sqlite";
import type { Assistant, AssistantMemory, Conversation, JsonValue, Message, MessageNode, MessagePart, PcWorkspaceRow, State, StoredFile } from "../foundation/types";
import type { Settings } from "../foundation/types/settings";
import type { BackupScope } from "../foundation/types/settings/storage-config";
import { guessMimeFromExt, id, isRecord, mergeById, uniqueStrings } from "../foundation/utils";
import { dataDir, filesDir, providerIconCacheDir, skillsDir, statePath } from "../foundation/paths";
import { isValidCachedIconId } from "../assets/provider-icons";
import { tempDir } from "../foundation/platform";
import { CONVERSATIONS_SQLITE_MIGRATION, MEMORY_FILE_SPLIT_MIGRATION, saveState, setState, state } from "../persistence/json-store";
import { GLOBAL_MEMORY_ID, memoryStore } from "../memory/index";
import { invalidateContextSnapshots } from "../inference-engine/context-snapshots";
import { clearConvDirtyState, collectConversationReferencedFileIds, DEFAULT_ASSISTANT_ID, getConversationsDb, loadAllConversationsFromDb, loadConversationNodesFromDb, resetConversationsDbTo, selectedConversationMessages, snapshotConversationsDbBeforeImport } from "../conversations";
import { releaseUnreferencedFileIds } from "../files/live-refs";
import { findAssistant } from "../assistants";
import { findModel } from "../model-providers";
import { contextWindowFor } from "../model-providers/model-limits";
import { modelsDevCache } from "../inference-engine/providers";
import { conversationTokens } from "../inference-engine/context-budget";
import { reportError } from "../observability/app-errors";
import { hashFileSha256, rewriteAndroidFileUrlsDeep, rewriteKelivoFileUrlsDeep, rewritePcFileUrlsDeep } from "./file-refs";
import { KELIVO_ATTACHMENT_ROOTS } from "./file-refs";
import { clearWorkingSet } from "../conversations/working-set";
import { clearAllPendingBroadcasts } from "../api/sse";
import { importSkills } from "../tools";
import { ANDROID_AVATAR_TYPE_TO_PC, copyDirRecursive, PC_ONLY_DISPLAY_SETTING_FIELDS, rewriteAvatarsInSettings } from "./export";
import { FULL_BACKUP_SCOPE } from "./export";
import { broadcastList, broadcastSettings } from "../api/sse";
import { defaultSettings, SUNSET_SEARCH_SERVICE_TYPES } from "../app-config/defaults";
import { defaultAssistant } from "../assistants/index";
import { applySingleDefaultAssistantMigration, FILE_DEDUP_MIGRATION, normalizeState, PROVIDER_REORDER_MIGRATION, PROVIDER_REORDER_MIGRATION_V2 } from "../persistence/state-load";
import { awaitingApproval, compressing, generating } from "../conversations/generation-state";
import { clearAllMessageQueues } from "../conversations/message-queue";
import { clearAllSteeringChannels } from "../conversations/steering-channel";
import { clearQueuedReplyBookkeeping } from "../conversations/orchestrator";
import { bumpRuntimeEpoch } from "../conversations/runtime-epoch";
import { listAllConversationMetas } from "../conversations/read-queries";
import {
  kelivoText,
  kelivoUsToIso,
  kelivoUsToMs,
  mapKelivoAssistantFields,
  mapKelivoInjection,
  mapKelivoProvider,
  mapKelivoQuickPhrase,
  mapKelivoSearchService,
  mapKelivoWorldBook,
  parseKelivoPayload,
} from "./kelivo/map-to-pc";
import {
  type KelivoSyncOptions,
  normalizeKelivoSyncOptions,
} from "./kelivo/options";

// ── B2:结构化导入报告 ────────────────────────────────────────────────────────
// 导入过程的「跳过/降级」此前只进 console,用户在 UI 只看到「成功/没反应」。现把三类
// 关键降级聚合成结构化计数,由 handler 拼成人类可读的 warnings 透出(对齐导出侧
// X-Export-Warnings 机制)。messageNodesUnreadable 是存量静默(坏节点 JSON → []),
// 升级为可见——一条脏消息不再无声消失。
export interface ImportReport {
  filesDeduped: number;
  /** 备份声称有会话库、但读取失败(settings 已降级恢复,会话丢)——独立字段供明确文案。 */
  dbReadError: string | null;
  messageNodesUnreadable: number;
  /** S5:逐会话体积体检(只报告不改数据)。按 estTokens 倒序;老调用方无此字段视为空。 */
  contextAudit?: ContextAuditEntry[];
  /** S9:备份声明但包里缺失的附件数(Kelivo asset_rows 指向不存在的 upload 文件)。 */
  filesMissing?: number;
  /** Kelivo 备份里无法导入的附件引用数(不支持的 scheme/根目录/非普通文件)。 */
  filesUnsupported?: number;
  /** Kelivo 导入的逐项告警(多 API Key/OAuth 凭据等无法表达的形态)。 */
  kelivoWarnings?: string[];
}

/** 导入体检的一条:这个会话接着聊要注入多少。overWindow 由目标助手模型的真实窗口判定,
 *  窗口未知时退回 200K 绝对阈值(与「不猜」纪律一致:给提示,不阻断)。 */
export interface ContextAuditEntry {
  conversationId: string;
  title: string;
  messages: number;
  /** parts JSON 的 UTF-8 字节数(体积口径,非精确 token)。 */
  bytes: number;
  estTokens: number;
  overWindow: boolean;
}

export function newImportReport(): ImportReport {
  return { filesDeduped: 0, dbReadError: null, messageNodesUnreadable: 0, contextAudit: [] };
}

const CONTEXT_AUDIT_ABSOLUTE_LIMIT = 200_000;

/** 解析上游 Markdown 记忆(Room 28+ `memory_file.content`):跳过 frontmatter,逐条取
 *  `- [tag] 内容` 行;没有条目时退化为整篇(去 frontmatter)一条。
 *  格式实证见 rikkelivo `_memory_entity_to_files`/`_memory_files_to_entities` 与上游迁移。 */
export function parseMemoryProfileMarkdown(content: string): string[] {
  const items: string[] = [];
  let inFrontMatter = false;
  let frontMatterDone = false;
  for (const raw of String(content ?? "").split(/\r?\n/)) {
    const line = raw.trim();
    if (!frontMatterDone && line === "---") {
      inFrontMatter = !inFrontMatter;
      if (!inFrontMatter) frontMatterDone = true;
      continue;
    }
    if (inFrontMatter) continue;
    if (!line.startsWith("- ")) continue;
    let item = line.slice(2).trim();
    const tag = item.match(/^\[[^\]]+\]\s*/);
    if (tag) item = item.slice(tag[0].length).trim();
    if (item) items.push(item);
  }
  if (items.length === 0) {
    const stripped = String(content ?? "").replace(/^---[\s\S]*?---\s*/, "").trim();
    if (stripped) items.push(stripped);
  }
  return items;
}

/** 对本次导入的会话逐条估体积;只读,不改任何会话字段。导出供测试与后续导入报告复用。 */
export function auditConversationContext(conversations: Conversation[]): ContextAuditEntry[] {
  const entries: ContextAuditEntry[] = [];
  for (const conv of conversations) {
    const messages = selectedConversationMessages(conv);
    if (messages.length === 0) continue;
    const bytes = messages.reduce((sum, msg) => sum + Buffer.byteLength(JSON.stringify(msg.parts ?? []), "utf8"), 0);
    const estTokens = conversationTokens(messages);
    const assistant = state.settings.assistants.length > 0 ? findAssistant(state.settings.assistants, conv.assistantId) : null;
    const picked = findModel(assistant?.chatModelId ?? state.settings.chatModelId);
    // 窗口未知(未配置供应商 / 目录无该模型)→ null,退到绝对阈值。
    const window = picked.provider ? contextWindowFor(modelsDevCache, picked.provider, picked.model.modelId) : null;
    const overWindow = window != null ? estTokens > window : estTokens > CONTEXT_AUDIT_ABSOLUTE_LIMIT;
    entries.push({ conversationId: conv.id, title: conv.title, messages: messages.length, bytes, estTokens, overWindow });
  }
  return entries.sort((left, right) => right.estTokens - left.estTokens);
}

/** 安卓设置导入时「PC 拥有、安卓不拥有」的顶层设置键:一律以导入前的 PC 现值为准。
 *  这些键 APP 备份正常不带(导出侧剥离或它根本不认识),但 `...app` 浅合并 + normalizeState
 *  的默认回填会把 PC 值冲掉(例如 chatAutoCompact 被重置 false、memorySettings 被 M1 推断
 *  覆盖、备份范围回到默认),手改/旧格式 zip 还能直接夹带敏感值(webPasswordHash 等)。
 *
 *  单一清单:新增 PC-only 字段只登记这里。backup/android-import-settings.test.ts 会枚举
 *  defaultSettings() 的全部顶层键,要求每个键要么在本清单、要么在测试的安卓共享清单里,
 *  漏登记即红。敏感/机器级字段同时在 export.ts 的 to-android 剥离块里删除。 */
export const PC_ONLY_SETTINGS_PRESERVED_ON_ANDROID_IMPORT = [
  // 机器级 / 安全姿态
  "proxyConfig",
  "webServerJwtEnabled",
  "preferredPort",
  "sandboxRestricted",
  "sandboxExtraWritableDirs",
  "workspaceLastPermissionPreset",
  "keybindings",
  "webPasswordHash",
  "shellPath",
  // 模型场景档与 PC 先行开关
  "chatAutoCompact",
  "titleGenerationEnabled",
  // 百万鬼夜行(Planner/Executor 双模型)是 PC 工作区 Agent 能力,安卓无对应字段。
  "orchestrator",
  // OCR 引擎选择与各引擎凭据:安卓无对应字段。凭据(paddleOcrToken / mineruApiKey /
  // deepseekOcrApiKey)跨端导出时在 export.ts 剥掉;非敏感的引擎选择与选项保留往返。
  "ocrDocEngine",
  "deepseekOcrEnabled",
  "deepseekOcrApiKey",
  "deepseekOcrPurpose",
  "paddleOcrToken",
  "paddleOcrModel",
  "mineruApiKey",
  "mineruModelVersion",
  "mineruTimeoutSeconds",
  "promptOptimizeModelId",
  "promptOptimizePrompt",
  "embeddingModelId",
  "rerankModelId",
  "memoryModelId",
  "mediaPromptRewriteModelId",
  "defaultMediaImageModel",
  "defaultMediaVideoModel",
  // 记忆与子智能体
  "memorySettings",
  "memoryVectorSettings",
  "memoryExperimentSettings",
  "moodExperimentSettings",
  "subagent",
  "workspaceTools",
  "agentLoop",
  "contextBudget",
  "contextTools",
  "debugServer",
  "resultClip",
  "ptc",
  // S4:用户审核规则文本(PC 工作区专属,安卓无对应字段)。
  "workspaceAudit",
  // 凭据与外部接入
  "sshDevices",
  "imAccess",
  // 备份 / 同步选择
  "exportKelivoBackup",
  "kelivoSyncOptions",
  "backupAllData",
  "backupScope",
  // 预置项删除墓碑
  "dismissedProviderIds",
  "dismissedAssistantIds",
  "dismissedSearchServiceTypes",
] as const;

/** 取 PC-only 键的现值守恒快照。值为 undefined 时也显式落键——宁可把 APP 夹带的
 *  敏感值覆盖成「未设置」,也不让跨端备份决定本机的密码哈希 / shell 路径。 */
function preservePcOnlySettings(pc: Settings): Partial<Settings> {
  const preserved: Record<string, unknown> = {};
  for (const key of PC_ONLY_SETTINGS_PRESERVED_ON_ANDROID_IMPORT) {
    preserved[key] = (pc as unknown as Record<string, unknown>)[key];
  }
  return preserved as Partial<Settings>;
}

/** 选择性备份的恢复语义:备份里没勾的类别 = 「本包不含」,不是「目标机该清空」。
 *  导出端把未选类别剪成空数组,这里在整体替换前把本机现值填回去。旧备份没有 backupScope
 *  时按全开处理(与旧版逐字等价)。 */
function preserveUnscopedEntities(incomingSettings: Settings, local: Settings, scope: BackupScope): Settings {
  const next: Settings = { ...incomingSettings };
  if (!scope.assistants) {
    next.assistants = local.assistants;
    next.assistantTags = local.assistantTags;
    next.dismissedAssistantIds = local.dismissedAssistantIds;
  }
  if (!scope.models) {
    next.providers = local.providers;
    next.dismissedProviderIds = local.dismissedProviderIds;
    next.favoriteModels = local.favoriteModels;
  }
  if (!scope.worldBooks) next.lorebooks = local.lorebooks;
  if (!scope.promptInjections) next.modeInjections = local.modeInjections;
  if (!scope.quickMessages) next.quickMessages = local.quickMessages;
  if (!scope.searchServices) {
    next.searchServices = local.searchServices;
    next.dismissedSearchServiceTypes = local.dismissedSearchServiceTypes;
  }
  return next;
}

/** 备份自带的同步范围;缺字段/旧格式一律按「全开」,绝不因解析失败而误判成「全都不要」。 */
function scopeFromBackup(raw: unknown): BackupScope {
  const saved = isRecord(raw) ? raw : {};
  const next = { ...FULL_BACKUP_SCOPE };
  for (const key of Object.keys(next) as Array<keyof BackupScope>) {
    if (typeof saved[key] === "boolean") next[key] = saved[key] as boolean;
  }
  return next;
}

/** 把结构化计数翻译成用户可读警告(仅列出实际发生的降级)。 */
export function buildImportWarnings(report: ImportReport): string[] {
  const warnings: string[] = [];
  if (report.dbReadError) {
    warnings.push(`对话历史导入失败:${report.dbReadError}——已降级为仅恢复设置`);
  }
  if (report.messageNodesUnreadable > 0) {
    warnings.push(`${report.messageNodesUnreadable} 条消息因备份内数据损坏被跳过`);
  }
  if (report.filesDeduped > 0) {
    warnings.push(`${report.filesDeduped} 个附件与本机已有内容一致，已复用（未重复占用空间）`);
  }
  if ((report.filesMissing ?? 0) > 0) {
    warnings.push(`${report.filesMissing} 个附件在备份包里缺失（消息里保留原引用，不会静默删除）`);
  }
  if ((report.filesUnsupported ?? 0) > 0) {
    warnings.push(`${report.filesUnsupported} 个附件引用使用了不支持的来源或不是普通文件（已保留原引用）`);
  }
  for (const message of report.kelivoWarnings ?? []) {
    if (message) warnings.push(message);
  }
  // S5:体积体检——只提示,不改数据。超窗会话接着聊会一次注入全部历史。
  const over = (report.contextAudit ?? []).filter((entry) => entry.overWindow);
  if (over.length > 0) {
    const largest = over[0]!;
    warnings.push(
      `${over.length} 个会话的完整历史超过模型上下文窗口（最大「${largest.title || largest.conversationId}」约 ${Math.round(largest.estTokens / 1000)}K tokens）:` +
      `继续聊天前建议开启「上下文预算」或先手动压缩`,
    );
  }
  return warnings;
}

// —— N-5 custom_js 导入告警 —————————————————————————————————————————————
// custom_js 搜索服务的 searchScript/scrapeScript 会在本机进程内执行（search/index.ts 的
// runCustomJsFunction，AsyncFunction 无沙箱）。脚本本是用户自配，但设置随备份导入导出，
// 恶意备份 zip/json 是现实的社工攻击路径。策略：导入前对现有脚本做签名快照，导入后只对
// "新增或脚本内容变化"的服务告警——用户自己配置过且未变的服务不重复提示，避免告警疲劳。
export function customJsScriptSignatures(settings: unknown): Map<string, string> {
  const signatures = new Map<string, string>();
  if (!isRecord(settings) || !Array.isArray(settings.searchServices)) return signatures;
  for (const service of settings.searchServices) {
    if (!isRecord(service) || String(service.type ?? "") !== "custom_js") continue;
    const searchScript = String(service.searchScript ?? "").trim();
    const scrapeScript = String(service.scrapeScript ?? "").trim();
    if (!searchScript && !scrapeScript) continue;
    signatures.set(String(service.id ?? ""), String(Bun.hash(`${searchScript}\x00${scrapeScript}`)));
  }
  return signatures;
}

export function customJsImportWarning(beforeSignatures: Map<string, string>, settingsAfter: unknown): string | null {
  const afterSignatures = customJsScriptSignatures(settingsAfter);
  if (afterSignatures.size === 0 || !isRecord(settingsAfter) || !Array.isArray(settingsAfter.searchServices)) return null;
  const names: string[] = [];
  for (const service of settingsAfter.searchServices) {
    if (!isRecord(service)) continue;
    const id = String(service.id ?? "");
    const signature = afterSignatures.get(id);
    if (!signature || beforeSignatures.get(id) === signature) continue;
    names.push(String(service.name ?? "custom_js"));
  }
  if (names.length === 0) return null;
  return `安全提醒：本次导入包含 ${names.length} 个自定义 JS 搜索脚本（${names.join("、")}）。这类脚本会在本机执行，请确认备份来源可信；如不确定，请到 设置 → 网络 → 搜索引擎 中检查或删除对应服务。`;
}

/** 七层合并·层3修正(Linux 用户实测"导入后设置覆盖不完全"):含 apiKey 的集合
 *  (providers/asrProviders/ttsProviders)同 id 时并非无条件保 PC——PC 的默认供应商与
 *  安卓共享同一批固定 UUID(互导契约刻意对齐),全新安装的 PC 条目全是无 key 出厂默认,
 *  裸 mergeById(PC, APP) 会把手机上配好的 key/模型列表/启用状态整条挡在门外。
 *  与 mergeSearchByType 同规则:同 id 且 APP 配了 apiKey 而 PC 没配 → 采用 APP 条目
 *  (key 与模型定义一起进来);PC 已配 key → 保 PC(层3原意:保护 PC 端已验证的 key 与
 *  定义);两端都无 key(如系统 TTS)→ 保 PC,不让安卓端的本机化配置串台;APP 独有追加。 */
export function mergeKeyedCollectionById<T extends { id: string; apiKey?: unknown }>(pcList: T[], appList: T[]): T[] {
  const result = [...pcList];
  const idxById = new Map(result.map((item, i) => [item.id, i] as const));
  for (const appItem of appList) {
    const idx = idxById.get(appItem.id);
    if (idx === undefined) {
      idxById.set(appItem.id, result.length);
      result.push(appItem);
    } else if (String(appItem.apiKey ?? "").trim() && !String(result[idx].apiKey ?? "").trim()) {
      result[idx] = appItem; // APP 有 key、PC 没有 → 用 APP
    }
  }
  return result;
}

/**
 * APP(Android 3.4.0+)账号订阅 → PC OAuth 预置供应商 UUID 映射。APP 的 chatgpt/grok 是独立
 * 密封子类,携带移动端 OAuth 凭据与模型列表;桌面端对应的订阅入口是 openai-codex / xai
 * 两个 OAuth 预置。导入时:不搬运移动端凭据(防消费单次轮转 refresh token),只把模型 UUID
 * 合并进桌面预置行(保持未登录态),避免助手/会话引用的模型 UUID 断链。
 */
const ANDROID_ACCOUNT_PROVIDER_TO_PC_PRESET_ID: Readonly<Record<string, string>> = {
  chatgpt: "98d0557b-0700-41e5-b1d6-ee875a53ae5a", // ChatGPT(Codex 订阅) — openai-codex
  grok: "5ec4bda4-5511-4e86-9c3f-b08d37d23dc1", // Grok — xai
};

/** Android 3.4.0 默认内置的未配置空壳供应商(无 key、无模型):导入时直接跳过,不污染 PC 左栏。 */
const ANDROID_DEFAULT_UNCONFIGURED_PROVIDER_IDS: ReadonlySet<string> = new Set([
  "66b91691-6ea3-43d5-9cbf-256adf719206", // 小力孩文游AI
  "d8a0f36a-4b57-4d6d-9952-cf63bd2fc4e7", // Sean AI
]);

/** APP → PC 供应商合并:带 apiKey 的集合沿用 mergeKeyedCollectionById 的规则,另加两层
 *  Android 3.4.0 兼容:① chatgpt/grok 账号订阅 → 桌面 OAuth 预置的模型 UUID 保真映射;
 *  ② 默认内置未配置空壳跳过(免污染)。 */
export function mergeAppProvidersIntoPc<T extends { id: string; type?: unknown; apiKey?: unknown; models?: unknown }>(
  pcList: T[],
  appList: T[],
): T[] {
  let result = mergeKeyedCollectionById(
    pcList,
    appList.filter((item) => {
      if (!isRecord(item)) return true;
      const rawType = String(item.type ?? "").trim().toLowerCase();
      if (ANDROID_ACCOUNT_PROVIDER_TO_PC_PRESET_ID[rawType]) return false;
      if (ANDROID_DEFAULT_UNCONFIGURED_PROVIDER_IDS.has(String(item.id ?? ""))) {
        const hasKey = String(item.apiKey ?? "").trim() !== "";
        const hasModels = Array.isArray(item.models) && item.models.length > 0;
        if (!hasKey && !hasModels) return false;
      }
      return true;
    }),
  );
  for (const raw of appList) {
    if (!isRecord(raw)) continue;
    const rawType = String(raw.type ?? "").trim().toLowerCase();
    const mappedPresetId = ANDROID_ACCOUNT_PROVIDER_TO_PC_PRESET_ID[rawType];
    if (!mappedPresetId) continue;
    const rawModels = Array.isArray(raw.models) ? raw.models : [];
    const usableModels = rawModels.filter(
      (m): m is Record<string, JsonValue> =>
        isRecord(m) && typeof m.id === "string" && m.id.trim() !== "" && typeof m.modelId === "string" && m.modelId.trim() !== "",
    );
    if (usableModels.length === 0) continue;
    const targetIdx = result.findIndex((item) => item.id === mappedPresetId);
    if (targetIdx >= 0) {
      const existing = result[targetIdx]!;
      const existingModels = Array.isArray(existing.models) ? [...(existing.models as Record<string, JsonValue>[])] : [];
      const isSignedIn = (existing as { oauth?: unknown }).oauth != null;
      for (const appModel of usableModels) {
        if (existingModels.some((m) => isRecord(m) && m.id === appModel.id)) continue;
        if (!isSignedIn) {
          // 未登录的桌面预置:同上游 modelId 的占位模型直接升级成 APP 的 UUID(保持引用可达)
          const sameModelIdx = existingModels.findIndex((m) => isRecord(m) && m.modelId === appModel.modelId);
          if (sameModelIdx >= 0) {
            existingModels[sameModelIdx] = { ...existingModels[sameModelIdx], ...appModel, id: appModel.id };
            continue;
          }
        }
        existingModels.push(appModel);
      }
      result = result.map((item, i) => (i === targetIdx ? ({ ...existing, models: existingModels } as T) : item));
    } else {
      // 桌面预置被用户删过(墓碑/手动删):不绕过删除意图重建供应商行,丢弃其模型引用。
      continue;
    }
  }
  return result;
}

/** 全面审查 5-6:导入前 state.json 快照(单份滚动覆盖,与会话库 pre-import.bak 对齐)。
 *  恢复是全量替换语义,误选备份时这是设置/供应商 apiKey/文件账本的唯一本地回退点。
 *  快照失败只告警不阻断导入(尽力而为的安全网,不是前置条件)。 */
function snapshotStateJsonBeforeImport(): void {
  try {
    if (!existsSync(statePath)) return;
    copyFileSync(statePath, `${statePath}.pre-import.bak`);
    console.log(`[import] 导入前 state.json 快照已写入 ${statePath}.pre-import.bak`);
  } catch (err) {
    reportError("backup", "warn", "导入前设置快照失败，导入继续但无本地回退点", err, "pre_import_snapshot_failed");
  }
}

/** R4-1(P1):恢复路径必须重建迁移标记。pc-backup.json 不导出 appliedMigrations(标记
 *  描述的是本机安装的迁移史,不随备份跨机),normalizeState 重建 state 后标记全部丢失,
 *  下次启动各一次性迁移会按"未迁移"重跑。凡"恢复流程自身已保证其不变式成立"的迁移
 *  在此登记,并在 normalizeState 之前种进 incoming(而非事后补):
 *  - CONVERSATIONS_SQLITE_MIGRATION:finalizeConversationImport 使活库成为会话权威。缺失
 *    则下次启动 migrateConversationsIfNeeded 走方案 B,把 pre-sqlite.bak 化石会话灌回
 *    活库——数月前删掉的会话复活、同 id 会话被旧树覆盖(1.2.6 前入坑的老用户恢复任意
 *    PC 备份即必现)。
 *  - MEMORY_FILE_SPLIT_MIGRATION:记忆已由 memoryStore 接管(replace 语义)。
 *  - FILE_DEDUP_MIGRATION:附件已由恢复流程全新落盘(导出端已按内容去重)。缺失则下次
 *    启动对 files/ 全量同尺寸组 sha256 重扫,GB 级附件目录拖慢启动数十秒(壳 20s 就绪
 *    超时 R1-1 的放大器)。
 *  - PROVIDER_REORDER_MIGRATION:备份里的 providers 顺序就是用户排好的顺序。必须在
 *    normalizeState 之前种入——它见标记缺失会当场重排,事后补写救不回顺序。
 *    (2.0.0-preview-v4 二次重排 PROVIDER_REORDER_MIGRATION_V2 同理。)
 *  新增一次性迁移时必须评估:恢复后其不变式是否成立;成立则登记于此,不成立则保证
 *  该迁移可在恢复后的数据上安全重跑(幂等)。 */
const RESTORE_GUARANTEED_MIGRATIONS = [
  CONVERSATIONS_SQLITE_MIGRATION,
  MEMORY_FILE_SPLIT_MIGRATION,
  FILE_DEDUP_MIGRATION,
  PROVIDER_REORDER_MIGRATION,
  PROVIDER_REORDER_MIGRATION_V2,
];

function seedRestoreMigrationMarkers(incoming: Partial<State>): void {
  const existing = Array.isArray(incoming.appliedMigrations) ? incoming.appliedMigrations : [];
  incoming.appliedMigrations = uniqueStrings([...existing, ...RESTORE_GUARANTEED_MIGRATIONS]);
}

/** R4-2(P2):恢复是全量替换语义,失败必须回到"什么都没发生"。进入破坏性应用段
 *  (setState / 记忆 replace / 附件 re-link / 活库重灌)之前留存内存快照,失败时回滚
 *  state(structuredClone,含暂存字段与迁移标记)与记忆(exportFlat 快照 replace 回)。
 *  活库无需回滚:恢复流程唯一写点 finalizeConversationImport 的 resetConversationsDbTo
 *  是单事务,中途失败即 SQLite 自动回滚;reset 成功后流程再无可抛点。附件 re-link 已
 *  拷进 files/ 的字节成为孤儿——数据安全优先不回删,同内容再导入会被去重复用。 */
function captureRestoreRollbackPoint(): (err: unknown) => void {
  const stateSnapshot = structuredClone(state);
  const memorySnapshot = memoryStore.exportFlatWithExperiment();
  return (err: unknown) => {
    try {
      setState(stateSnapshot);
      memoryStore.importFlatMemories(memorySnapshot, "replace");
      invalidateContextSnapshots();
      saveState();
      broadcastSettings();
      reportError("backup", "error", "备份恢复失败，已回滚到导入前状态", err, "restore_rolled_back");
    } catch (rollbackErr) {
      // 回滚自身失败的最后防线:清掉暂存,防止半应用的备份内容被后续 saveState 持久化、
      // 下次启动被当作待迁移数据灌进活库(R4-2 的事故链)。
      delete state.conversations;
      delete state.pcWorkspaces;
      reportError("backup", "error", "备份恢复失败且回滚异常，请重启应用并核对设置与记忆", rollbackErr, "restore_rollback_failed");
    }
  };
}

/** 全面审查 5-1(P0):恢复时新文件 id 的安全下界——绝不重置 nextFileId。
 *  本机现有附件的落盘命名是 filesDir/<id>.<ext>,若恢复从 1 重新分配 id,同 id 同扩展名
 *  的新写入会直接覆写现有附件字节,不可逆。取内存 state(nextFileId 与 files 账本)与
 *  磁盘文件名三者的最大值+1,沿现有 id 空间单调续分配,新写入天然零覆写;被替换掉的旧
 *  附件字节成为孤儿留在磁盘,可人工找回。filesDirPath 参数化供回归测试注入临时目录。 */
export function nextFileIdSafeFloor(filesDirPath: string = filesDir): number {
  let floor = 1;
  const live = state as State | undefined;
  if (live && typeof live.nextFileId === "number" && live.nextFileId > floor) floor = live.nextFileId;
  for (const entry of Array.isArray(live?.files) ? live.files : []) {
    if (entry && typeof entry.id === "number" && entry.id + 1 > floor) floor = entry.id + 1;
  }
  try {
    for (const name of readdirSync(filesDirPath)) {
      const m = /^(\d+)(?:\.|$)/.exec(name);
      if (!m) continue;
      const candidate = Number(m[1]) + 1;
      if (Number.isFinite(candidate) && candidate > floor) floor = candidate;
    }
  } catch { /* filesDir 不存在 → 以内存账本为准 */ }
  return floor;
}

export function applyBackupPayload(body: { state?: Partial<State>; skills?: unknown; files?: unknown } & Partial<State>): ImportReport {
  const report = newImportReport();
  const incoming = body.state ?? body;
  if (!incoming || typeof incoming !== "object" || !incoming.settings) {
    throw new Error("Invalid backup file");
  }
  // 收官审查 P0-1 同型守卫:先记录备份里是否显式携带 conversations。normalizeState 会把
  // 缺失归一化成 [],而 finalize 把"数组存在"当替换基底——缺失若不删除,等于把
  // settings-only 备份当成"清空全部会话"执行。显式空数组则尊重替换语义。
  const hadConversations = Array.isArray(incoming.conversations);
  snapshotStateJsonBeforeImport();
  const rollbackRestore = captureRestoreRollbackPoint();
  try {
    seedRestoreMigrationMarkers(incoming);
    setState(normalizeState(incoming));
    if (!hadConversations) delete state.conversations;
    // 记忆:整体替换语义(恢复备份 = 回到备份时的状态)。必须直接取备份里的原始 memories:
    // normalizeState 的兼容映射只保留 id / assistantId / content / 时间戳,会把 S14 的实验
    // 扩展(kind/status/rawContent/generation/purgeAfter)丢掉——恢复后宽限期到期清除失效。
    // pending 一并清空(备份不含 pending,恢复即丢弃待确认队列——前端应在恢复前弹警告)。
    const incomingMemories = Array.isArray(incoming.memories) ? incoming.memories : [];
    memoryStore.importFlatMemories(incomingMemories, "replace");
    invalidateContextSnapshots();
    delete state.memories;
    delete state.nextMemoryId;
    importSkills(body.skills);
    if (Array.isArray(body.files)) {
      mkdirSync(filesDir, { recursive: true });
      // 全面审查 5-1:老 JSON 备份按原 id 写 filesDir/<id>.<ext> 会覆写本机现有同名附件字节
      // (备份内的 id 空间与本机磁盘既有文件无关)。落盘名加恢复批次前缀保证全新路径;
      // 元数据 id 不变——/api/files/<id>/content 按 state.files 查 entry.path 提供内容,
      // 与磁盘文件名解耦,引用不受影响,旧字节零破坏。
      const restoreStamp = Date.now();
      for (const file of body.files) {
        if (!isRecord(file) || typeof file.data !== "string") continue;
        const fileId = Number(file.id);
        if (!Number.isFinite(fileId)) continue;
        const ext = extname(String(file.originalName ?? file.name ?? "")) || extname(String(file.path ?? "")) || "";
        const target = join(filesDir, `restored-${restoreStamp}-${fileId}${ext}`);
        writeFileSync(target, Buffer.from(file.data, "base64"));
        state.files = state.files.map((entry) => (entry.id === fileId ? { ...entry, path: target } : entry));
      }
    }
    finalizeConversationImport();
    applySingleDefaultAssistantMigration(state);
    saveState();
    broadcastSettings();
    broadcastList();
  } catch (err) {
    rollbackRestore(err);
    throw err;
  }
  return report;
}

/**
 * Try to import an Android-format backup ZIP. The Android client (v2.x) produces a ZIP
 * containing `settings.json` + Room database files + `upload/` + `skills/`. PC and Android
 * use different storage layouts (PC: JSON state.json; Android: SQLite via Room), so we can't
 * literally restore the .db files. Instead we cherry-pick the cross-platform-portable bits:
 *
 *   ✓ settings.json → merged into PC settings (providers, search services, assistants,
 *     mode injections, lorebooks, quick messages, display preferences, etc.)
 *   ✓ upload/<file> → copied verbatim into pc-data/files/ and registered in state.files[]
 *     so they're available as attachments by their old filenames
 *   ✓ skills/<...> → copied into pc-data/skills/ so Agent Skills survive the migration
 *   ✗ rikka_hub.db / -wal / -shm → SKIPPED. Reading Room SQLite would require duplicating
 *     Android's schema mapping; conversation history therefore doesn't migrate. The summary
 *     returned to the UI lists what was and wasn't recovered so the user understands.
 *
 * Uses PowerShell's Expand-Archive (ships on every supported Windows) to extract — no
 * extra dependency in the compiled exe.
 */
// PC lossless restore: read `pc-backup.json` (metadata-only state), apply it via
// `applyBackupPayload`, then re-link the actual file bytes from the zip's `upload/<fileName>`
// entries by copying them into pc-data/files/<newId>.<ext> and rewriting state.files[].path.
//
// This preserves conversations + message tree + tool parts + generatedImages + logs that a
// pure-Android-format zip can't carry (Android stores those in SQLite, which PC doesn't have).
// Out-of-memory safety: file bytes are copied with readFileSync→writeFileSync per file, never
// aggregated into a single buffer.
function applyPcBackupFromExtractDir(extractDir: string, pcBackupPath: string): { settingsImported: boolean; filesImported: number; skillsImported: number; conversationsImported: number; dbReadError: string | null; report: ImportReport } {
  let settingsImported = false;
  let filesImported = 0;
  let skillsImported = 0;
  let conversationsImported = 0;
  let dbReadError: string | null = null;
  let rollbackRestore: ((err: unknown) => void) | null = null;
  const report = newImportReport();
  try {
    const body = JSON.parse(readFileSync(pcBackupPath, "utf-8")) as { state?: Partial<State>; skills?: unknown; files?: unknown } & Partial<State>;
    const incoming = body.state ?? body;
    if (!incoming || typeof incoming !== "object" || !incoming.settings) {
      throw new Error("Invalid pc-backup.json: missing state.settings");
    }
    // Wipe state.files first so we can re-add entries from upload/ with fresh IDs and paths
    // that are valid on THIS machine (the path stored in pc-backup.json points at the source
    // machine's filesystem and would be wrong here).
    // 全面审查 5-1(P0):nextFileId 沿本机现有 id 空间续分配,绝不重置为 1——否则 re-link
    // 从 1 起分配 id,写 filesDir/<id>.<ext> 时同 id 同扩展名的本机现有附件字节被直接覆写
    // (settings-only 降级路径下保留的现有会话,其附件引用随即指向被覆写/悬空的内容)。
    snapshotStateJsonBeforeImport();
    rollbackRestore = captureRestoreRollbackPoint();
    const localSettings = state.settings;
    const incomingSettings = (incoming as State).settings as Settings;
    // 选择性备份:包里没勾的类别保留本机现值(见 preserveUnscopedEntities)。
    const incomingScope = scopeFromBackup((incomingSettings as unknown as { backupScope?: unknown }).backupScope);
    const incomingState = { ...(incoming as State), files: [], nextFileId: nextFileIdSafeFloor() } as State;
    incomingState.settings = preserveUnscopedEntities(incomingSettings, localSettings, incomingScope);
    seedRestoreMigrationMarkers(incomingState);
    setState(normalizeState(incomingState));
    // 记忆:整体替换语义(PC 备份恢复)。同 applyBackupPayload:直接读备份原始 memories,
    // 不走 normalizeState 的瘦身映射,否则实验扩展(rawContent/purgeAfter/…)全部丢失。
    // 未勾选记忆时不调用 replace——本机记忆原样保留(导出包里的 memories 已是空数组)。
    if (incomingScope.memories) {
      const incomingMemories = Array.isArray((incoming as State).memories) ? (incoming as State).memories! : [];
      memoryStore.importFlatMemories(incomingMemories, "replace");
    }
    invalidateContextSnapshots();
    delete state.memories;
    delete state.nextMemoryId;
    settingsImported = true;
    if (Array.isArray(incoming.conversations)) {
      conversationsImported = incoming.conversations.length;
    }
    // 新格式 pc-backup.json 不含 conversations,会话由 zip 内会话库承载。
    // 收官审查 P0-1:找不到任何会话库、或读取失败时,必须降级为 settings-only 语义
    // (delete state.conversations → finalize 不触碰活库)——否则纯 PC 用户(无安卓模板,
    // 导出 zip 天然无 rikka_hub.db)恢复自己的备份会被 resetConversationsDbTo([]) 清空全部会话。
    // 显式内联 conversations(老格式,含空数组)仍走替换语义,不进本分支。
    if (!Array.isArray(incoming.conversations)) {
      const pcDumpFile = join(extractDir, "pc_conversations.db");
      const dbFile = join(extractDir, "rikka_hub.db");
      // 备份 2.0:优先读 PC 原生 dump(字段零丢失、与安卓模板解耦);老备份无 dump 时
      // 回退安卓格式 rikka_hub.db。dump 读取失败不静默回退安卓库——两库内容同源,
      // dump 坏则 zip 大概率已损坏,宁可 settings-only 降级并明确报错。
      if (existsSync(pcDumpFile)) {
        try {
          conversationsImported = importPcConversationsDump(pcDumpFile);
        } catch (dumpErr) {
          dbReadError = dumpErr instanceof Error ? dumpErr.message : String(dumpErr);
          report.dbReadError = dbReadError;
          delete state.conversations;
          reportError("backup", "error", "备份内桌面端会话库读取失败，仅恢复了设置", dumpErr, "pc_db_unreadable");
        }
      } else if (existsSync(dbFile)) {
        try {
          conversationsImported = importAndroidConversations(extractDir, dbFile, new Map(), report);
        } catch (dbErr) {
          dbReadError = dbErr instanceof Error ? dbErr.message : String(dbErr);
          report.dbReadError = dbReadError;
          delete state.conversations;
          reportError("backup", "error", "备份内 APP端会话库读取失败，仅恢复了设置", dbErr, "android_db_unreadable");
        }
      } else {
        delete state.conversations;
        reportError("backup", "warn", "备份不含会话数据库，仅恢复了设置", undefined, "no_conversation_db");
      }
    }
    // P7:引擎会话状态(压缩记录)在会话行内随库替换一体恢复,jsonl 层已退役——
    // 旧备份携带的 pi-sessions/ 目录静默忽略(无消费方),启动卫生会清掉本机残留目录。
    importSkills((body as { skills?: unknown }).skills);
    importFontsDirIfPresent(extractDir);
    importProviderIconsIfPresent(extractDir);
    importGlobalAgentsIfPresent(extractDir);
    // 批5:re-link 改为元数据驱动。旧实现按目录字母序重编号且不改写引用(id>9 时
    // '10.png'<'2.png',字母序≠id 序),恢复后消息附件/头像/画廊全面错位。现在:每条元数据
    // 用 backupName(导出端 zip 内实际文件名;老备份无此字段时退回 fileName)定位字节,
    // 注册新 id 并记录 旧id→新id;导出端内容去重使多条元数据共享同一 backupName,在此
    // 天然归并为一条。未被元数据认领的 upload/ 文件按未知文件兜底注册,坚持不丢字节。
    const uploadDir = join(extractDir, "upload");
    const incomingFiles = Array.isArray((incoming as State).files) ? (incoming as State).files : [];
    const oldIdToNewId = new Map<number, number>();
    if (existsSync(uploadDir)) {
      mkdirSync(filesDir, { recursive: true });
      const registerStaged = (entry: string, meta: StoredFile | undefined): number => {
        const srcPath = join(uploadDir, entry);
        const newId = state.nextFileId++;
        const ext = extname(entry) || "";
        const targetPath = join(filesDir, `${newId}${ext}`);
        copyFileSync(srcPath, targetPath); // 5-7:内核级拷贝,>2GiB 不进 JS 堆
        state.files.push({
          id: newId,
          path: targetPath,
          fileName: meta?.fileName ?? entry,
          mime: meta?.mime ?? guessMimeFromExt(ext),
          size: meta?.size ?? statSync(srcPath).size,
        });
        // 1-7:老备份元数据携带的抽取全文落旁车缓存,不进账本;新备份不含此字段,
        // 恢复后按需后台重抽。
        if (typeof meta?.extractedText === "string" && meta.extractedText) {
          writeExtractedTextSidecar(newId, meta.extractedText);
        }
        filesImported += 1;
        return newId;
      };
      const newIdByStagedName = new Map<string, number>();
      for (const meta of incomingFiles) {
        if (!meta || typeof meta !== "object") continue;
        const rawName = typeof meta.backupName === "string" && meta.backupName ? meta.backupName : meta.fileName;
        if (typeof rawName !== "string" || !rawName) continue;
        // 备份文件是外部输入:zip 内文件名不允许路径分隔符/上跳,防路径穿越。
        if (rawName.includes("..") || rawName.includes("/") || rawName.includes("\\")) continue;
        const srcPath = join(uploadDir, rawName);
        if (!existsSync(srcPath) || !statSync(srcPath).isFile()) continue;
        let newId = newIdByStagedName.get(rawName);
        if (newId === undefined) {
          newId = registerStaged(rawName, meta);
          newIdByStagedName.set(rawName, newId);
        }
        if (typeof meta.id === "number") oldIdToNewId.set(meta.id, newId);
      }
      for (const entry of readdirSync(uploadDir)) {
        if (newIdByStagedName.has(entry)) continue;
        if (!statSync(join(uploadDir, entry)).isFile()) continue;
        registerStaged(entry, undefined);
      }
    }
    // 引用改写:把恢复进来的会话/设置/画廊里的 /api/files/<旧id>/content 指向新 id。
    // 旧实现完全不改写,是"恢复后图片错位/丢失"的根因之一(备份 2.0 调查)。
    if (oldIdToNewId.size > 0) {
      if (Array.isArray(state.conversations)) {
        state.conversations = rewritePcFileUrlsDeep(
          state.conversations as unknown as JsonValue,
          oldIdToNewId,
        ) as unknown as typeof state.conversations;
      }
      state.settings = rewritePcFileUrlsDeep(
        state.settings as unknown as JsonValue,
        oldIdToNewId,
      ) as unknown as typeof state.settings;
      if (Array.isArray(state.generatedImages)) {
        const rewritten = rewritePcFileUrlsDeep(
          state.generatedImages as unknown as JsonValue,
          oldIdToNewId,
        ) as unknown as typeof state.generatedImages;
        state.generatedImages = rewritten.map((img) =>
          typeof img.fileId === "number" && oldIdToNewId.has(img.fileId)
            ? { ...img, fileId: oldIdToNewId.get(img.fileId)! }
            : img,
        );
      }
      // 特性 B 产出账本:url 是 /api/files/<旧id>/content,fileId 是数字引用,两者都要改。
      if (Array.isArray(state.generatedMedia)) {
        const rewritten = rewritePcFileUrlsDeep(
          state.generatedMedia as unknown as JsonValue,
          oldIdToNewId,
        ) as unknown as typeof state.generatedMedia;
        state.generatedMedia = rewritten.map((media) =>
          typeof media.fileId === "number" && oldIdToNewId.has(media.fileId)
            ? { ...media, fileId: oldIdToNewId.get(media.fileId)! }
            : media,
        );
      }
    }
    // Skills are restored via importSkills() above; count them from the skills array if present.
    if (Array.isArray((body as { skills?: unknown }).skills)) {
      skillsImported = ((body as { skills?: unknown[] }).skills as unknown[]).length;
    }
    finalizeConversationImport();
    applySingleDefaultAssistantMigration(state);
    saveState();
    broadcastSettings();
    broadcastList();
  } catch (err) {
    console.warn("[import] pc-backup.json apply failed", err);
    rollbackRestore?.(err);
    throw err;
  }
  return { settingsImported, filesImported, skillsImported, conversationsImported, dbReadError, report };
}

export function applyAndroidZipBackupFromPath(zipPath: string, kelivoOptions?: Partial<KelivoSyncOptions> | KelivoSyncOptions): { settingsImported: boolean; filesImported: number; skillsImported: number; conversationsImported: number; dbReadError: string | null; report: ImportReport; origin?: "kelivo"; assistantsCreated?: number; assistantsMatched?: number; memoriesImported?: number; kelivoSummary?: Record<string, number> } {
  // Caller is expected to have already written the zip to disk (streamed from request.body
  // for the large-file path). We accept a path rather than a Buffer because users have
  // reported backups in the 1-10 GB range — buffering those in JS heap is not feasible.
  const tmpRoot = dirname(zipPath);
  const extractDir = join(tmpRoot, "extracted");
  rmSync(extractDir, { recursive: true, force: true });
  mkdirSync(extractDir, { recursive: true });
  if (process.platform === "win32") {
    const script = [
      "Add-Type -AssemblyName System.IO.Compression.FileSystem",
      `[System.IO.Compression.ZipFile]::ExtractToDirectory('${zipPath.replace(/'/g, "''")}', '${extractDir.replace(/'/g, "''")}')`,
    ].join("; ");
    const proc = Bun.spawnSync(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", script]);
    if (proc.exitCode !== 0) {
      const psError = new TextDecoder().decode(proc.stderr ?? new Uint8Array()).slice(0, 300);
      // .NET ZipFile 拒绝 Kelivo（Kotlin ZIP64 写入器）生成的归档，报「Split or spanned
      // archives are not supported」。Win10 1803+ 自带的 bsdtar 能正常解，用它兜底。
      rmSync(extractDir, { recursive: true, force: true });
      mkdirSync(extractDir, { recursive: true });
      const tarPath = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe");
      const tarProc = Bun.spawnSync([tarPath, "-xf", zipPath, "-C", extractDir]);
      if (tarProc.exitCode !== 0) {
        const tarError = new TextDecoder().decode(tarProc.stderr ?? new Uint8Array()).slice(0, 300);
        throw new Error(`Failed to extract backup zip: ${psError || tarError || "unknown error"}`);
      }
    }
  } else {
    const proc = Bun.spawnSync(["unzip", "-o", zipPath, "-d", extractDir]);
    if (proc.exitCode !== 0) {
      throw new Error(`Failed to extract backup zip: ${new TextDecoder().decode(proc.stderr ?? new Uint8Array()).slice(0, 300)}`);
    }
  }

  // Kelivo 移动端备份拦截。Kelivo 的 zip 根目录同样带 settings.json，若不先识别，
  // 下面的安卓合并路径会把 Kelivo 设置当成 RikkaHub 安卓设置混进 PC（字段同名者被
  // 覆盖），而 database/kelivo.db 又不会被当成会话库——结果设置被污染、对话全丢。
  // Kelivo 只导入助手、对话和记忆，不碰 providers/其它设置。
  if (isKelivoBackupDir(extractDir)) {
    const rollbackRestore = captureRestoreRollbackPoint();
    try {
      return applyKelivoZipFromExtractDir(extractDir, normalizeKelivoSyncOptions(kelivoOptions));
    } catch (err) {
      rollbackRestore(err);
      throw err;
    }
  }

  // PC-origin zip fast path: if pc-backup.json exists, this came from a PC export — restore
  // settings + generatedImages + memories + files metadata (from pc-backup.json) and
  // conversations (from rikka_hub.db), then re-link file bytes from upload/. logs/stats are
  // machine-local (in-memory / per-install accumulator) and are NOT carried in the backup.
  // The Android settings.json path below still exists for Android-origin zips, which don't
  // ship pc-backup.json.
  const pcBackupPath = join(extractDir, "pc-backup.json");
  if (existsSync(pcBackupPath)) {
    return applyPcBackupFromExtractDir(extractDir, pcBackupPath);
  }
  // R4-2:安卓 zip 合并路径同样覆盖回滚——settings 七层合并/附件注册/会话暂存任一步
  // 失败都不能留下半合并状态。段体原样抽出为独立函数,行为不变。
  const rollbackRestore = captureRestoreRollbackPoint();
  try {
    return applyAndroidOriginZipFromExtractDir(extractDir);
  } catch (err) {
    rollbackRestore(err);
    throw err;
  }
}

function applyAndroidOriginZipFromExtractDir(extractDir: string): { settingsImported: boolean; filesImported: number; skillsImported: number; conversationsImported: number; dbReadError: string | null; report: ImportReport } {
  let settingsImported = false;
  let filesImported = 0;
  let skillsImported = 0;
  let conversationsImported = 0;
  let dbReadError: string | null = null;
  const report = newImportReport();

  // 全面审查 5-6:安卓 zip 路径(settings 合并 + 文件注册 + 可选会话导入)同样先快照。
  snapshotStateJsonBeforeImport();

  const settingsPath = join(extractDir, "settings.json");
  if (existsSync(settingsPath)) {
    try {
      const raw = JSON.parse(readFileSync(settingsPath, "utf-8")) as Record<string, unknown>;
      // APP→PC 导入的 settings 合并(七层策略,灵活处理):
      //   1) ...app 基底:APP 全字段进来,含 PC 不认识的 APP 独有字段(customThemes / fastModelId /
      //      enableSuggestion / webServer* / backupReminderConfig 等),不漏。PC 运行时不读的多余字段
      //      原样保留,saveState 写回、PC→APP 回导还能用。
      //   2) 标量配置(默认模型选择 / 各类 prompt / 主题 / 布尔开关):PC 缺失或仍=出厂默认 = 用户没在
      //      PC 定制 → 采用 APP(APP 是主力端);PC 已定制 → 保 PC。pick() 同时判 null 和 ===。
      //   3) 含 apiKey 的集合(providers/asr/tts):mergeKeyedCollectionById——同 id 时 PC 已配 key 保 PC,
      //      PC 无 key 而 APP 有 → 采用 APP 条目(默认供应商两端共享固定 UUID,全新安装若无条件保 PC
      //      会把手机配好的 key/模型挡在门外,Linux 用户实测“覆盖不完全”),APP 独有条目追加。
      //      searchServices 单独处理——两端 id 都是随机生成(defaultSettings 用 id()、
      //      Android 用 Uuid.random()),mergeById 按 id 去重会翻倍,改按 type 去重(见 mergeSearchByType)。
      //   4) 用户内容集合(assistants/mcpServers/lorebooks/quickMessages/modeInjections/assistantTags):
      //      mergeById(APP, PC) APP 优先(改名/配置进来),PC 独有追加。id 是 UUID 且两端默认空,撞 id
      //      极罕见——MCP 凭证在 commonOptions.headers,撞 id 时可能丢 PC token,可接受。
      //   5) favoriteModels:元素是 model UUID(string)非 {id} 对象,用 Set 去重取并集。
      //   6) displaySetting / searchCommonOptions:对象 shallow merge,APP 字段进来、PC 独有保留;
      //      displaySetting.userNickname 非空、userAvatar 非 Dummy 才覆盖;chatFontFamily 永远保 PC
      //      (APP 是 enum 字符串、PC 是字体名,手机端字体 PC 未必安装)。
      //   7) webDav/s3:两端结构对齐后,PC 已配置保 PC、PC 空采用 APP(APP 也有此功能)。
      //      PC-only 顶层键(proxy/jwt/port/场景模型/备份范围/凭据等)见
      //      PC_ONLY_SETTINGS_PRESERVED_ON_ANDROID_IMPORT,整组以 PC 现值覆盖 APP 值。
      // 历史:{...PC,...APP} 浅合并丢 key;Plan B 全 PC 优先把 APP 同 id 助手/MCP/世界书挡在外面;
      //      三轮分流只覆盖 10 个集合,标量全走 PC 基底→默认模型/提示词/主题/收藏/标签全丢;七层方案补齐
      //      后又发现 searchServices 两端随机 id 致 mergeById 翻倍、webDav 误判 PC 独有被丢——本轮修正。
      const pc = state.settings;
      const app = raw as Record<string, JsonValue>;
      const defaults = defaultSettings();
      // 标量:APP 有该字段、且 PC 缺失(null)或仍=出厂默认 → 采用 APP;否则保 PC。APP 没该字段时保 PC。
      const pick = (key: string): unknown => {
        const pcVal = (pc as unknown as Record<string, unknown>)[key];
        if (!(key in app)) return pcVal;
        const defVal = (defaults as unknown as Record<string, unknown>)[key];
        return pcVal == null || pcVal === defVal ? app[key] : pcVal;
      };
      // searchServices 两端 id 都是随机生成(defaultSettings 用 id()、Android 用 Uuid.random()),mergeById
      // 按 id 去重会把 APP 的全部追加 → 搜索服务翻倍。改按 type 去重:同 type 时 APP 配了 apiKey 而 PC
      // 对应项没有 → 用 APP(把 key 带过来);否则保 PC;APP 独有 type 追加。无 type 的脏数据当独有项追加。
      const mergeSearchByType = (
        pcList: { type?: string; apiKey?: JsonValue; id: string }[],
        appList: { type?: string; apiKey?: JsonValue; id: string }[],
      ) => {
        // 已废弃搜索引擎(rikkahub)两端都跳过:APP 旧备份里可能仍带着,不该再合入 PC。
        const isSunset = (svc: { type?: string }) =>
          SUNSET_SEARCH_SERVICE_TYPES.has(String(svc.type ?? "").trim().toLowerCase());
        const result = [...pcList.filter((s) => !isSunset(s))];
        const typeToIdx = new Map<string, number>();
        result.forEach((s, i) => {
          const t = String(s.type ?? "");
          if (t && !typeToIdx.has(t)) typeToIdx.set(t, i);
        });
        for (const appSvc of appList) {
          const t = String(appSvc.type ?? "");
          if (t && isSunset(appSvc)) continue;
          if (!t) { result.push(appSvc); continue; }
          const idx = typeToIdx.get(t);
          if (idx === undefined) {
            typeToIdx.set(t, result.length);
            result.push(appSvc);
          } else if (String(appSvc.apiKey ?? "").trim() && !String(result[idx].apiKey ?? "").trim()) {
            result[idx] = appSvc; // APP 有 key、PC 没有 → 用 APP
          }
        }
        return result;
      };
      const mergedSearchServices = mergeSearchByType(
        (Array.isArray(pc.searchServices) ? pc.searchServices : []) as { type?: string; apiKey?: JsonValue; id: string }[],
        (Array.isArray(app.searchServices) ? app.searchServices : []) as { type?: string; apiKey?: JsonValue; id: string }[],
      );
      // searchServiceSelected 存的是数组下标,合并后顺序变了。PC 段在合并列表前部、顺序不变,故 PC 非默认
      // 时其索引仍有效直接保;PC=默认(0)= 用户没在 PC 选过 → 采用 APP 选中意图:取 APP 选中服务的 type
      // 在合并列表重新定位,找不到回退 0(脏数据 / APP 列表为空时兜底)。
      const resolveSearchSelected = (): number => {
        if (pc.searchServiceSelected !== defaults.searchServiceSelected) return pc.searchServiceSelected;
        const appIdx = Number(app.searchServiceSelected);
        const appList = (Array.isArray(app.searchServices) ? app.searchServices : []) as { type?: string }[];
        const targetType = String(appList[appIdx]?.type ?? "");
        if (!targetType) return 0;
        const found = mergedSearchServices.findIndex((s) => String(s.type ?? "") === targetType);
        return found >= 0 ? found : 0;
      };
      // displaySetting 两端字段不同(PC 有 uiFontFamilyCss/chatInputHeight,APP 有 showDateTimeInMessage/
      // 触觉/通知等)。shallow merge;身份字段 + chatFontFamily 做兜底。APP 的 userAvatar type 可能是
      // Android FQN(...Avatar.Dummy),rewriteAvatarsInSettings 后续转 PC 短格式,这里同时兜住 FQN 与短格式。
      // chatFontFamily:APP 是 enum 字符串(DEFAULT/MONOSPACE/CUSTOM)、PC 是字体名,且手机端字体 PC 未必
      // 安装,类型与可用性都不一致 → 永远保 PC,不接管 APP 值。
      const pcDisplay = (pc.displaySetting ?? {}) as Record<string, JsonValue>;
      const appDisplay = (app.displaySetting as Record<string, JsonValue> | undefined) ?? {};
      const mergedDisplay: Record<string, JsonValue> = { ...pcDisplay };
      for (const [k, v] of Object.entries(appDisplay)) {
        if (k === "userNickname") {
          if (typeof v === "string" && v.trim()) mergedDisplay.userNickname = v;
        } else if (k === "userAvatar") {
          const avatarType = String((v as Record<string, JsonValue> | null)?.type ?? "");
          if (v && !/\.Dummy$/i.test(avatarType) && avatarType.toLowerCase() !== "dummy") {
            mergedDisplay.userAvatar = v;
          }
        } else if (k === "chatFontFamily") {
          // 字体两端语义/可用性不同 → 保 PC
        } else if (PC_ONLY_DISPLAY_SETTING_FIELDS.has(k)) {
          // PC-only 显示项:正常 APP 备份导出时已剥离;手改 zip 夹带也不接管。
        } else {
          mergedDisplay[k] = v;
        }
      }
      // WebDavConfig 两端结构完全一致(url/username/password/path/items)。PC 已配置(url 非空)= PC 上
      // 验证过能用且含密钥 → 保 PC;PC 空(url 空)= 用户没在 PC 配过 → 采用 APP 的(主力端配置)。
      const mergedWebDav = String((pc.webDavConfig as unknown as Record<string, JsonValue> | null)?.url ?? "").trim()
        ? pc.webDavConfig
        : (app.webDavConfig ?? pc.webDavConfig);
      // S3Config 对齐 APP 后两端结构一致。PC 已配置(endpoint 非空)→ 保 PC;PC 空 → 采用 APP。
      const mergedS3 = String((pc.s3Config as unknown as Record<string, JsonValue> | null)?.endpoint ?? "").trim()
        ? pc.s3Config
        : (app.s3Config ?? pc.s3Config);
      const merged = {
        ...app,
        // PC-only 顶层设置:安卓不拥有这些键。无论 APP 备份是否夹带,一律以本机现值为准;
        // 清单与理由见 PC_ONLY_SETTINGS_PRESERVED_ON_ANDROID_IMPORT。
        ...preservePcOnlySettings(pc),
        dynamicColor: pick("dynamicColor"),
        themeId: pick("themeId"),
        developerMode: pick("developerMode"),
        enableWebSearch: pick("enableWebSearch"),
        chatModelId: pick("chatModelId"),
        // 快速模型:APP 2.4.16+ 的 settings 带 fastModelId 直接采;老 APP/老 PC 备份只有
        // titleModelId/suggestionModelId 时回退迁移(标题优先,其次建议,皆无则由 state-load 兜底 AUTO)。
        fastModelId: pick("fastModelId") ?? pick("titleModelId") ?? pick("suggestionModelId"),
        // 快速模型子功能开关:enableSuggestion 是 APP 原生字段(双向互通——手机关过建议,
        // PC 未定制时采纳 APP);titleGenerationEnabled 是 PC 先行字段,在 PC-only 清单里恒保 PC。
        enableSuggestion: pick("enableSuggestion"),
        translateModeId: pick("translateModeId"),
        imageGenerationModelId: pick("imageGenerationModelId"),
        ocrModelId: pick("ocrModelId"),
        compressModelId: pick("compressModelId"),
        translateThinkingBudget: pick("translateThinkingBudget"),
        titlePrompt: pick("titlePrompt"),
        translatePrompt: pick("translatePrompt"),
        suggestionPrompt: pick("suggestionPrompt"),
        ocrPrompt: pick("ocrPrompt"),
        compressPrompt: pick("compressPrompt"),
        selectedASRProviderId: pick("selectedASRProviderId"),
        selectedTTSProviderId: pick("selectedTTSProviderId"),
        assistantId: pick("assistantId"),
        providers: mergeAppProvidersIntoPc(pc.providers ?? [], (Array.isArray(app.providers) ? app.providers : []) as { id: string }[]),
        searchServices: mergedSearchServices,
        searchServiceSelected: resolveSearchSelected(),
        asrProviders: mergeKeyedCollectionById(pc.asrProviders ?? [], (Array.isArray(app.asrProviders) ? app.asrProviders : []) as { id: string }[]),
        ttsProviders: mergeKeyedCollectionById(pc.ttsProviders ?? [], (Array.isArray(app.ttsProviders) ? app.ttsProviders : []) as { id: string }[]),
        assistants: mergeById((Array.isArray(app.assistants) ? app.assistants : []) as any[], pc.assistants ?? []),
        mcpServers: mergeById((Array.isArray(app.mcpServers) ? app.mcpServers : []) as any[], pc.mcpServers ?? []),
        lorebooks: mergeById((Array.isArray(app.lorebooks) ? app.lorebooks : []) as any[], pc.lorebooks ?? []),
        quickMessages: mergeById((Array.isArray(app.quickMessages) ? app.quickMessages : []) as any[], pc.quickMessages ?? []),
        modeInjections: mergeById((Array.isArray(app.modeInjections) ? app.modeInjections : []) as any[], pc.modeInjections ?? []),
        assistantTags: mergeById((Array.isArray(app.assistantTags) ? app.assistantTags : []) as any[], pc.assistantTags ?? []),
        favoriteModels: Array.from(new Set([
          ...(Array.isArray(pc.favoriteModels) ? pc.favoriteModels : []),
          ...(Array.isArray(app.favoriteModels) ? (app.favoriteModels as string[]) : []),
        ])),
        displaySetting: mergedDisplay,
        searchCommonOptions: {
          ...(pc.searchCommonOptions ?? {}),
          ...((app.searchCommonOptions as Record<string, JsonValue> | undefined) ?? {}),
        },
        webDavConfig: mergedWebDav,
        s3Config: mergedS3,
      } as unknown as State["settings"];
      const adjusted = rewriteAvatarsInSettings(merged, ANDROID_AVATAR_TYPE_TO_PC, "to-pc");
      setState(normalizeState({ ...state, settings: adjusted as State["settings"] }));
      // Android 导入是合并语义,settings 步骤不触碰会话:normalizeState 会把 undefined
      // 归一化成 [],若留着它,后续 importAndroidConversations 会误把空数组当合并基底、
      // settings-only zip 的 finalize 会用 [] 清空用户全部会话(P0)。删掉恢复"无暂存"态。
      delete state.conversations;
      settingsImported = true;
    } catch (err) {
      console.warn("[import] failed to parse Android settings.json", err);
    }
  }

  // Copy upload/ files into pc-data/files/ with fresh ids and register them in state.files.
  // We do this BEFORE importing conversations so that the filename→PC-file-id map is
  // available when rewriting `file://…/upload/<uuid>.png` URLs embedded in message parts —
  // without that rewrite, the imported messages would all show "Failed to load image"
  // because the on-disk file was renamed from `<uuid>.png` to `<numeric-id>.png`.
  const androidFilenameToPcId = new Map<string, number>();
  const uploadDir = join(extractDir, "upload");
  if (existsSync(uploadDir)) {
    mkdirSync(filesDir, { recursive: true });
    // 批5 去重:此前每次安卓 zip 导入把 upload/ 全量追加注册(旧条目仍被消息引用,删不得),
    // 每 PC↔APP 往返一轮附件翻倍(用户实测 4 份 = 两轮)。现按内容 sha256 对照现有文件,
    // 命中即复用旧 id,只登记 filename→id 映射供 URL 改写。只对尺寸相同的候选计算 hash,
    // 避免每次导入都全量读一遍 files 目录。
    const existingBySize = new Map<number, { id: number; path: string }[]>();
    for (const f of state.files) {
      let p = f.path && existsSync(f.path) ? f.path : "";
      if (!p) {
        const ext = extname(f.fileName || "") || extname(f.path || "") || "";
        const fallback = join(filesDir, `${f.id}${ext}`);
        p = existsSync(fallback) ? fallback : "";
      }
      if (!p) continue;
      const size = statSync(p).size;
      const list = existingBySize.get(size) ?? [];
      list.push({ id: f.id, path: p });
      existingBySize.set(size, list);
    }
    const hashCache = new Map<string, string | null>();
    // 5-7:此前整读字节进内存再哈希/写盘,>2GiB 附件撞 Buffer 上限;改按路径流式哈希+内核级拷贝。
    const findExistingByContent = (size: number, srcPath: string): number | undefined => {
      const candidates = existingBySize.get(size);
      if (!candidates || candidates.length === 0) return undefined;
      const incomingHash = hashFileSha256(srcPath);
      if (incomingHash === null) return undefined;
      for (const c of candidates) {
        let h = hashCache.get(c.path);
        if (h === undefined) {
          h = hashFileSha256(c.path);
          hashCache.set(c.path, h);
        }
        if (h !== null && h === incomingHash) return c.id;
      }
      return undefined;
    };
    let dedupedFiles = 0;
    for (const entry of readdirSync(uploadDir)) {
      const srcPath = join(uploadDir, entry);
      const stats = statSync(srcPath);
      if (!stats.isFile()) continue;
      const existingId = findExistingByContent(stats.size, srcPath);
      if (existingId !== undefined) {
        androidFilenameToPcId.set(entry, existingId);
        dedupedFiles += 1;
        report.filesDeduped += 1;
        continue;
      }
      const fileId = state.nextFileId++;
      const ext = extname(entry) || "";
      const targetName = `${fileId}${ext}`;
      const targetPath = join(filesDir, targetName);
      copyFileSync(srcPath, targetPath);
      state.files.push({
        id: fileId,
        path: targetPath,
        fileName: entry,
        mime: guessMimeFromExt(ext),
        size: stats.size,
      });
      const list = existingBySize.get(stats.size) ?? [];
      list.push({ id: fileId, path: targetPath });
      existingBySize.set(stats.size, list);
      androidFilenameToPcId.set(entry, fileId);
      filesImported += 1;
    }
    if (dedupedFiles > 0) {
      console.log(`[import] upload 去重:${dedupedFiles} 个文件与现有内容一致,复用原条目`);
    }
  }
  // 专题3 H-1(导入侧):settings 里的安卓 file:///…/upload/<name> 引用(助手/用户头像等)
  // 改写成 PC 形态。此前只改写消息 parts,settings 漏改 → 头像指向安卓私有路径,PC 前端
  // 永远无法解析(APP→PC"头像丢失"根因)。必须在 upload 注册完成、文件名映射就绪后执行;
  // fileSchemeOnly 只动 file:// 形态,提示词普通文本不受影响。
  if (settingsImported && androidFilenameToPcId.size > 0) {
    state.settings = rewriteAndroidFileUrlsDeep(
      state.settings as unknown as JsonValue,
      androidFilenameToPcId,
      { fileSchemeOnly: true },
    ) as unknown as State["settings"];
  }

  importFontsDirIfPresent(extractDir);
  importMediaCreationDirIfPresent(extractDir);

  // Conversation history: Android stores them in a Room SQLite db (`rikka_hub.db`) with two
  // tables — ConversationEntity for metadata + message_node for the per-node messages array.
  // We open the file via Bun's native SQLite and rebuild PC's Conversation[] shape, which
  // happens to be a near-1:1 mapping because both sides serialize messages with the same
  // kotlinx.serialization-compatible JSON format. The filename map built from upload/ is
  // passed in so we can rewrite `file://…/upload/<uuid>.png` refs to `/api/files/<id>/content`.
  const dbPath = join(extractDir, "rikka_hub.db");
  if (existsSync(dbPath)) {
    try {
      conversationsImported = importAndroidConversations(extractDir, dbPath, androidFilenameToPcId, report);
      // Keep a copy of the original Android db for re-export. Open it first to
      // checkpoint any WAL data (Android exports with WAL that may contain schema
      // updates like identity_hash changes), then serialize the consolidated db.
      const cachedDbPath = join(dataDir, "rikka_hub_cached.db");
      try {
        const cacheDb = new Database(dbPath, { readonly: true });
        const bytes = cacheDb.serialize();
        cacheDb.close();
        writeFileSync(cachedDbPath, bytes);
      } catch { /* best-effort */ }
    } catch (err) {
      dbReadError = err instanceof Error ? err.message : String(err);
      report.dbReadError = dbReadError;
      console.warn("[import] failed to read Android SQLite database:", dbReadError);
    }
  }

  // skills/ — copy the directory tree verbatim into pc-data/skills/.
  const skillsSrc = join(extractDir, "skills");
  if (existsSync(skillsSrc) && skillsDir) {
    mkdirSync(skillsDir, { recursive: true });
    skillsImported = copyDirRecursive(skillsSrc, skillsDir);
  }

  finalizeConversationImport();
  applySingleDefaultAssistantMigration(state, { androidImportGuardOnly: true });
  saveState();
  broadcastSettings();
  broadcastList();

  // Clean up the extracted/ subdir; the caller owns and cleans tmpRoot (which still holds
  // the original streamed zip until they decide to remove the whole thing).
  rmSync(extractDir, { recursive: true, force: true });
  return { settingsImported, filesImported, skillsImported, conversationsImported, dbReadError, report };
}

/**
 * Reads `rikka_hub.db` (Android Room) and reconstructs PC `Conversation[]` entries by
 * joining ConversationEntity with message_node (ordered by node_index). Returns the count
 * of imported conversations.
 *
 * Conversations are merged into `state.conversations` by id — Android UUIDs effectively
 * never collide with PC-generated ones, so this is functionally an append. If the user
 * imports the same backup twice the second import overwrites prior copies (idempotent).
 *
 * The Android-side `messages` column is JSON `List<UIMessage>` serialized by kotlinx, which
 * matches PC's `Message` shape directly (role enum, parts/annotations/usage as JsonValue
 * passthroughs, ISO-string timestamps). We do shape-coercion as a defensive pass — bad rows
 * are skipped, not thrown, so a single corrupt node doesn't lose the rest of the history.
 */
/** 备份 2.0:读 PC 原生会话 dump 进暂存(state.conversations),替换语义。
 *  dump 两表结构与活库一致,loadAllConversationsFromDb 直读;FTS 由 finalize 的
 *  resetConversationsDbTo 统一重建。返回会话数(0 = 备份时确实无会话,仍是替换基底)。 */
function importPcConversationsDump(dumpPath: string): number {
  const db = new Database(dumpPath, { readonly: true });
  try {
    const conversations = loadAllConversationsFromDb(db);
    state.conversations = conversations;
    // B6-①a(format 2):pc_workspace 随行带回——PC→PC 恢复后工作区实体(权限档/信任态/类型)
    // 一并回来,不再悬空。按表存在性探测(不读 pc_dump_meta.format),老 dump(format 1,无该表)
    // 跳过、现有工作区原样保留。暂存 state.pcWorkspaces 由 finalize 随会话同事务重灌。
    const hasWorkspaceTable = db.query(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='pc_workspace'",
    ).get();
    if (hasWorkspaceTable) {
      state.pcWorkspaces = db.query("SELECT * FROM pc_workspace").all() as PcWorkspaceRow[];
    }
    return conversations.length;
  } finally {
    try { db.close(); } catch { /* best-effort:句柄随 GC 释放 */ }
  }
}

/** 安卓对齐批6:安卓 2.4.2 起备份 zip 含 fonts/(自定义聊天字体)。PC 不消费,只作忠实
 *  透传:导入落到 dataDir/fonts,导出原样打包,保证 APP→PC→APP 往返不丢。失败仅告警。 */
function importFontsDirIfPresent(extractDir: string): void {
  const src = join(extractDir, "fonts");
  if (!existsSync(src)) return;
  try {
    const dest = join(dataDir, "fonts");
    mkdirSync(dest, { recursive: true });
    const copied = copyDirRecursive(src, dest);
    console.log(`[import] fonts/ 透传 ${copied} 个文件`);
  } catch (err) {
    console.warn("[import] fonts/ 透传失败(不影响其他数据)", err);
  }
}

/** 安卓 media_creation/ 不透明目录导入:原样拷回 dataDir/media_creation,跳过 .partial 与
 *  符号链接,避免写入中文件/越界条目污染。 */
function importMediaCreationDirIfPresent(extractDir: string): void {
  const src = join(extractDir, "media_creation");
  if (!existsSync(src)) return;
  try {
    const dest = join(dataDir, "media_creation");
    const copyTree = (from: string, to: string): number => {
      mkdirSync(to, { recursive: true });
      let copied = 0;
      for (const entry of readdirSync(from, { withFileTypes: true })) {
        if (entry.name.endsWith(".partial")) continue;
        const sp = join(from, entry.name);
        const dp = join(to, entry.name);
        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) copied += copyTree(sp, dp);
        else if (entry.isFile()) { copyFileSync(sp, dp); copied += 1; }
      }
      return copied;
    };
    const copied = copyTree(src, dest);
    if (copied > 0) console.log(`[import] media_creation/ 保留 ${copied} 个文件`);
  } catch (err) {
    console.warn("[import] media_creation/ 导入失败(不影响其他数据)", err);
  }
}

/** PC 备份里的 provider-icons/ 缓存图标恢复：只接受受控缓存 id 文件名，落到 dataDir/provider-icons。 */
function importProviderIconsIfPresent(extractDir: string): void {
  const src = join(extractDir, "provider-icons");
  if (!existsSync(src)) return;
  try {
    mkdirSync(providerIconCacheDir, { recursive: true });
    let copied = 0;
    for (const entry of readdirSync(src)) {
      if (!isValidCachedIconId(entry)) continue;
      const source = join(src, entry);
      if (!statSync(source).isFile()) continue;
      copyFileSync(source, join(providerIconCacheDir, entry));
      copied += 1;
    }
    if (copied > 0) console.log(`[import] provider-icons/ 恢复 ${copied} 个文件`);
  } catch (err) {
    console.warn("[import] provider-icons/ 恢复失败(不影响其他数据)", err);
  }
}

/** 全局工作区指引(pc-data/ 直系上下文件,引擎中立)恢复:PC→PC 备份顶层只有
 *  导出端搬进去的四个候选名文件。候选序与导出端一致,首命中即恢复——多文件并存时
 *  恢复运行时会实际加载的那个(AGENTS.md 优先),与读取语义对齐,不复制被遮蔽的
 *  次选。安卓 zip 无这些文件,自然跳过。 */
function importGlobalAgentsIfPresent(extractDir: string): void {
  const candidates = ["AGENTS.md", "AGENTS.MD", "CLAUDE.md", "CLAUDE.MD"];
  for (const name of candidates) {
    const src = join(extractDir, name);
    try {
      if (!statSync(src).isFile()) continue;
      copyFileSync(src, join(dataDir, name));
      console.log(`[import] 全局工作区指引已恢复: ${name}`);
      return;
    } catch { /* 不存在/复制失败 → 试下一个候选 */ }
  }
}

function importAndroidConversations(extractDir: string, dbPath: string, androidFilenameToPcId: Map<string, number>, report: ImportReport): number {
  // SQLite resolves WAL siblings as `${dbfile}-wal` / `${dbfile}-shm`, but Android exports
  // them with the original (extension-less) database name `rikka_hub-wal` / `rikka_hub-shm`.
  // Without renaming, any uncommitted writes still sitting in the WAL are silently ignored.
  for (const [src, dest] of [
    ["rikka_hub-wal", "rikka_hub.db-wal"],
    ["rikka_hub-shm", "rikka_hub.db-shm"],
  ]) {
    const s = join(extractDir, src);
    const d = join(extractDir, dest);
    if (existsSync(s) && !existsSync(d)) {
      try { renameSync(s, d); } catch (err) { console.warn(`[import] WAL rename failed: ${err}`); }
    }
  }

  const db = new Database(dbPath, { readonly: true });
  try {
    // Use dynamic column access (SELECT *) so we don't blow up on older Android schemas
    // missing a column. Defaults are applied per-field below.
    const convRows = db.query("SELECT * FROM ConversationEntity").all() as Record<string, unknown>[];
    const nodeStmt = db.query("SELECT * FROM message_node WHERE conversation_id = ? ORDER BY node_index ASC");

    let imported = 0;
    const audited: Conversation[] = [];
    // DB-first + B1:合并基底二选一——PC zip 恢复路径已把备份会话放进 state.conversations
    // 暂存(替换语义,基底=备份内容);无暂存(Android zip 合并路径)则「逐会话流式合并」:
    // 只读现有会话的元数据(轻量)定序,会话节点按需逐会话从活库瞬时读、用完即放,绝不把
    // 全量会话文本一次性堆进内存(海量大库的「超级大导入」爆点正是这里,附件本就流式)。
    const mergeDb = getConversationsDb();
    const hasStaging = Array.isArray(state.conversations);
    const stagingList = hasStaging ? (state.conversations as Conversation[]) : null;
    const stagingIndexById = new Map<string, number>();
    stagingList?.forEach((conv, i) => stagingIndexById.set(conv.id, i));
    // 合并路径的现有会话按 updateAt 倒序当基底槽位(与旧全量方案的最终排序一致);
    // 命中备份的现有会话按需补节点并原位标记,保证「备份覆盖同 id」语义不变。
    const liveMetas = hasStaging ? [] : mergeDb ? listAllConversationMetas(mergeDb) : [];
    liveMetas.sort((a, b) => b.updateAt - a.updateAt);
    const liveIndexById = new Map<string, number>();
    liveMetas.forEach((meta, i) => liveIndexById.set(meta.id, i));
    const overwrittenLiveIndex = new Set<number>();
    const merged: Conversation[] = hasStaging
      ? (stagingList as Conversation[])
      : liveMetas.map((meta) => ({ ...meta, messages: [] }));

    for (const row of convRows) {
      const convId = String(row.id ?? "");
      if (!convId) continue;

      const nodeRows = nodeStmt.all(convId) as Record<string, unknown>[];
      const messageNodes: MessageNode[] = nodeRows.map((node) => {
        const rawMessages = typeof node.messages === "string" ? node.messages : "[]";
        let parsed: unknown[] = [];
        try {
          const decoded = JSON.parse(rawMessages);
          if (Array.isArray(decoded)) parsed = decoded;
        } catch {
          // B2:坏节点 JSON 此前静默吞成 [](该节点消息无声丢)。升级为可见计数。
          parsed = [];
          report.messageNodesUnreadable += 1;
        }
        const messages: Message[] = parsed
          .map(normalizeAndroidMessage)
          .filter((m): m is Message => m !== null)
          .map((m) => ({
            ...m,
            // Walk parts deeply and rewrite any Android upload paths into PC file refs. Done
            // per-message so a corrupted node only affects itself, not the whole conversation.
            parts: rewriteAndroidFileUrlsDeep(m.parts, androidFilenameToPcId) as MessagePart[],
          }));
        return {
          id: String(node.id ?? Bun.randomUUIDv7()),
          messages,
          selectIndex: typeof node.select_index === "number" ? node.select_index : 0,
        };
      });

      let chatSuggestions: string[] = [];
      try {
        const decoded = JSON.parse(typeof row.suggestions === "string" ? row.suggestions : "[]");
        if (Array.isArray(decoded)) chatSuggestions = decoded.filter((x): x is string => typeof x === "string");
      } catch { /* keep empty */ }

      // 专题9:安卓会话级注入绑定列(mode_injection_ids/lorebook_ids,JSON 数组字符串)。
      const parseIdArray = (value: unknown): string[] => {
        try {
          const decoded = JSON.parse(typeof value === "string" && value ? value : "[]");
          return Array.isArray(decoded) ? decoded.map((v) => String(v)) : [];
        } catch {
          return [];
        }
      };
      const conv: Conversation = {
        id: convId,
        assistantId: String(row.assistant_id ?? DEFAULT_ASSISTANT_ID) || DEFAULT_ASSISTANT_ID,
        systemPrompt: row.custom_system_prompt ? String(row.custom_system_prompt) : null,
        title: String(row.title ?? ""),
        messages: messageNodes,
        chatSuggestions,
        isPinned: row.is_pinned === 1 || row.is_pinned === true,
        createAt: Number(row.create_at ?? Date.now()),
        updateAt: Number(row.update_at ?? Date.now()),
        modeInjectionIds: parseIdArray(row.mode_injection_ids),
        lorebookIds: parseIdArray(row.lorebook_ids),
      };
      // S7:取最后一个选中消息上带 isContextCheckpoint 的节点作为会话窗口边界
      // (对齐安卓 ChatRequestFactory「indexOfLast { isContextCheckpoint }」)。
      for (let i = messageNodes.length - 1; i >= 0; i -= 1) {
        const node = messageNodes[i]!;
        const selected = node.messages[node.selectIndex] ?? node.messages[0];
        if (selected?.isContextCheckpoint === true) {
          conv.contextBoundaryMessageId = selected.id;
          break;
        }
      }

      const existingIdx = stagingIndexById.get(conv.id) ?? liveIndexById.get(conv.id);
      if (existingIdx !== undefined) {
        merged[existingIdx] = conv; // 同 id 覆盖(二次导入幂等),保持基底槽位
        if (!hasStaging) overwrittenLiveIndex.add(existingIdx);
      } else {
        merged.push(conv); // 备份独有条目追加,末尾统一按 updateAt 倒序归位
      }
      imported += 1;
      audited.push(conv);
    }

    // 合并路径:把按需补读节点的现有会话(元数据槽位,内容被覆盖的跳过)回填进结果,
    // 然后整体按 updateAt 倒序——与旧「全量 existingById → Array.from → sort」逐元素等价。
    if (!hasStaging) {
      for (let i = 0; i < liveMetas.length; i++) {
        if (overwrittenLiveIndex.has(i)) continue;
        merged[i] = { ...merged[i], messages: mergeDb ? loadConversationNodesFromDb(mergeDb, liveMetas[i].id) : [] };
      }
      merged.sort((a, b) => b.updateAt - a.updateAt);
    }
    // Re-sort by updateAt desc so the imported conversations land in the natural "most
    // recent first" order alongside any PC-side conversations the user already had.
    state.conversations = merged;

    // 助手记忆:上游 Room 28 起把逐条 MemoryEntity 改成 Markdown 文件表 memory_file
    // (assistant_id / path / content / updated_at,按助手一份 /profile.md)。按「表在场」
    // 探测、新表优先——否则 3.x 备份会静默丢全部记忆(上游桌面同源缺陷;
    // 本文件头「契约冻结」以 MemoryEntity 为前提写于 Room 27 时代,此处是显式申辩的偏离)。
    // 语义为"合并"(迁移场景,不覆盖 PC 已有记忆),按 (assistantId, content) 去重。
    try {
      const tableNames = new Set(
        (db.query("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name?: unknown }>)
          .map((row) => String(row.name ?? "")),
      );
      const flat: AssistantMemory[] = [];
      if (tableNames.has("memory_file")) {
        const rows = db.query("SELECT assistant_id, content FROM memory_file").all() as Record<string, unknown>[];
        for (const row of rows) {
          const assistantId = String(row.assistant_id ?? GLOBAL_MEMORY_ID) || GLOBAL_MEMORY_ID;
          for (const content of parseMemoryProfileMarkdown(String(row.content ?? ""))) {
            flat.push({ id: 0, assistantId, content, createdAt: 0, updatedAt: 0 });
          }
        }
      } else if (tableNames.has("MemoryEntity")) {
        const memoryRows = db.query("SELECT assistant_id, content FROM MemoryEntity").all() as Record<string, unknown>[];
        for (const row of memoryRows) {
          flat.push({
            id: 0,
            assistantId: String(row.assistant_id ?? GLOBAL_MEMORY_ID) || GLOBAL_MEMORY_ID,
            content: String(row.content ?? ""),
            createdAt: 0,
            updatedAt: 0,
          });
        }
      } else {
        console.warn("[import] 备份库缺少 memory_file / MemoryEntity 两张记忆表,跳过记忆导入");
      }
      if (flat.length > 0) {
        memoryStore.importFlatMemories(flat, "merge");
        invalidateContextSnapshots();
      }
    } catch (err) {
      console.warn("[import] failed to read memory tables:", err);
    }
    // S5:体检只统计本次真正写进来的会话;不改任何字段。
    report.contextAudit = auditConversationContext(audited);
    return imported;
  } finally {
    db.close();
  }
}

/**
 * Kelivo 移动端备份识别：manifest.json 声明 format=kelivo-backup，且带 database/kelivo.db。
 * 只做结构识别，不校验版本——低版本/高版本由后续 SQL 查询的列存在性自然兜底。
 */
function isKelivoBackupDir(extractDir: string): boolean {
  try {
    const manifestPath = join(extractDir, "manifest.json");
    if (!existsSync(manifestPath)) return false;
    const manifest = JSON.parse(readFileSync(manifestPath, "utf-8")) as Record<string, unknown>;
    // settings-only 包没有 database/kelivo.db，只凭 manifest 格式识别。
    return manifest.format === "kelivo-backup";
  } catch {
    return false;
  }
}

interface KelivoImportResult {
  assistantsMatched: number;
  assistantsCreated: number;
  conversationsImported: number;
  memoriesImported: number;
  providersImported: number;
  worldBooksImported: number;
  promptInjectionsImported: number;
  quickMessagesImported: number;
  searchServicesImported: number;
  skippedSearchTypes: string[];
  contextAudit: ContextAuditEntry[];
  settingsChanged: boolean;
  multiKeyProviders: number;
  oauthProviders: number;
  warnings: string[];
}

/**
 * Kelivo 备份导入入口。
 *
 * 用户在「数据管理 → Kelivo 同步」勾选的范围决定写什么：
 * - 对话：只按存档建/复用空白助手，不导入助手提示词；
 * - 助手：导入设置与提示词，但不自动带对话（对话是独立选项）；
 * - 记忆：助手记忆需要助手载体；未勾助手时建同名空白助手；
 * - 模型：provider + apiKey/baseUrl + 模型列表 + 全局所选模型；
 * - 世界书 / 提示词注入 / 快捷消息 / 搜索引擎：导入内容并恢复助手绑定。
 *
 * 助手按名称精确匹配（trim 后全等）。匹配到已有助手时绝不改写 enableMemory /
 * useGlobalMemory——记忆开关是用户的本地决定。
 *
 * 对话按 id 合并：同 id 覆盖（二次导入幂等），PC 独有会话保留；写入走 state.conversations
 * 暂存 + finalizeConversationImport() 统一重灌活库并重建 FTS。
 */
/** Kelivo 附件落地(S9):upload/ 目录 → PC 文件库,按 sha256 去重。
 *  返回映射的键同时包含 URI 里的编码段(asset_rows.path 的 /upload/<段>)与解码后的文件名,
 *  这样消息里 `kelivo-file:///upload/%E5%A6%84…` 与裸文件名两种写法都能命中。
 *  asset_rows 登记了但包里不存在的文件计入 filesMissing(引用保留,不静默删除)。 */
/** Kelivo 附件落地(S9):白名单根目录 → PC 文件库,按 sha256 去重。
 *  Kelivo 契约允许的根：upload/images/avatars/fonts/skills/workspaces/sessions。
 *  安全：只接受根目录下的普通文件，拒绝符号链接、目录和越界 realpath；
 *  asset_rows 里登记了但包里不存在的计入 filesMissing，不支持的 URI/异常条目计入 filesUnsupported。
 *  返回映射的键同时包含 `<root>/<解码文件名>`、`<root>/<URI 编码段>` 与 asset_rows 别名，
 *  upload 根额外保留裸文件名兼容旧调用。 */
function importKelivoAssets(
  extractDir: string,
  db: Database | null,
  report: ImportReport,
  onImported: () => void,
): Map<string, number> {
  const nameToId = new Map<string, number>();
  let extractReal = extractDir;
  try { extractReal = realpathSync(extractDir); } catch { /* 保留原样用于包含检查 */ }
  const diskEntries: Array<{ root: string; entry: string; srcPath: string; size: number }> = [];
  const diskByKey = new Map<string, { root: string; entry: string; srcPath: string; size: number }>();
  for (const root of KELIVO_ATTACHMENT_ROOTS) {
    const rootDir = join(extractDir, root);
    if (!existsSync(rootDir)) continue;
    let rootReal: string;
    try { rootReal = realpathSync(rootDir); } catch { report.filesUnsupported = (report.filesUnsupported ?? 0) + 1; continue; }
    if (!rootReal.startsWith(extractReal + sep)) { report.filesUnsupported = (report.filesUnsupported ?? 0) + 1; continue; }
    let dirents;
    try { dirents = readdirSync(rootDir, { withFileTypes: true }); } catch { continue; }
    for (const dirent of dirents) {
      const entry = String(dirent.name);
      if (!entry || entry === "." || entry === ".." || entry.includes("/") || entry.includes("\\")) {
        report.filesUnsupported = (report.filesUnsupported ?? 0) + 1;
        continue;
      }
      const srcPath = join(rootDir, entry);
      let stats;
      try { stats = lstatSync(srcPath); } catch { continue; }
      if (stats.isSymbolicLink() || !stats.isFile()) {
        report.filesUnsupported = (report.filesUnsupported ?? 0) + 1;
        continue;
      }
      let realPath: string;
      try { realPath = realpathSync(srcPath); } catch { report.filesUnsupported = (report.filesUnsupported ?? 0) + 1; continue; }
      if (!realPath.startsWith(rootReal + sep)) {
        report.filesUnsupported = (report.filesUnsupported ?? 0) + 1;
        continue;
      }
      const item = { root, entry, srcPath: realPath, size: stats.size };
      diskEntries.push(item);
      diskByKey.set(`${root}/${entry}`, item);
    }
  }
  const existingByHash = new Map<string, number>();
  for (const file of state.files) {
    const path = file.path && existsSync(file.path) ? file.path : "";
    if (!path) continue;
    const hash = hashFileSha256(path);
    if (hash) existingByHash.set(hash, file.id);
  }
  // 声明集合:asset_rows 的 path/thumbnail(按根目录+解码文件名归一化)+ 原始编码段别名。
  const assetRootRe = new RegExp(`(?:^|[/\\\\])(${KELIVO_ATTACHMENT_ROOTS.join("|")})[/\\\\]([^/\\\\?#]+)`);
  const declared = new Set<string>();
  const aliases = new Map<string, Set<string>>();
  const unsupportedRefs = new Set<string>();
  if (db) {
    try {
      const rows = db.query("SELECT path, thumbnail_path FROM asset_rows").all() as Array<{ path?: string; thumbnail_path?: string | null }>;
      for (const row of rows) {
        for (const uri of [row.path, row.thumbnail_path]) {
          const raw = String(uri ?? "").trim();
          if (!raw) continue;
          if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) && !/^kelivo-file:\/\//i.test(raw)) {
            unsupportedRefs.add(raw);
            continue;
          }
          const match = raw.match(assetRootRe);
          if (!match?.[1] || !match[2]) {
            unsupportedRefs.add(raw);
            continue;
          }
          const root = match[1].toLowerCase();
          const encoded = match[2];
          let decoded = encoded;
          try { decoded = decodeURIComponent(encoded); } catch { /* 保留原段 */ }
          if (!decoded || decoded === "." || decoded === ".." || decoded.includes("/") || decoded.includes("\\")) {
            unsupportedRefs.add(raw);
            continue;
          }
          const key = `${root}/${decoded}`;
          declared.add(key);
          const set = aliases.get(key) ?? new Set<string>();
          set.add(encoded);
          aliases.set(key, set);
        }
      }
    } catch {
      // 老版本没有 asset_rows:退化为扫目录(readdir 已取到)。
    }
  }
  if (unsupportedRefs.size > 0) report.filesUnsupported = (report.filesUnsupported ?? 0) + unsupportedRefs.size;
  // 缺失只按解码后的声明名统计一次(编码段与解码名是同一文件,不能重复计数)。
  for (const key of declared) {
    if (!diskByKey.has(key)) report.filesMissing = (report.filesMissing ?? 0) + 1;
  }
  mkdirSync(filesDir, { recursive: true });
  const sortedEntries = [...diskEntries].sort((left, right) => {
    const rootDelta = KELIVO_ATTACHMENT_ROOTS.indexOf(left.root as typeof KELIVO_ATTACHMENT_ROOTS[number])
      - KELIVO_ATTACHMENT_ROOTS.indexOf(right.root as typeof KELIVO_ATTACHMENT_ROOTS[number]);
    return rootDelta || left.entry.localeCompare(right.entry);
  });
  for (const item of sortedEntries) {
    const { root, entry, srcPath, size } = item;
    const hash = hashFileSha256(srcPath);
    const existingId = hash ? existingByHash.get(hash) : undefined;
    let fileId: number;
    if (existingId !== undefined) {
      fileId = existingId;
      report.filesDeduped += 1;
    } else {
      fileId = state.nextFileId++;
      const ext = extname(entry) || "";
      const targetPath = join(filesDir, `${fileId}${ext}`);
      copyFileSync(srcPath, targetPath);
      state.files.push({
        id: fileId,
        path: targetPath,
        fileName: entry,
        mime: guessMimeFromExt(ext),
        size,
      });
      if (hash) existingByHash.set(hash, fileId);
      onImported();
    }
    nameToId.set(`${root}/${entry}`, fileId);
    nameToId.set(`${root}/${encodeURIComponent(entry)}`, fileId);
    for (const alias of aliases.get(`${root}/${entry}`) ?? []) nameToId.set(`${root}/${alias}`, fileId);
    if (root === "upload") nameToId.set(entry, fileId);
  }
  return nameToId;
}

function applyKelivoZipFromExtractDir(extractDir: string, options: KelivoSyncOptions): {
  settingsImported: boolean; filesImported: number; skillsImported: number; conversationsImported: number;
  dbReadError: string | null; report: ImportReport; origin?: "kelivo";
  assistantsCreated?: number; assistantsMatched?: number; memoriesImported?: number;
  kelivoSummary?: Record<string, number>;
} {
  snapshotStateJsonBeforeImport();
  const report = newImportReport();
  const dbPath = join(extractDir, "database", "kelivo.db");
  const hasDb = existsSync(dbPath) && statSync(dbPath).isFile();
  let settingsJson: Record<string, unknown> = {};
  const settingsPath = join(extractDir, "settings.json");
  if (existsSync(settingsPath)) {
    try {
      const parsed = JSON.parse(readFileSync(settingsPath, "utf-8"));
      if (isRecord(parsed)) settingsJson = parsed;
    } catch (err) {
      console.warn("[import] Kelivo settings.json 解析失败(按空设置继续):", err);
    }
  }
  // S9:附件落地先于会话导入(消息 parts 的 kelivo-file:///<root>/… 需要映射才能改写)。
  let filesImported = 0;
  let kelivoFileMap = new Map<string, number>();
  try {
    let assetDb: Database | null = null;
    try {
      if (hasDb) assetDb = new Database(dbPath, { readonly: true });
      kelivoFileMap = importKelivoAssets(extractDir, assetDb, report, () => { filesImported += 1; });
    } finally {
      assetDb?.close();
    }
  } catch (err) {
    console.warn("[import] Kelivo 附件导入失败(消息引用原样保留):", err);
  }
  const result = importKelivoData(hasDb ? dbPath : null, options, kelivoFileMap, settingsJson);
  report.contextAudit = result.contextAudit;
  if (result.warnings.length > 0) report.kelivoWarnings = result.warnings;

  finalizeConversationImport();
  saveState();
  broadcastSettings();
  broadcastList();
  rmSync(extractDir, { recursive: true, force: true });
  console.log(
    `[import] Kelivo 备份：选项 ${Object.entries(options).filter(([, on]) => on).map(([key]) => key).join(",") || "none"}；` +
    `助手匹配 ${result.assistantsMatched} / 新建 ${result.assistantsCreated}，` +
    `对话 ${result.conversationsImported}，记忆 ${result.memoriesImported}，` +
    `供应商 ${result.providersImported}，世界书 ${result.worldBooksImported}，` +
    `注入 ${result.promptInjectionsImported}，快捷消息 ${result.quickMessagesImported}，搜索 ${result.searchServicesImported}`,
  );
  return {
    settingsImported: result.settingsChanged,
    filesImported,
    skillsImported: 0,
    conversationsImported: result.conversationsImported,
    dbReadError: null,
    report,
    origin: "kelivo",
    assistantsCreated: result.assistantsCreated,
    assistantsMatched: result.assistantsMatched,
    memoriesImported: result.memoriesImported,
    kelivoSummary: {
      assistantsMatched: result.assistantsMatched,
      assistantsCreated: result.assistantsCreated,
      conversations: result.conversationsImported,
      memories: result.memoriesImported,
      providers: result.providersImported,
      worldBooks: result.worldBooksImported,
      promptInjections: result.promptInjectionsImported,
      quickMessages: result.quickMessagesImported,
      searchServices: result.searchServicesImported,
      skippedSearchServices: result.skippedSearchTypes.length,
      multiKeyProviders: result.multiKeyProviders,
      oauthProviders: result.oauthProviders,
      unsupportedFiles: report.filesUnsupported ?? 0,
      missingFiles: report.filesMissing ?? 0,
      warnings: result.warnings.length,
    },
  };
}

/** 从 Kelivo schema v3+ 的库(或 settings-only 包的 settings.json)按选项读取并合并进 PC 状态。
 *  SQLite 行优先；DB 无该表/无行时退回 settings.json 实体。preference 同样 DB 优先、settings 兜底。 */
function importKelivoData(
  dbPath: string | null,
  options: KelivoSyncOptions,
  fileMap: Map<string, number> = new Map(),
  settingsJson: Record<string, unknown> = {},
): KelivoImportResult {
  const db = dbPath ? new Database(dbPath, { readonly: true }) : null;
  let importedConversations: Conversation[] = [];
  try {
    if (!Array.isArray(state.settings.assistants)) state.settings.assistants = [];
    if (!Array.isArray(state.settings.providers)) state.settings.providers = [];
    if (!Array.isArray(state.settings.lorebooks)) state.settings.lorebooks = [];
    if (!Array.isArray(state.settings.modeInjections)) state.settings.modeInjections = [];
    if (!Array.isArray(state.settings.quickMessages)) state.settings.quickMessages = [];
    if (!Array.isArray(state.settings.searchServices)) state.settings.searchServices = [];

    const settingValue = (key: string): unknown => {
      if (!(key in settingsJson)) return undefined;
      const raw = settingsJson[key];
      if (typeof raw !== "string") return raw;
      try { return JSON.parse(raw); } catch { return raw; }
    };
    const queryRows = (sql: string): Record<string, unknown>[] => {
      if (!db) return [];
      try { return db.query(sql).all() as Record<string, unknown>[]; } catch { return []; }
    };
    const prefValue = (key: string): unknown => {
      if (db) {
        try {
          const row = db.query("SELECT value FROM preference_rows WHERE key = ?").get(key) as { value?: string } | null;
          if (row?.value) {
            try { return JSON.parse(row.value); } catch { return row.value; }
          }
        } catch { /* 无偏好表 */ }
      }
      const fromSettings = settingValue(key);
      return fromSettings === undefined ? null : fromSettings;
    };
    const prefString = (key: string): string => {
      const value = prefValue(key);
      return typeof value === "string" ? value : "";
    };
    const entityRows = (
      sql: string,
      settingKey: string,
      kind: "rows" | "map",
    ): Array<{ id: string; payload: string }> => {
      const rows = queryRows(sql);
      if (rows.length > 0) {
        return rows.map((row) => ({
          id: String(row.id ?? row.provider_key ?? ""),
          payload: typeof row.payload === "string" ? row.payload : JSON.stringify(row.payload ?? {}),
        }));
      }
      const decoded = settingValue(settingKey);
      if (kind === "map" && isRecord(decoded)) {
        return Object.entries(decoded).map(([key, payload]) => ({
          id: key,
          payload: typeof payload === "string" ? payload : JSON.stringify(payload ?? {}),
        }));
      }
      if (kind === "rows" && Array.isArray(decoded)) {
        const result: Array<{ id: string; payload: string }> = [];
        for (const item of decoded) {
          if (!isRecord(item)) continue;
          if (typeof item.payload === "string" || isRecord(item.payload)) {
            const inner = isRecord(item.payload) ? item.payload : null;
            const rowId = kelivoText(item.id ?? inner?.id);
            result.push({
              id: rowId,
              payload: typeof item.payload === "string" ? item.payload : JSON.stringify(item.payload),
            });
            continue;
          }
          result.push({
            id: kelivoText(item.id),
            payload: JSON.stringify(item),
          });
        }
        return result;
      }
      return [];
    };

    // ── 模型设置：供应商 + 模型 + 全局所选模型 ─────────────────────────
    const kelivoModelMap = new Map<string, string>();
    let providersImported = 0;
    let multiKeyProviders = 0;
    let oauthProviders = 0;
    const kelivoWarnings: string[] = [];
    if (options.models) {
      let providerRows = entityRows(
        "SELECT provider_key AS id, payload FROM provider_rows ORDER BY sort_order",
        "provider_configs_v1",
        "map",
      );
      const orderRaw = prefValue("providers_order_v1");
      const order = Array.isArray(orderRaw) ? orderRaw.map(kelivoText).filter(Boolean) : [];
      if (order.length > 0) {
        const rank = new Map(order.map((key, index) => [key, index]));
        providerRows = providerRows
          .map((row, index) => ({ row, index }))
          .sort((left, right) => {
            const leftRank = rank.get(left.row.id) ?? Number.MAX_SAFE_INTEGER;
            const rightRank = rank.get(right.row.id) ?? Number.MAX_SAFE_INTEGER;
            return leftRank - rightRank || left.index - right.index;
          })
          .map((entry) => entry.row);
      }
      for (const row of providerRows) {
        const payload = parseKelivoPayload(row.payload);
        const providerKey = String(row.id || kelivoText(payload.id)).trim();
        if (!providerKey) continue;
        const hasMultiKeys = payload.multiKeyEnabled === true
          || (Array.isArray(payload.apiKeys) && payload.apiKeys.some((entry) => {
            const key = isRecord(entry) ? entry.key : entry;
            return kelivoText(key).trim().length > 0;
          }));
        if (hasMultiKeys) multiKeyProviders += 1;
        const oauthCreds = payload.oauthCredentials;
        const hasOAuth = kelivoText(payload.oauthProvider).trim().length > 0
          || (typeof oauthCreds === "string" ? oauthCreds.trim().length > 0 : isRecord(oauthCreds) && Object.keys(oauthCreds).length > 0);
        if (hasOAuth) oauthProviders += 1;
        // 只按稳定键匹配已有供应商：PLUS 导出的 providerKey 就是本地 UUID(id===providerKey)，Kelivo 原生包用 kelivo:<key>；绝不按名字静默重绑同名供应商。
        const existing = state.settings.providers.find((item) => item.id === providerKey || item.id === `kelivo:${providerKey}`);
        const mapped = mapKelivoProvider(payload, providerKey, existing);
        const index = state.settings.providers.findIndex((item) => item.id === mapped.provider.id);
        if (index >= 0) state.settings.providers[index] = mapped.provider;
        else state.settings.providers.push(mapped.provider);
        for (const [modelId, targetId] of mapped.modelIdByKelivoModel) {
          kelivoModelMap.set(`${providerKey}\u0000${modelId}`, targetId);
          const payloadKey = kelivoText(payload.id);
          if (payloadKey && payloadKey !== providerKey) kelivoModelMap.set(`${payloadKey}\u0000${modelId}`, targetId);
        }
        providersImported += 1;
      }
      if (multiKeyProviders > 0) {
        kelivoWarnings.push(`Kelivo 备份中有 ${multiKeyProviders} 个供应商配置了多 API Key；RikkaHub 无法表示多 Key 池，本次仅导入主 API Key`);
      }
      if (oauthProviders > 0) {
        kelivoWarnings.push(`Kelivo 备份中有 ${oauthProviders} 个供应商使用 OAuth 登录；RikkaHub 无法导入 OAuth 凭据，这些供应商需要重新登录授权`);
      }
      const resolveModelRef = (ref: unknown): string | null => {
        if (typeof ref !== "string" || !ref.includes("::")) return null;
        const index = ref.indexOf("::");
        return kelivoModelMap.get(`${ref.slice(0, index)}\u0000${ref.slice(index + 2)}`) ?? null;
      };
      const selected = resolveModelRef(prefString("selected_model_v1"));
      if (selected) state.settings.chatModelId = selected;
      const fast = resolveModelRef(prefString("title_model_v1")) ?? resolveModelRef(prefString("suggestion_model_v1")) ?? resolveModelRef(prefString("summary_model_v1"));
      if (fast) state.settings.fastModelId = fast;
      const translate = resolveModelRef(prefString("translate_model_v1"));
      if (translate) state.settings.translateModeId = translate;
      const ocr = resolveModelRef(prefString("ocr_model_v1"));
      if (ocr) state.settings.ocrModelId = ocr;
      const compress = resolveModelRef(prefString("compress_model_v1"));
      if (compress) state.settings.compressModelId = compress;
      const pinned = prefValue("pinned_models_v1");
      if (Array.isArray(pinned)) {
        const favorites = pinned.map(resolveModelRef).filter((value): value is string => Boolean(value));
        if (favorites.length) state.settings.favoriteModels = favorites;
      }
    }
    const resolveAssistantModel = (providerKey: string, modelId: string): string | null =>
      kelivoModelMap.get(`${providerKey}\u0000${modelId}`) ?? null;

    // ── 助手 ───────────────────────────────────────────────────────────
    const assistantRows = entityRows("SELECT id, payload FROM assistant_rows ORDER BY sort_order", "assistants_v1", "rows");
    const assistantPayload = new Map<string, Record<string, unknown>>();
    for (const row of assistantRows) {
      const payload = parseKelivoPayload(row.payload);
      const kelivoId = String(row.id || kelivoText(payload.id)).trim();
      if (kelivoId) assistantPayload.set(kelivoId, payload);
    }
    const assistantMap = new Map<string, string>();
    const existingByName = new Map<string, Assistant>();
    for (const assistant of state.settings.assistants) {
      const key = assistant.name.trim();
      if (key && !existingByName.has(key)) existingByName.set(key, assistant);
    }
    let assistantsMatched = 0;
    let assistantsCreated = 0;

    const findBlankAssistant = (name: string): Assistant | null =>
      state.settings.assistants.find((assistant) => assistant.name.trim() === name && !assistant.systemPrompt.trim()) ?? null;
    const ensureBlankAssistant = (kelivoId: string, fallbackName = "Kelivo 助手"): string => {
      const prior = assistantMap.get(kelivoId);
      if (prior) return prior;
      const payload = assistantPayload.get(kelivoId) ?? {};
      const name = kelivoText(payload.name).trim() || fallbackName;
      let target = findBlankAssistant(name);
      if (!target) {
        // S10:空白助手也要继承源侧上下文窗口(limitContextMessages/contextMessageSize),
        // 否则映射成默认 0 = 不限,长会话接着聊直接撞窗口。
        const fields = mapKelivoAssistantFields(payload, resolveAssistantModel);
        target = {
          ...defaultAssistant(),
          id: id(),
          name,
          systemPrompt: "",
          contextMessageLimit: fields.contextMessageLimit ?? 0,
        };
        state.settings.assistants.push(target);
        assistantsCreated += 1;
      }
      assistantMap.set(kelivoId, target.id);
      if (!existingByName.has(name)) existingByName.set(name, target);
      return target.id;
    };

    if (options.assistants) {
      for (const [kelivoId, payload] of assistantPayload) {
        const name = kelivoText(payload.name).trim() || "Kelivo 助手";
        const fields = mapKelivoAssistantFields(payload, resolveAssistantModel);
        // 未勾“模型设置”或模型无法解析时没有可靠 UUID；保留已有助手的模型绑定，
        // 而不是用 null 把用户的本地配置清掉。
        if (!options.models) delete fields.chatModelId;
        let target = existingByName.get(name);
        if (target) {
          assistantsMatched += 1;
          if (fields.chatModelId == null) delete fields.chatModelId;
          // 记忆开关不随 Kelivo 走：用户的本地决定优先。上下文窗口同理——本地已设的
          // 条数限制是用户对这台机器的显式配置,Kelivo 的「不限」不该把它冲成 0。
          Object.assign(target, fields, {
            enableMemory: target.enableMemory,
            useGlobalMemory: target.useGlobalMemory,
            contextMessageLimit: target.contextMessageLimit,
          });
        } else {
          target = { ...defaultAssistant(), ...fields, id: id(), name };
          state.settings.assistants.push(target);
          existingByName.set(name, target);
          assistantsCreated += 1;
        }
        assistantMap.set(kelivoId, target.id);
      }
    }

    const fallbackAssistantId = state.settings.assistants[0]?.id ?? DEFAULT_ASSISTANT_ID;

    // ── 世界书 ─────────────────────────────────────────────────────────
    const worldBookMap = new Map<string, string>();
    let worldBooksImported = 0;
    if (options.worldBooks) {
      const rows = entityRows("SELECT id, payload FROM world_book_rows ORDER BY sort_order", "world_books_v1", "rows");
      for (const row of rows) {
        const payload = parseKelivoPayload(row.payload);
        const mapped = mapKelivoWorldBook(payload);
        const kelivoId = String(row.id || mapped.id);
        const name = String(mapped.name ?? "");
        const existing = state.settings.lorebooks.find((item) => isRecord(item) && String(item.id) === kelivoId)
          ?? state.settings.lorebooks.find((item) => isRecord(item) && String(item.name ?? "").trim() === name && name);
        if (existing && isRecord(existing)) {
          Object.assign(existing, mapped);
          worldBookMap.set(kelivoId, String(existing.id));
        } else {
          state.settings.lorebooks.push(mapped as JsonValue);
          worldBookMap.set(kelivoId, String(mapped.id));
        }
        worldBooksImported += 1;
      }
    }

    // ── 提示词注入 ─────────────────────────────────────────────────────
    const injectionMap = new Map<string, string>();
    let promptInjectionsImported = 0;
    if (options.promptInjections) {
      const rows = entityRows("SELECT id, payload FROM instruction_injection_rows ORDER BY sort_order", "instruction_injections_v1", "rows");
      for (const row of rows) {
        const payload = parseKelivoPayload(row.payload);
        const mapped = mapKelivoInjection(payload);
        const kelivoId = String(row.id || mapped.id);
        const existing = state.settings.modeInjections.find((item) => isRecord(item) && String(item.id) === kelivoId);
        if (existing && isRecord(existing)) {
          Object.assign(existing, mapped);
          injectionMap.set(kelivoId, String(existing.id));
        } else {
          state.settings.modeInjections.push(mapped as JsonValue);
          injectionMap.set(kelivoId, String(mapped.id));
        }
        promptInjectionsImported += 1;
      }
    }

    // ── 快捷消息 ───────────────────────────────────────────────────────
    const quickMap = new Map<string, string>();
    const quickBindings = new Map<string, string[]>();
    const globalQuickIds: string[] = [];
    let quickMessagesImported = 0;
    if (options.quickMessages) {
      const rows = entityRows("SELECT id, payload FROM quick_phrase_rows ORDER BY sort_order", "quick_phrases_v1", "rows");
      for (const row of rows) {
        const payload = parseKelivoPayload(row.payload);
        const mapped = mapKelivoQuickPhrase(payload);
        if (!mapped) continue;
        const kelivoId = String(row.id || mapped.id);
        const existing = state.settings.quickMessages.find((item) => isRecord(item) && String(item.id) === kelivoId);
        const targetId = existing && isRecord(existing) ? String(existing.id) : String(mapped.id);
        if (existing && isRecord(existing)) Object.assign(existing, mapped);
        else state.settings.quickMessages.push(mapped as JsonValue);
        quickMap.set(kelivoId, targetId);
        quickMessagesImported += 1;
        if (payload.isGlobal === false && kelivoText(payload.assistantId)) {
          const targetAssistant = ensureBlankAssistant(kelivoText(payload.assistantId));
          quickBindings.set(targetAssistant, [...(quickBindings.get(targetAssistant) ?? []), targetId]);
        } else {
          globalQuickIds.push(targetId);
        }
      }
    }

    // ── 搜索引擎 ───────────────────────────────────────────────────────
    let searchServicesImported = 0;
    const skippedSearchTypes: string[] = [];
    if (options.searchServices) {
      const rows = entityRows("SELECT id, payload FROM search_service_rows ORDER BY sort_order", "search_services_v1", "rows");
      const importedIndexById = new Map<string, number>();
      for (const row of rows) {
        const payload = parseKelivoPayload(row.payload);
        const mapped = mapKelivoSearchService(payload);
        if (!mapped) {
          const type = kelivoText(payload.type);
          if (type) skippedSearchTypes.push(type);
          continue;
        }
        const existingIndex = state.settings.searchServices.findIndex((item) => isRecord(item) && String(item.type) === String(mapped.type));
        if (existingIndex >= 0) state.settings.searchServices[existingIndex] = mapped as JsonValue;
        else state.settings.searchServices.push(mapped as JsonValue);
        importedIndexById.set(kelivoText(payload.id), state.settings.searchServices.findIndex((item) => isRecord(item) && String(item.id) === String(mapped.id)));
        searchServicesImported += 1;
      }
      const selected = prefValue("search_selected_v1");
      if (typeof selected === "number" && selected >= 0) {
        const selectedRow = rows[selected];
        const selectedId = selectedRow ? kelivoText(parseKelivoPayload(selectedRow.payload).id) : "";
        const targetIndex = importedIndexById.get(selectedId);
        if (targetIndex != null && targetIndex >= 0) state.settings.searchServiceSelected = targetIndex;
      }
      const enabled = prefValue("search_enabled_v1");
      if (typeof enabled === "boolean") state.settings.enableWebSearch = enabled;
      const common = prefValue("search_common_v1");
      let commonParsed: unknown = common;
      if (typeof common === "string") {
        try { commonParsed = JSON.parse(common); } catch { commonParsed = null; }
      }
      if (isRecord(commonParsed) && typeof commonParsed.resultSize === "number") {
        state.settings.searchCommonOptions = { ...state.settings.searchCommonOptions, resultSize: commonParsed.resultSize };
      }
      state.settings.searchServiceSelected = Math.max(0, Math.min(
        state.settings.searchServiceSelected,
        state.settings.searchServices.length - 1,
      ));
    }

    // ── 助手级绑定（只在该类别被选中时恢复）─────────────────────────────
    const assistantById = new Map(state.settings.assistants.map((assistant) => [assistant.id, assistant]));
    const applyBindings = (prefKey: string, map: Map<string, string>, field: "modeInjectionIds" | "lorebookIds") => {
      const raw = prefValue(prefKey);
      let parsed: unknown = raw;
      if (typeof raw === "string") {
        try { parsed = JSON.parse(raw); } catch { return; }
      }
      if (!isRecord(parsed)) return;
      for (const [kelivoAssistantId, ids] of Object.entries(parsed)) {
        if (kelivoAssistantId === "__global__" || !Array.isArray(ids)) continue;
        const targetId = assistantMap.get(kelivoAssistantId);
        if (!targetId) continue;
        const target = assistantById.get(targetId);
        if (!target) continue;
        target[field] = uniqueStrings(ids.map((item) => map.get(String(item)) ?? ""));
      }
    };
    if (options.promptInjections) {
      applyBindings("instruction_injections_active_ids_by_assistant_v1", injectionMap, "modeInjectionIds");
    }
    if (options.worldBooks) {
      applyBindings("world_books_active_ids_by_assistant_v1", worldBookMap, "lorebookIds");
    }
    if (options.quickMessages && globalQuickIds.length > 0) {
      for (const assistantId of assistantMap.values()) {
        const target = assistantById.get(assistantId);
        if (target) target.quickMessageIds = uniqueStrings([...target.quickMessageIds, ...globalQuickIds]);
      }
    }
    if (options.quickMessages) {
      for (const [assistantId, ids] of quickBindings) {
        const target = assistantById.get(assistantId);
        if (target) target.quickMessageIds = uniqueStrings([...target.quickMessageIds, ...ids]);
      }
    }
    if (options.assistants) {
      const currentAssistant = prefString("current_assistant_id_v1");
      const mappedCurrent = currentAssistant ? assistantMap.get(currentAssistant) : undefined;
      if (mappedCurrent && assistantById.has(mappedCurrent)) state.settings.assistantId = mappedCurrent;
    }

    // ── 对话 ───────────────────────────────────────────────────────────
    let conversationsImported = 0;
    if (options.conversations && db) {
      const convRows = db.query(
        "SELECT id, title, assistant_id, created_at, updated_at, is_pinned, version_selections_json, chat_suggestions_json, truncate_index FROM conversation_rows ORDER BY created_at",
      ).all() as Record<string, unknown>[];
      const msgStmt = db.query("SELECT * FROM message_rows WHERE conversation_id = ? ORDER BY message_order");
      const partStmt = db.query(
        "SELECT revision_id, ordinal, kind, payload, created_at, updated_at FROM message_part_rows WHERE conversation_id = ? ORDER BY revision_id, ordinal",
      );

      const imported: Conversation[] = [];
      for (const row of convRows) {
        const convId = String(row.id ?? "");
        if (!convId) continue;
        const messageRows = msgStmt.all(convId) as Record<string, unknown>[];
        const partRows = partStmt.all(convId) as Record<string, unknown>[];
        const partsByRevision = new Map<string, Record<string, unknown>[]>();
        for (const part of partRows) {
          const revisionId = String(part.revision_id ?? "");
          const list = partsByRevision.get(revisionId) ?? [];
          list.push(part);
          partsByRevision.set(revisionId, list);
        }
        let selections: Record<string, unknown> = {};
        try {
          const parsed = JSON.parse(String(row.version_selections_json ?? "{}"));
          if (isRecord(parsed)) selections = parsed;
        } catch { /* 坏选择表 → 默认选最后一版 */ }
        const kelivoAssistantId = String(row.assistant_id ?? "");
        const assistantId = (kelivoAssistantId ? assistantMap.get(kelivoAssistantId) : undefined)
          ?? (kelivoAssistantId ? ensureBlankAssistant(kelivoAssistantId) : fallbackAssistantId);
        let chatSuggestions: string[] = [];
        try {
          const parsed = JSON.parse(String(row.chat_suggestions_json ?? "[]"));
          if (Array.isArray(parsed)) chatSuggestions = parsed.map(String).filter(Boolean);
        } catch { /* ignore */ }
        const nodes = buildKelivoNodes(messageRows, partsByRevision, selections).map((node) => ({
          ...node,
          // S9:把 kelivo-file:///upload/… 改写成 PC 的 /api/files/<id>/content;
          // 未命中的引用原样保留(缺附件由 filesMissing 显式报告,不静默删除)。
          messages: node.messages.map((msg) => ({
            ...msg,
            parts: rewriteKelivoFileUrlsDeep(msg.parts as unknown as JsonValue, fileMap) as unknown as MessagePart[],
          })),
        }));
        // Kelivo 的 truncate_index 是"扁平消息下标"(message_order 排序);换算成所在
        // 修订组后,以该组选中消息作为 PC 的会话边界。语义对齐 rikkelivo 的
        // _legacy_truncate_slot(message index → distinct-group count)。-1 = 未设置。
        let boundaryMessageId: string | null = null;
        const truncateIndex = Number(row.truncate_index ?? -1);
        if (Number.isFinite(truncateIndex) && truncateIndex >= 0) {
          const flat = [...messageRows].sort(
            (left, right) =>
              Number(left.message_order ?? 0) - Number(right.message_order ?? 0)
              || String(left.id ?? "").localeCompare(String(right.id ?? "")),
          );
          const target = flat[truncateIndex];
          if (target) {
            const groupKey = String(target.group_id || target.id || "");
            const orderedGroups = new Map<string, Record<string, unknown>[]>();
            for (const msg of messageRows) {
              const key = String(msg.group_id || msg.id || "");
              if (!key) continue;
              const list = orderedGroups.get(key) ?? [];
              list.push(msg);
              orderedGroups.set(key, list);
            }
            const groupOrder = Array.from(orderedGroups.entries()).sort((left, right) => {
              const orderOf = (rows: Record<string, unknown>[]) => Math.min(...rows.map((r) => Number(r.message_order ?? 0)));
              return orderOf(left[1]) - orderOf(right[1]);
            });
            const groupIndex = groupOrder.findIndex(([key]) => key === groupKey);
            const node = groupIndex >= 0 ? nodes[groupIndex] : undefined;
            const selected = node ? (node.messages[node.selectIndex] ?? node.messages[0]) : null;
            if (selected) boundaryMessageId = selected.id;
          }
        }
        imported.push({
          id: convId,
          assistantId,
          systemPrompt: null,
          title: String(row.title ?? ""),
          messages: nodes,
          chatSuggestions,
          isPinned: Number(row.is_pinned ?? 0) === 1,
          createAt: kelivoUsToMs(row.created_at),
          updateAt: kelivoUsToMs(row.updated_at),
          modeInjectionIds: [],
          lorebookIds: [],
          contextBoundaryMessageId: boundaryMessageId,
        });
      }

      // 合并：同 id 覆盖，PC 独有会话保留并按 updateAt 倒序归位。
      const liveDb = getConversationsDb();
      const merged = new Map<string, Conversation>();
      for (const meta of liveDb ? listAllConversationMetas(liveDb) : []) {
        merged.set(meta.id, { ...meta, messages: [] });
      }
      const overwritten = new Set<string>();
      for (const conv of imported) {
        merged.set(conv.id, conv);
        overwritten.add(conv.id);
      }
      if (liveDb) {
        for (const [convId, conv] of merged) {
          if (conv.messages.length === 0 && !overwritten.has(convId)) {
            merged.set(convId, { ...conv, messages: loadConversationNodesFromDb(liveDb, convId) });
          }
        }
      }
      state.conversations = Array.from(merged.values()).sort((a, b) => b.updateAt - a.updateAt);
      conversationsImported = imported.length;
      importedConversations = imported;
    }

    // ── 记忆 ───────────────────────────────────────────────────────────
    // 只取 active；RikkaHub 表达不了 Kelivo 的 type/relatedIds，映射为内容 + 时间 + 归属。
    // merge 语义按 (assistantId, content) 去重，二次导入不会翻倍。
    let memoriesImported = 0;
    if (options.memories) {
      let memRows = queryRows(
        "SELECT scope, assistant_id, content, entry_created_at, entry_updated_at, status FROM memory_entry_rows ORDER BY sort_order",
      );
      if (memRows.length === 0) {
        const settingsMemories = settingValue("memory_entries_v1");
        if (Array.isArray(settingsMemories)) {
          memRows = settingsMemories.filter(isRecord).map((item) => ({
            scope: item.scope,
            assistant_id: item.assistantId ?? item.assistant_id ?? null,
            content: item.content,
            entry_created_at: item.createdAt ?? item.entry_created_at ?? 0,
            entry_updated_at: item.updatedAt ?? item.entry_updated_at ?? 0,
            status: item.status,
          }));
        }
      }
      const existingKeys = new Set(memoryStore.exportFlat().map((m) => `${m.assistantId} ${m.content}`));
      const flat: AssistantMemory[] = [];
      for (const row of memRows) {
        if (String(row.status ?? "active") !== "active") continue;
        const content = String(row.content ?? "").trim();
        if (!content) continue;
        const scope = String(row.scope ?? "global");
        let targetId: string | undefined;
        if (scope === "global") targetId = GLOBAL_MEMORY_ID;
        else {
          const kelivoAssistantId = String(row.assistant_id ?? "");
          if (!kelivoAssistantId) continue;
          targetId = assistantMap.get(kelivoAssistantId) ?? ensureBlankAssistant(kelivoAssistantId);
        }
        if (!targetId) continue;
        const key = `${targetId} ${content}`;
        if (existingKeys.has(key)) continue;
        existingKeys.add(key);
        flat.push({
          id: 0,
          assistantId: targetId,
          content,
          createdAt: kelivoUsToMs(row.entry_created_at),
          updatedAt: kelivoUsToMs(row.entry_updated_at),
        });
      }
      // Kelivo 旧版助手记忆表（纯文本、无 scope）。新库可能为空，但老存档仍有数据；
      // 只在新库已选“记忆”时一并导入，避免漏掉升级前的历史。
      let legacyMemRows = queryRows(
        "SELECT assistant_id, payload, updated_at FROM assistant_memory_rows ORDER BY sort_order",
      );
      if (legacyMemRows.length === 0) {
        const legacySettings = settingValue("assistant_memories_v1");
        if (Array.isArray(legacySettings)) {
          legacyMemRows = legacySettings.filter(isRecord).map((item) => ({
            assistant_id: item.assistantId ?? item.assistant_id ?? "",
            payload: JSON.stringify({ content: item.content ?? "" }),
            updated_at: item.updatedAt ?? item.updated_at ?? item.createdAt ?? 0,
          }));
        }
      }
      for (const row of legacyMemRows) {
        const payload = parseKelivoPayload(row.payload);
        const content = String(payload.content ?? "").trim();
        if (!content) continue;
        const kelivoAssistantId = String(row.assistant_id ?? payload.assistantId ?? "");
        if (!kelivoAssistantId) continue;
        const targetId = assistantMap.get(kelivoAssistantId) ?? ensureBlankAssistant(kelivoAssistantId);
        const key = `${targetId} ${content}`;
        if (existingKeys.has(key)) continue;
        existingKeys.add(key);
        flat.push({
          id: 0,
          assistantId: targetId,
          content,
          createdAt: kelivoUsToMs(row.updated_at),
          updatedAt: kelivoUsToMs(row.updated_at),
        });
      }
      if (flat.length > 0) {
        memoryStore.importFlatMemories(flat, "merge");
        invalidateContextSnapshots();
      }
      memoriesImported = flat.length;
    }

    return {
      assistantsMatched,
      assistantsCreated,
      conversationsImported,
      memoriesImported,
      providersImported,
      worldBooksImported,
      promptInjectionsImported,
      quickMessagesImported,
      searchServicesImported,
      skippedSearchTypes,
      contextAudit: auditConversationContext(importedConversations),
      settingsChanged: providersImported + assistantsCreated + worldBooksImported + promptInjectionsImported + quickMessagesImported + searchServicesImported + assistantsMatched > 0,
      multiKeyProviders,
      oauthProviders,
      warnings: kelivoWarnings,
    };
  } finally {
    db?.close();
  }
}


/**
 * 把 Kelivo 的消息行按版本组装成 RikkaHub 节点。
 * Kelivo 的版本组约定：v0 的 group_id 为 NULL，v1+ 的 group_id 指向 v0 的 message id，
 * 因此用 `group_id || id` 作为组键。version_selections_json 的值是选中的 version（从 1 起），
 * 对应节点的 selectIndex。
 */
function buildKelivoNodes(
  messageRows: Record<string, unknown>[],
  partsByRevision: Map<string, Record<string, unknown>[]>,
  selections: Record<string, unknown>,
): MessageNode[] {
  const groups = new Map<string, Record<string, unknown>[]>();
  for (const row of messageRows) {
    const key = String(row.group_id || row.id || "");
    if (!key) continue;
    const list = groups.get(key) ?? [];
    list.push(row);
    groups.set(key, list);
  }
  const orderOf = (rows: Record<string, unknown>[]) => Math.min(...rows.map((r) => Number(r.message_order ?? 0)));
  const ordered = Array.from(groups.entries()).sort((a, b) => orderOf(a[1]) - orderOf(b[1]));

  const nodes: MessageNode[] = [];
  for (const [groupKey, members] of ordered) {
    members.sort((a, b) =>
      Number(a.version ?? 0) - Number(b.version ?? 0) ||
      Number(a.timestamp ?? 0) - Number(b.timestamp ?? 0));
    const messages = members.map((row) =>
      kelivoMessageToPc(row, partsByRevision.get(String(row.id ?? "")) ?? []));
    let selectIndex = messages.length - 1;
    const selectedVersion = Number(selections[groupKey]);
    if (Number.isFinite(selectedVersion)) {
      const index = members.findIndex((m) => Number(m.version ?? 0) === selectedVersion);
      if (index >= 0) selectIndex = index;
    }
    nodes.push({ id: Bun.randomUUIDv7(), messages, selectIndex });
  }
  return nodes;
}

/** Kelivo message_rows → PC Message（角色枚举、时间、用量、翻译）。 */
function kelivoMessageToPc(row: Record<string, unknown>, partRows: Record<string, unknown>[]): Message {
  const role: Message["role"] = String(row.role ?? "user").toLowerCase() === "assistant" ? "ASSISTANT" : "USER";
  const timestampUs = Number(row.timestamp ?? 0);
  const durationMs = Number(row.duration_ms ?? 0);
  let finishedAt: string | null = null;
  if (role === "ASSISTANT") {
    if (durationMs > 0) finishedAt = kelivoUsToIso(timestampUs + durationMs * 1000);
    else if (row.updated_at != null) finishedAt = kelivoUsToIso(row.updated_at);
  }
  const hasUsage = role === "ASSISTANT" && (
    row.prompt_tokens != null || row.completion_tokens != null || row.total_tokens != null
  );
  const usage = hasUsage
    ? {
        promptTokens: Number(row.prompt_tokens ?? 0),
        completionTokens: Number(row.completion_tokens ?? 0),
        totalTokens: Number(row.total_tokens ?? 0),
        cachedTokens: Number(row.cached_tokens ?? 0),
        ...(durationMs > 0 ? { durationMs } : {}),
      }
    : null;
  return {
    id: String(row.id ?? Bun.randomUUIDv7()),
    role,
    parts: partRows.flatMap((part) => kelivoPartToPc(part)),
    annotations: [],
    createdAt: kelivoUsToIso(timestampUs),
    finishedAt,
    modelId: row.model_id == null ? null : String(row.model_id),
    usage,
    translation: row.translation == null ? null : String(row.translation),
  };
}

/**
 * Kelivo part → PC part。
 * 已知：text / reasoning / tool_call / image / file；assistant_round_end 与 provider_auth_error
 * 是 Kelivo 的内部结构标记，PC 无对应槽位，直接跳过。未知类型跳过并留日志。
 */
function kelivoPartToPc(row: Record<string, unknown>): MessagePart[] {
  const kind = String(row.kind ?? "");
  const payload = String(row.payload ?? "");
  try {
    if (kind === "text") return [{ type: "text", text: payload }];
    if (kind === "reasoning") {
      return [{
        type: "reasoning",
        reasoning: payload,
        createdAt: kelivoUsToIso(row.created_at),
        finishedAt: kelivoUsToIso(row.updated_at),
      }];
    }
    if (kind === "tool_call") {
      const call = JSON.parse(payload) as Record<string, unknown>;
      const args = call.arguments;
      const content = call.content;
      return [{
        type: "tool",
        toolCallId: String(call.id ?? Bun.randomUUIDv7()),
        toolName: String(call.name ?? "tool"),
        input: typeof args === "string" ? args : JSON.stringify(args ?? {}),
        output: content == null || content === ""
          ? []
          : [{ type: "text", text: typeof content === "string" ? content : JSON.stringify(content) }],
        approvalState: { type: "auto" },
      }];
    }
    if (kind === "image") {
      const data = JSON.parse(payload) as Record<string, unknown>;
      const uri = String(data.uri ?? "");
      if (!uri) return [];
      return [{ type: "image", url: uri }];
    }
    if (kind === "file") {
      const data = JSON.parse(payload) as Record<string, unknown>;
      const uri = String(data.uri ?? "");
      if (!uri) return [];
      const fileName = String(data.name ?? "file");
      return [{
        type: "document",
        url: uri,
        fileName,
        mime: String(data.mime ?? "") || guessMimeFromExt(fileName),
      }];
    }
    if (kind === "assistant_round_end" || kind === "provider_auth_error") return [];
    console.warn(`[import][kelivo] 未知 part 类型 ${kind}，已跳过`);
  } catch (err) {
    console.warn(`[import][kelivo] part 解析失败（kind=${kind}）：${err instanceof Error ? err.message : String(err)}`);
  }
  return [];
}

/**
 * Defensive shape-coercion from Android UIMessage JSON to PC Message. Bad rows return null
 * (caller filters). Role enum is whitelisted to PC's 4 known values; anything else falls
 * back to "USER" rather than producing an unrecognized role.
 */
function normalizeAndroidMessage(raw: unknown): Message | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const role = typeof r.role === "string" ? r.role.toUpperCase() : "USER";
  const allowedRoles: Message["role"][] = ["USER", "ASSISTANT", "SYSTEM", "TOOL"];
  const mappedRole: Message["role"] = (allowedRoles as string[]).includes(role)
    ? (role as Message["role"])
    : "USER";
  return {
    id: typeof r.id === "string" ? r.id : Bun.randomUUIDv7(),
    role: mappedRole,
    parts: Array.isArray(r.parts) ? (r.parts as MessagePart[]) : [],
    annotations: Array.isArray(r.annotations) ? (r.annotations as JsonValue[]) : [],
    createdAt: typeof r.createdAt === "string" ? r.createdAt : new Date().toISOString(),
    finishedAt: typeof r.finishedAt === "string" ? r.finishedAt : null,
    modelId: typeof r.modelId === "string" ? r.modelId : null,
    usage: (r.usage ?? null) as JsonValue | null,
    translation: typeof r.translation === "string" ? r.translation : null,
    // S7:安卓上下文检查点随消息透传(缺省字段在安卓是 false;只有 true 才写)。
    ...(r.isContextCheckpoint === true ? { isContextCheckpoint: true } : {}),
  };
}

/** 导入备份收尾:中止所有流 + 清脏 + 重灌活库为暂存的 state.conversations,然后清空
 *  暂存与 working set。中止所有流 + 清脏防竞态(流式中导入备份:否则流式循环会继续
 *  upsert 旧节点进刚重灌的活库);清空 working set 防陈旧实例(导入前 checkout 的实例
 *  数据已作废,读到旧数据比读到空更危险)。 */
function finalizeConversationImport(): void {
  // D2:运行态代际 +1 先于一切清理。在途生成/后台任务/压缩在下一个异步边界发现代际
  // 失效后自行作废——即便导入原样恢复了同一会话 id,旧实例的写入也不得落到新库。
  bumpRuntimeEpoch();
  // 中止所有流(手动,不走 abortConversationGeneration 以免它 persist——马上要全量重灌)
  for (const conversationId of Array.from(generating.keys())) {
    generating.get(conversationId)?.abort();
  }
  generating.clear();
  // 审批/压缩/队列/steering/回复通道全部属于旧运行态:导入后这些键要么指向已作废的
  // 会话实例,要么等待永远不会到来的旧流回执。审批与压缩整体清空;队列清空并为
  // waitingReply 等待方 resolve null(IM 串行链不悬挂);steering 残留与回复通道
  // 记账随旧排队项 id 一同作废。
  awaitingApproval.clear();
  compressing.clear();
  clearAllMessageQueues();
  clearAllSteeringChannels();
  clearQueuedReplyBookkeeping();
  clearConvDirtyState();
  // 有暂存才重灌:PC 备份恢复(替换语义,含"备份无会话→清空")与 Android 库合并都会建立
  // 暂存;settings-only Android zip 无暂存,不触碰活库现有会话。
  const priorConvFileIds = new Set<number>();
  if (Array.isArray(state.conversations)) {
    const liveDb = getConversationsDb();
    if (liveDb) {
      try {
        collectConversationReferencedFileIds(liveDb, priorConvFileIds);
      } catch {
        /* 首次建库或内存态单测忽略 */
      }
    }
    snapshotConversationsDbBeforeImport();
    // B6-①a:工作区(dump format 2)随会话同事务重灌,保持"会话+其绑定工作区"原子替换。
    resetConversationsDbTo(state.conversations, state.pcWorkspaces);
    delete state.conversations; // 中转字段用完即清(State 类型注释有角色说明)
    delete state.pcWorkspaces;
  }
  clearWorkingSet();
  // 导入替换会话后:旧会话独占、新状态不再引用的附件经由单源裁决回收(备份里仍引用的保留)。
  if (priorConvFileIds.size > 0) {
    releaseUnreferencedFileIds(priorConvFileIds);
  }
  // R2-4:待发节点广播挂着旧实例引用,定时器触发会把导入前的陈旧帧广播出去,整表清空。
  clearAllPendingBroadcasts();
}

/** Stream an HTTP response body to a temp file (no in-JS-memory buffering) and route the
 *  saved file through applyAndroidZipBackupFromPath / applyBackupPayload as appropriate.
 *  Used by s3Restore + webDavRestore. Mirrors the local data/import streaming-path so
 *  multi-GB backups can be restored from cloud the same way they can from a local picker. */
export async function streamResponseToTempAndRestore(response: Response, fileName: string, onProgress?: (message: string, percent?: number) => void): Promise<void> {
  const tmpRoot = join(tempDir(), `rikkahub-restore-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  mkdirSync(tmpRoot, { recursive: true });
  const sanitized = fileName.replace(/[^A-Za-z0-9._\-]/g, "_") || "backup.zip";
  const onDiskName = sanitized.toLowerCase().endsWith(".zip") || sanitized.toLowerCase().endsWith(".json")
    ? sanitized
    : `${sanitized}.zip`;
  const onDiskPath = join(tmpRoot, onDiskName);
  const customJsBefore = customJsScriptSignatures(state.settings);
  try {
    const body = response.body;
    if (!body) throw new Error("Empty response body");
    const totalSize = Number(response.headers.get("Content-Length") || "0");
    let downloaded = 0;
    const writer = Bun.file(onDiskPath).writer();
    const reader = body.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        writer.write(value);
        downloaded += value.length;
        if (totalSize > 0) {
          const pct = Math.round(downloaded / totalSize * 100);
          onProgress?.(`正在下载 (${pct}%)`, pct);
        }
      }
    } finally {
      await writer.end();
    }
    onProgress?.("正在导入数据...");
    const magic = new Uint8Array(await Bun.file(onDiskPath).slice(0, 4).arrayBuffer());
    const isZip = magic.length >= 4 && magic[0] === 0x50 && magic[1] === 0x4B && magic[2] === 0x03 && magic[3] === 0x04;
    // B2:云端恢复把结构化降级报告存进 settings.lastRestoreReport,经设置 SSE 推到前端——
    // 流式恢复的「成功但跳过/降级了 N 项」不再只留在控制台。error 级失败仍走 onProgress 即时提示。
    let report = newImportReport();
    let restoreSource = "";
    if (isZip) {
      report = applyAndroidZipBackupFromPath(onDiskPath, state.settings.kelivoSyncOptions).report;
      restoreSource = "cloud-zip";
    } else {
      report = applyBackupPayload(JSON.parse(readFileSync(onDiskPath, "utf-8")));
      restoreSource = "cloud-json";
    }
    state.settings = { ...state.settings, lastRestoreReport: { finishedAt: new Date().toISOString(), source: restoreSource, ...report } };
    saveState();
    broadcastSettings();
    const customJsWarning = customJsImportWarning(customJsBefore, state.settings);
    if (customJsWarning) {
      console.warn(`[restore] ${customJsWarning}`);
      onProgress?.(customJsWarning);
    }
  } finally {
    try { rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* best-effort */ }
  }
}
