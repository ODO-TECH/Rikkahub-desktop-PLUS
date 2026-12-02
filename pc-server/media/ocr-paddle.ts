// media/ocr-paddle.ts — PaddleOCR 官方托管 API（异步 jobs）。
//
// 协议单源 = 官方 TypeScript SDK `@paddleocr/api-sdk@0.2.3` 的 dist 实现（2026-12-01 核对），
// 比文档页更可靠：
//   · 固定端点 `https://paddleocr.aistudio-app.com/api/v2/ocr/jobs`（无需用户自己部署）
//   · 认证 `Authorization: Bearer <AI Studio Access Token>`
//   · 提交：multipart/form-data
//       model           = 模型名（见 PADDLE_OCR_MODELS）
//       optionalPayload = JSON 字符串（各模型的调参，见下）
//       file            = 文件本体（带文件名）
//     也可用 JSON 提交 { fileUrl, model, optionalPayload }，但我们的附件在本地、没有公网
//     URL，所以恒走 multipart 直传。
//   · 响应 `{ code, msg, data: { jobId } }`
//   · 轮询 `GET .../jobs/{jobId}` → data.state ∈ pending|running|done|failed，
//     另有 data.extractProgress 与 data.errorMsg
//   · 完成取 `data.resultUrl.jsonUrl`（JSONL，每行一个分片结果）
//   · 结果形状按模型线不同：
//       OCR 线（PP-OCRv5/v6）        → result.ocrResults[].text
//       文档解析线（PP-StructureV3 / PaddleOCR-VL*）→ result.layoutParsingResults[].markdown.text
//
// 纪律：本模块只负责「怎么调 Paddle 官方接口」，引擎选择与回落编排在 media/ocr.ts。

import type { JsonValue } from "../foundation/types";
import { fetchWithTimeout } from "../foundation/net";
import { textBody } from "../model-providers";
import { addLog } from "../api/logs";

// 端点与模型清单的权威定义在 foundation/types/settings/ocr-config.ts(纯数据,前端也要用);
// 这里只 re-export,保证只有一处事实源。
export { DEFAULT_PADDLE_OCR_MODEL, PADDLE_OCR_JOBS_URL, PADDLE_OCR_MODELS, normalizePaddleOcrModel } from "../foundation/types/settings/ocr-config";
export type { PaddleOcrModel } from "../foundation/types/settings/ocr-config";
import {
  normalizePaddleOcrModel as normalizeModel,
  PADDLE_OCR_JOBS_URL as JOBS_URL,
} from "../foundation/types/settings/ocr-config";

/** OCR 线只做文字提取，没有 markdown/版面；文档解析线才产出 markdown。 */
const PADDLE_OCR_TEXT_ONLY_MODELS = new Set<string>(["PP-OCRv5", "PP-OCRv5-latin", "PP-OCRv6"]);

export function isPaddleOcrTextOnlyModel(model: string): boolean {
  return PADDLE_OCR_TEXT_ONLY_MODELS.has(model);
}

/** 提交 + 轮询的总预算：官方 SDK 默认 pollTimeout 600s，与 MinerU 同口径。 */
const PADDLE_OCR_POLL_TIMEOUT_MS = 600_000;
/** 单次 HTTP（提交/轮询/取结果）的超时。 */
const PADDLE_OCR_REQUEST_TIMEOUT_MS = 300_000;
/** 轮询间隔：SDK 是 1s 起步、×1.5 递增、5s 封顶。这里照抄这个曲线。 */
const PADDLE_OCR_POLL_START_MS = 1_000;
const PADDLE_OCR_POLL_MAX_MS = 5_000;
const PADDLE_OCR_POLL_FACTOR = 1.5;

export interface PaddleOcrResult {
  text: string;
  pageCount: number;
}

