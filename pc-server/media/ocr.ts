// media/ocr.ts — OCR 引擎分发层 + DeepSeek 官方 OCR（POST /v1/tools/ocr）
//
// 引擎编排的唯一入口：调用方（图片通道 auxiliary.ts / 文档通道 extraction.ts）只问
// 「现在该用哪个引擎」「这个文件这个引擎吃不吃」，不各自拼凭据。五个引擎：
//   vision    —— 视觉模型（ocrModelId），不需要任何凭据，也是其它引擎失败时的回落目标
//   deepseek  —— DeepSeek 官方（本文件下半部分）
//   paddle    —— PaddleOCR 版面解析（media/ocr-paddle.ts）
//   paddle_vl —— PaddleOCR-VL（同端点、不同模型服务）
//   mineru    —— MinerU v4 精准解析（media/ocr-mineru.ts）
// 选择单源在 foundation/types/settings/ocr-config.ts。
// 协议权威 = https://api-docs.deepseek.com/zh-cn/api/ocr 与 /zh-cn/guides/ocr，要点（2026-11-18 核对）：
//   · multipart/form-data **只有 file 与 purpose 两个字段**，传入其他字段直接 400
//   · file 需带文件名；格式由文件实际内容判断——PDF / DOC(DOCX) / PPT(PPTX) / 图片
//     (PNG、JPEG、WebP、GIF、BMP、TIFF)
//   · purpose：text_recognition（不含图片的 Word/PPT 直接提取文字，其余逐页识别）、
//     rich_layout_recognition（所有文件都逐页识别）
//   · 限制：单文件 100 MiB（超出 413）、1000 页、上传 120 秒内完成、总时长 180 秒
//   · 响应：识别期间服务端持续发换行符保活，完成后整体是一个 JSON（前导换行属空白，可直接解析）
//     { id, object:"ocr.result", created, purpose, page_count, pages:[{index,text,finish_reason}], usage }
//   · **识别期失败仍是 HTTP 200**，响应体是 { error:{ message,… } }——必须显式认 error
//   · 计费 1.5 元/1000 页（按识别成功的 page_count），客户端断开不会取消识别、完成的照常计费
//   · 限速：单账号同时 15 个识别，与对话模型分开计
//
// 凭据口径（用户拍板）：这是 DeepSeek 官方服务，只填官方 API Key，不接聊天供应商的 Key、
// 不给中转地址；没填 Key 就等于功能不可用（明确报错，不静默回落）。
//
// 纪律：本模块只负责「怎么调官方 OCR 接口」，不做引擎选择与回落编排——那在
// conversations/auxiliary.ts（图片通道）与 files/extraction.ts（文档通道）。

import { existsSync } from "node:fs";
import type { JsonValue } from "../foundation/types";
import { fetchWithTimeout } from "../foundation/net";
import { state } from "../persistence/json-store";
import { textBody } from "../model-providers";
import { addLog } from "../api/logs";
import { normalizeOcrDocEngine, type OcrDocEngine } from "../foundation/types/settings/ocr-config";
import { isPaddleOcrFile, normalizePaddleOcrModel, recognizeWithPaddleOcr } from "./ocr-paddle";
import { recognizeWithMineru } from "./ocr-mineru";

export const DEEPSEEK_OCR_BASE = "https://api.deepseek.com";
export const DEEPSEEK_OCR_ENDPOINT = `${DEEPSEEK_OCR_BASE}/v1/tools/ocr`;
/** 官方单文件上限 100 MiB（超出直接 413，我们在上传前挡下并给中文说明）。 */
export const DEEPSEEK_OCR_MAX_BYTES = 100 * 1024 * 1024;
/** 官方总时长 180 秒（含上传+识别+返回）；客户端再多留 20 秒余量判超时。 */
const DEEPSEEK_OCR_TIMEOUT_MS = 200_000;

export type DeepSeekOcrPurpose = "text_recognition" | "rich_layout_recognition";

export interface DeepSeekOcrResult {
  /** 各页文本按页序拼好的整篇（页间空行，与本地 PDF 提取的拼接方式一致）。 */
  text: string;
  pageCount: number;
  /** finish_reason === "length" 的页码（该页文本被输出上限截断，不完整）。 */
  truncatedPages: number[];
  /** usage 三个 Token 数（官方明说仅供参考、不用于计费）。 */
  usage: JsonValue | null;
}

const OCR_IMAGE_EXTENSIONS: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/bmp": "bmp",
  "image/tiff": "tif",
};

/** 官方 OCR 图片白名单（按 mime）。 */
export function deepSeekOcrImageExtension(mime: string): string | null {
  return OCR_IMAGE_EXTENSIONS[String(mime || "").toLowerCase()] ?? null;
}

const OCR_DOCUMENT_NAME_RE = /\.(pdf|doc|docx|ppt|pptx)$/i;
const OCR_DOCUMENT_MIME_RE = /^(application\/pdf|application\/msword|application\/vnd\.openxmlformats-officedocument\.(wordprocessingml\.document|presentationml\.presentation))$/i;

/** 官方 OCR 文档白名单（按文件名或 mime）。EPUB/纯文本不在官方格式表里，永不走这条路。 */
export function isDeepSeekOcrDocument(fileName: string, mime: string): boolean {
  const name = String(fileName || "");
  if (OCR_DOCUMENT_NAME_RE.test(name)) return true;
  return OCR_DOCUMENT_MIME_RE.test(String(mime || "").toLowerCase());
}

export function normalizeDeepSeekOcrPurpose(value: unknown): DeepSeekOcrPurpose {
  return String(value ?? "").trim() === "rich_layout_recognition" ? "rich_layout_recognition" : "text_recognition";
}

/**
 * 当前选中的**文档解析引擎**(唯一入口)。注意它与「视觉模型」是两条并行通道:
 * 视觉模型永远由 ocrModelId 单独表达,不在这里。
 */
export function ocrDocEngineFromSettings(): OcrDocEngine {
  return normalizeOcrDocEngine(state.settings.ocrDocEngine);
}

/** 该文档解析引擎是否已配齐凭据。none 恒为 false(它表示"不用外部引擎")。 */
export function isOcrDocEngineConfigured(engine: OcrDocEngine = ocrDocEngineFromSettings()): boolean {
  const settings = state.settings;
  switch (engine) {
    case "deepseek":
      return String(settings.deepseekOcrApiKey ?? "").trim().length > 0;
    case "paddle":
      return String(settings.paddleOcrToken ?? "").trim().length > 0;
    case "mineru":
      return String(settings.mineruApiKey ?? "").trim().length > 0;
    case "none":
    default:
      return false;
  }
}

/** 引擎缺配置时的人话错误(不静默换引擎)。 */
export function ocrDocEngineMissingConfigMessage(engine: OcrDocEngine = ocrDocEngineFromSettings()): string {
  const where = "「设置 → 模型 › 场景模型 → OCR」";
  switch (engine) {
    case "deepseek":
      return `已选择 DeepSeek 文档解析，但未填写 DeepSeek API Key。请到${where}填写，或改用其它引擎`;
    case "paddle":
      return `已选择 PaddleOCR，但未填写 AI Studio Access Token。请到${where}填写`;
    case "mineru":
      return `已选择 MinerU，但 API Token 未填写。请到${where}填写`;
    default:
      return "";
  }
}

/** 引擎的显示名(日志/错误用)。 */
export function ocrDocEngineLabel(engine: OcrDocEngine = ocrDocEngineFromSettings()): string {
  switch (engine) {
    case "deepseek": return "DeepSeek 文档解析";
    case "paddle": return "PaddleOCR";
    case "mineru": return "MinerU";
    default: return "视觉模型";
  }
}

/** 兼容旧调用点:DeepSeek 引擎已就绪。 */
export function isDeepSeekOcrConfigured(): boolean {
  return ocrDocEngineFromSettings() === "deepseek" && String(state.settings.deepseekOcrApiKey ?? "").trim().length > 0;
}

/** 兼容旧调用点。 */
export function deepSeekOcrMissingKeyMessage(): string {
  return ocrDocEngineMissingConfigMessage("deepseek");
}