export interface PaddleOcrRequest {
  token: string;
  model: string;
  /** 文件字节 + 带扩展名的文件名。 */
  bytes: Uint8Array;
  fileName: string;
  label?: string;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** 各模型线的调参。默认值都取官方「能用的最好效果」一侧：
 *  - 文档解析：美化 markdown、开表格/公式/图表识别
 *  - OCR 线：只要文字，不做可视化（省传输） */
function paddleOptionalPayload(model: string): Record<string, JsonValue> {
  if (isPaddleOcrTextOnlyModel(model)) {
    return { useDocOrientationClassify: true, useDocUnwarping: true, visualize: false };
  }
  if (model === "PP-StructureV3") {
    return {
      useDocOrientationClassify: true,
      useDocUnwarping: true,
      useTableRecognition: true,
      useFormulaRecognition: true,
      useChartRecognition: true,
      prettifyMarkdown: true,
      visualize: false,
    };
  }
  // PaddleOCR-VL 系列
  return {
    useDocOrientationClassify: true,
    useDocUnwarping: true,
    useLayoutDetection: true,
    useChartRecognition: true,
    prettifyMarkdown: true,
    visualize: false,
  };
}

/** 统一信封：官方所有响应都是 { code, msg, data }。 */
interface PaddleEnvelope {
  code?: number;
  msg?: string;
  data?: any;
}

function parseEnvelope(rawText: string): PaddleEnvelope | null {
  try {
    const parsed = JSON.parse(rawText);
    return parsed && typeof parsed === "object" ? (parsed as PaddleEnvelope) : null;
  } catch {
    return null;
  }
}

function paddleFailureDetail(envelope: PaddleEnvelope | null, rawText: string, status: number): string {
  const msg = String(envelope?.msg ?? "").trim();
  const code = envelope?.code;
  if (msg) return code !== undefined ? `${msg}（code ${code}）` : msg;
  return String(rawText ?? "").slice(0, 300) || `HTTP ${status}`;
}

/**
 * 提交一份文件并等到解析完成，返回文本。
 * 整条链路（提交 → 轮询 → 取 JSONL）都在这里，任一步失败抛带上下文的错误。
 */
export async function recognizeWithPaddleOcr(input: PaddleOcrRequest): Promise<PaddleOcrResult> {
  const token = input.token.trim();
  if (!token) {
    throw new Error("PaddleOCR 未配置 AI Studio Access Token。请到「设置 → 模型 › 场景模型 → OCR」填写");
  }
  const model = normalizeModel(input.model);
  const started = Date.now();
  const label = input.label ?? input.fileName;
  const logBase = {
    providerId: "paddle-ocr",
    providerName: `PaddleOCR（${model}）`,
    kind: "provider:ocr" as const,
    method: "POST" as const,
    url: JOBS_URL,
  };

  // ── 1. 提交（multipart）──
  const form = new FormData();
  form.append("model", model);
  form.append("optionalPayload", JSON.stringify(paddleOptionalPayload(model)));
  form.append(
    "file",
    new Blob([input.bytes instanceof Uint8Array ? new Uint8Array(input.bytes) : input.bytes]),
    input.fileName,
  );
  const submitResponse = await fetchWithTimeout(JOBS_URL, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` },
    body: form,
    timeoutMs: PADDLE_OCR_REQUEST_TIMEOUT_MS,
  });
  const submitText = await submitResponse.text();
  const submitEnvelope = parseEnvelope(submitText);
  const submitOk = submitResponse.ok && Number(submitEnvelope?.code ?? 0) === 0;
  addLog({
    ...logBase,
    ok: submitOk,
    status: submitResponse.status,
    durationMs: Date.now() - started,
    requestHeaders: { Authorization: "Bearer ***" },
    responseHeaders: Object.fromEntries(submitResponse.headers.entries()),
    requestBody: `multipart /api/v2/ocr/jobs\nmodel=${model}\nfile=${label}\nbytes=${input.bytes.byteLength}`,
    responseBody: textBody(submitText),
    error: submitOk ? undefined : textBody(submitText),
  });
  if (!submitOk) {
    throw new Error(`PaddleOCR 提交失败：${paddleFailureDetail(submitEnvelope, submitText, submitResponse.status)}`);
  }
  const jobId = String(submitEnvelope?.data?.jobId ?? "");
  if (!jobId) throw new Error("PaddleOCR 提交响应里缺少 jobId");

  // ── 2. 轮询 ──
  const statusUrl = `${JOBS_URL}/${encodeURIComponent(jobId)}`;
  const deadline = Date.now() + PADDLE_OCR_POLL_TIMEOUT_MS;
  let interval = PADDLE_OCR_POLL_START_MS;
  let jsonUrl = "";
  let lastState = "";
  let pageCount = 0;
  while (Date.now() < deadline) {
    await sleep(interval);
    interval = Math.min(interval * PADDLE_OCR_POLL_FACTOR, PADDLE_OCR_POLL_MAX_MS);
    const pollResponse = await fetchWithTimeout(statusUrl, {
      headers: { Authorization: `Bearer ${token}` },
      timeoutMs: PADDLE_OCR_REQUEST_TIMEOUT_MS,
    });
    const pollText = await pollResponse.text();
    const pollEnvelope = parseEnvelope(pollText);
    if (!pollResponse.ok || Number(pollEnvelope?.code ?? 0) !== 0) {
      throw new Error(`PaddleOCR 轮询失败：${paddleFailureDetail(pollEnvelope, pollText, pollResponse.status)}`);
    }
    const data = pollEnvelope?.data ?? {};
    const state = String(data.state ?? "");
    lastState = state;
    const totalPages = Number(data?.extractProgress?.totalPages ?? 0);
    if (totalPages > 0) pageCount = totalPages;
    if (state === "failed") {
      const reason = String(data.errorMsg ?? "未知原因");
      addLog({
        ...logBase,
        url: statusUrl,
        ok: false,
        status: 200,
        durationMs: Date.now() - started,
        requestBody: `poll ${label}`,
        error: textBody(reason),
      });
      throw new Error(`PaddleOCR 解析失败：${reason}`);
    }
    if (state === "done") {
      jsonUrl = String(data?.resultUrl?.jsonUrl ?? "");
      break;
    }
  }
  if (!jsonUrl) {
    throw new Error(`PaddleOCR 解析超时（最后状态 ${lastState || "未知"}）`);
  }

  // ── 3. 取 JSONL 并抽文本 ──
  const resultResponse = await fetchWithTimeout(jsonUrl, { timeoutMs: PADDLE_OCR_REQUEST_TIMEOUT_MS });
  if (!resultResponse.ok) throw new Error(`PaddleOCR 结果下载失败（HTTP ${resultResponse.status}）`);
  const jsonl = await resultResponse.text();
  const parsed = parsePaddleJsonl(jsonl, model);
  addLog({
    ...logBase,
    url: jsonUrl,
    ok: parsed.text.length > 0,
    status: 200,
    durationMs: Date.now() - started,
    method: "GET",
    requestBody: `download ${label}`,
    responseBody: textBody(parsed.text.slice(0, 2000)),
    error: parsed.text.length > 0 ? undefined : textBody("结果里没有文本"),
  });
  console.log(`[ocr] PaddleOCR（${model}）${label} done: ${parsed.pageCount || pageCount} 页，${parsed.text.length} 字，${Date.now() - started}ms`);
  return { text: parsed.text, pageCount: parsed.pageCount || pageCount || 1 };
}

/**
 * 解析 JSONL 结果。两条模型线的键不同：
 *  - OCR 线：line.result.ocrResults[].text
 *  - 文档解析线：line.result.layoutParsingResults[].markdown.text
 * 逐行累加、跳过解析不了的行——一条坏行不该让整份文档作废。
 */
export function parsePaddleJsonl(jsonl: string, model: string): PaddleOcrResult {
  const textOnly = isPaddleOcrTextOnlyModel(model);
  const chunks: string[] = [];
  let pageCount = 0;
  for (const line of jsonl.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let item: any;
    try {
      item = JSON.parse(trimmed);
    } catch {
      continue;
    }
    const result = item?.result;
    if (!result || typeof result !== "object") continue;
    if (textOnly) {
      const entries = Array.isArray(result.ocrResults) ? result.ocrResults : [];
      for (const entry of entries) {
        const text = String(entry?.text ?? "").trim();
        if (text) chunks.push(text);
      }
    } else {
      const pages = Array.isArray(result.layoutParsingResults) ? result.layoutParsingResults : [];
      for (const page of pages) {
        const text = String(page?.markdown?.text ?? "").trim();
        if (text) chunks.push(text);
      }
    }
    if (Array.isArray(result.dataInfo?.pages)) pageCount = result.dataInfo.pages.length;
  }
  const text = chunks.join("\n\n").trim();
  return { text, pageCount: pageCount || chunks.length };
}

/** Paddle 官方吃 PDF 与常见位图；EPUB/纯文本/老 DOC 这类不在白名单内，永不送进来。 */
const PADDLE_IMAGE_NAME_RE = /\.(png|jpe?g|webp|bmp|tiff?)$/i;
const PADDLE_IMAGE_MIME_RE = /^image\/(png|jpe?g|webp|bmp|tiff?)$/i;

export function isPaddleOcrFile(fileName: string, mime: string): boolean {
  if (/\.pdf$/i.test(String(fileName || ""))) return true;
  if (String(mime || "").toLowerCase() === "application/pdf") return true;
  return PADDLE_IMAGE_NAME_RE.test(String(fileName || "")) || PADDLE_IMAGE_MIME_RE.test(String(mime || "").toLowerCase());
}