/** 兼容旧调用点:旧字段(仅迁移与展示用)。 */
export function isDeepSeekOcrRequested(): boolean {
  return state.settings.deepseekOcrEnabled === true;
}

function ocrFailureDetail(status: number, rawText: string): string {
  let message = "";
  try {
    const parsed = JSON.parse(rawText) as { error?: { message?: string } };
    message = String(parsed?.error?.message ?? "").trim();
  } catch {
    // 非 JSON 错误体：原文截断进错误信息
  }
  return message || rawText.slice(0, 300) || `HTTP ${status}`;
}

/**
 * 调一次官方 OCR。source 直接交给 FormData（Bun 的 file Blob 不上内存整份拷贝）；
 * bytes 只用于超限预检与日志。识别失败/超时也走这里抛错，返回的一定是有文本的结果。
 */
export async function recognizeWithDeepSeekOcr(input: {
  source: Blob | ArrayBuffer | Uint8Array;
  fileName: string;
  bytes?: number;
  label?: string;
  purpose?: DeepSeekOcrPurpose;
}): Promise<DeepSeekOcrResult> {
  const settings = state.settings;
  const apiKey = String(settings.deepseekOcrApiKey ?? "").trim();
  if (!apiKey) throw new Error(deepSeekOcrMissingKeyMessage());
  const size = input.bytes ?? (input.source instanceof Blob ? input.source.size : (input.source as ArrayBuffer | Uint8Array).byteLength);
  if (size > DEEPSEEK_OCR_MAX_BYTES) {
    throw new Error(`DeepSeek OCR 单文件不能超过 100 MiB（当前约 ${(size / 1024 / 1024).toFixed(1)} MiB）`);
  }
  const purpose = input.purpose ?? normalizeDeepSeekOcrPurpose(settings.deepseekOcrPurpose);
  const started = Date.now();
  const headers: Record<string, string> = { Authorization: `Bearer ${apiKey}` };
  // 官方文档：表单只有 file + purpose 两个字段，传入其他字段返回 400。
  const form = new FormData();
  form.append("purpose", purpose);
  form.append("file", input.source instanceof Blob ? input.source : new Blob([input.source instanceof Uint8Array ? new Uint8Array(input.source) : input.source]), input.fileName);
  const response = await fetchWithTimeout(DEEPSEEK_OCR_ENDPOINT, {
    method: "POST",
    headers,
    body: form,
    timeoutMs: DEEPSEEK_OCR_TIMEOUT_MS,
  });
  const rawText = await response.text();
  let raw: any = {};
  try {
    // 识别期间的保活换行属 JSON 前导空白，整体可直接解析。
    raw = rawText ? JSON.parse(rawText) : {};
  } catch {
    raw = {};
  }
  const pageCount = Number(raw?.page_count ?? (Array.isArray(raw?.pages) ? raw.pages.length : 0));
  addLog({
    providerId: "deepseek-ocr",
    providerName: "DeepSeek OCR",
    url: DEEPSEEK_OCR_ENDPOINT,
    ok: response.ok && !raw?.error,
    status: response.status,
    kind: "provider:ocr",
    durationMs: Date.now() - started,
    method: "POST",
    requestHeaders: headers,
    responseHeaders: Object.fromEntries(response.headers.entries()),
    requestBody: `multipart /v1/tools/ocr\npurpose=${purpose}\nfile=${input.label ?? input.fileName}\nblob=${size}B`,
    responseBody: textBody(rawText),
    error: response.ok && !raw?.error ? undefined : textBody(rawText),
  });
  if (!response.ok) throw new Error(`DeepSeek OCR failed (${response.status}): ${ocrFailureDetail(response.status, rawText)}`);
  // 识别开始后状态码已是 200：失败/超时体现在响应体的 error 里。
  if (raw?.error) {
    throw new Error(`DeepSeek OCR failed: ${String(raw.error?.message ?? raw.error).slice(0, 300)}`);
  }
  const pages = Array.isArray(raw?.pages) ? raw.pages : [];
  const truncatedPages: number[] = [];
  const texts: string[] = [];
  for (const page of pages) {
    const index = Number(page?.index ?? texts.length);
    const text = String(page?.text ?? "");
    if (String(page?.finish_reason ?? "") === "length") truncatedPages.push(index);
    if (text.trim()) texts.push(text);
  }
  return {
    text: texts.join("\n\n").trim(),
    // 官方按识别成功的页数计费；无 pages 时以 page_count 为准。
    pageCount: pageCount || texts.length,
    truncatedPages,
    usage: raw?.usage && typeof raw.usage === "object" ? (raw.usage as JsonValue) : null,
  };
}

/** 已存在的磁盘文件 → OCR（文档通道用；文件不在位时给人话错误，不抛 ENOENT）。
 *  Part 的 Content-Type 由 Bun.file 按扩展名推断，官方再看文件实际内容判断格式。 */
export async function recognizeFileWithDeepSeekOcr(path: string, fileName: string): Promise<DeepSeekOcrResult> {
  if (!existsSync(path)) throw new Error(`DeepSeek OCR 找不到文件：${fileName}`);
  const file = Bun.file(path);
  // Bun.file 本身就是 Blob：直接交给 FormData 流式上传，不把整份文件读进堆里
  // （提取迁到子进程的同一条理由——主进程不养大内存——在这里同样成立）。
  return recognizeWithDeepSeekOcr({
    source: file,
    fileName,
    bytes: file.size,
    label: fileName,
  });
}

/** data URL 图片 → OCR（图片通道用）。mime 不在官方白名单时返回 null，调用方回落视觉模型。 */
export async function recognizeDataUrlImageWithDeepSeekOcr(mime: string, base64Data: string, sourceLabel: string): Promise<DeepSeekOcrResult> {
  const extension = deepSeekOcrImageExtension(mime);
  if (!extension) {
    throw new Error(`DeepSeek OCR 不支持 ${mime || "未知"} 图片格式（官方支持 PNG、JPEG、WebP、GIF、BMP、TIFF）`);
  }
  const bytes = Buffer.from(base64Data, "base64");
  return recognizeWithDeepSeekOcr({
    source: new Blob([bytes], { type: mime }),
    fileName: `image.${extension}`,
    bytes: bytes.length,
    label: sourceLabel,
  });
}

// ── 统一引擎入口（图片通道 / 文档通道共用）────────────────────────────────
//
// 这两个函数是**唯一**的跨引擎入口：调用方只给文件，不关心底下是哪个服务。
// 返回 null 表示"这个引擎吃不了这种输入"，让调用方回落视觉模型——不同于凭据缺失
// （那是直接抛错，因为用户明确选了它，不该被悄悄换掉）。

export interface OcrTextResult {
  text: string;
  pageCount: number;
  /** 实际用到的文档解析引擎（调用方记录用）。 */
  engine: OcrDocEngine;
  /** 被输出上限截断的页码；只有 DeepSeek 会填。 */
  truncatedPages: number[];
}

/**
 * data URL 图片 → 文本（图片通道走文档解析引擎时用）。
 * 只支持「图片类」输入：PDF 等文档走 recognizeFileWithOcr。
 */
export async function recognizeImageWithOcr(input: {
  mime: string;
  base64Data: string;
  label: string;
}): Promise<OcrTextResult> {
  const engine = ocrDocEngineFromSettings();
  if (engine === "none") throw new Error("未选择文档解析引擎，请由调用方走视觉模型通道");
  if (!isOcrDocEngineConfigured(engine)) throw new Error(ocrDocEngineMissingConfigMessage(engine));

  if (engine === "deepseek") {
    const result = await recognizeDataUrlImageWithDeepSeekOcr(input.mime, input.base64Data, input.label);
    return { text: result.text, pageCount: result.pageCount, engine, truncatedPages: result.truncatedPages };
  }
  const bytes = new Uint8Array(Buffer.from(input.base64Data, "base64"));
  if (engine === "paddle") {
    // Paddle 官方只认 PDF 与常见位图;其它 mime 让它自己报错比本地猜更准。
    const extension = deepSeekOcrImageExtension(input.mime) ?? "png";
    const result = await recognizeWithPaddleOcr({
      token: String(state.settings.paddleOcrToken ?? ""),
      model: normalizePaddleOcrModel(state.settings.paddleOcrModel),
      bytes,
      fileName: `image.${extension}`,
      label: input.label,
    });
    return { text: result.text, pageCount: result.pageCount, engine, truncatedPages: [] };
  }
  // mineru:MinerU 判格式靠扩展名，这里按 mime 生成一个。
  const extension = deepSeekOcrImageExtension(input.mime) ?? "png";
  const result = await recognizeWithMineru({
    apiKey: String(state.settings.mineruApiKey ?? ""),
    modelVersion: String(state.settings.mineruModelVersion ?? "pipeline"),
    timeoutSeconds: Number(state.settings.mineruTimeoutSeconds ?? 600),
    bytes,
    fileName: `image.${extension}`,
    label: input.label,
  });
  return { text: result.text, pageCount: result.pageCount, engine, truncatedPages: [] };
}

/**
 * 磁盘文件 → 文本。文档通道的入口。
 * 引擎吃不了这个格式时返回 null（调用方保留本地解析结果）。
 */
export async function recognizeFileWithOcr(input: {
  path: string;
  fileName: string;
  mime: string;
}): Promise<OcrTextResult | null> {
  const engine = ocrDocEngineFromSettings();
  if (engine === "none") return null;
  if (!isOcrDocEngineConfigured(engine)) throw new Error(ocrDocEngineMissingConfigMessage(engine));
  if (!existsSync(input.path)) throw new Error(`OCR 找不到文件：${input.fileName}`);

  if (engine === "deepseek") {
    if (!isDeepSeekOcrDocument(input.fileName, input.mime)) return null;
    const result = await recognizeFileWithDeepSeekOcr(input.path, input.fileName);
    return { text: result.text, pageCount: result.pageCount, engine, truncatedPages: result.truncatedPages };
  }

  const file = Bun.file(input.path);
  if (engine === "paddle") {
    if (!isPaddleOcrFile(input.fileName, input.mime)) return null;
    const bytes = new Uint8Array(await file.arrayBuffer());
    const result = await recognizeWithPaddleOcr({
      token: String(state.settings.paddleOcrToken ?? ""),
      model: normalizePaddleOcrModel(state.settings.paddleOcrModel),
      bytes,
      fileName: input.fileName,
      label: input.fileName,
    });
    return { text: result.text, pageCount: result.pageCount, engine, truncatedPages: [] };
  }

  // mineru:MinerU 官方支持 pdf / doc(x) / ppt(x) / xls(x) / 图片 / html。
  if (!isMineruDocument(input.fileName, input.mime)) return null;
  const bytes = new Uint8Array(await file.arrayBuffer());
  const result = await recognizeWithMineru({
    apiKey: String(state.settings.mineruApiKey ?? ""),
    modelVersion: String(state.settings.mineruModelVersion ?? "pipeline"),
    timeoutSeconds: Number(state.settings.mineruTimeoutSeconds ?? 600),
    bytes,
    fileName: input.fileName,
    label: input.fileName,
  });
  return { text: result.text, pageCount: result.pageCount, engine, truncatedPages: [] };
}

const MINERU_DOCUMENT_NAME_RE = /\.(pdf|docx?|pptx?|xlsx?|png|jpe?g|webp|bmp|tiff?|html?)$/i;
const MINERU_DOCUMENT_MIME_RE = /^(application\/pdf|application\/msword|application\/vnd\.[a-z.]*|image\/[a-z+]+|text\/html)$/i;

/** MinerU 吃的格式比 DeepSeek 宽（含 Excel 与 HTML），EPUB/纯文本仍不在内。 */
export function isMineruDocument(fileName: string, mime: string): boolean {
  if (MINERU_DOCUMENT_NAME_RE.test(String(fileName || ""))) return true;
  return MINERU_DOCUMENT_MIME_RE.test(String(mime || "").toLowerCase());
}
