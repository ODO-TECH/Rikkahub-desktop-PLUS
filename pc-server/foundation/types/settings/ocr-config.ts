// foundation/types/settings/ocr-config.ts — OCR 的两条通道：视觉模型 与 文档解析。
//
// 这两件事在 2026-12-01 被用户明确要求**分开并立**（它们在语义上确实不同）：
//   · 视觉模型：用聊天模型本身读图，把图转成文字塞进上下文。它是「聊天模型看不见图」
//     时的备用通道，不需要任何凭据。对应设置 `ocrModelId`。
//   · 文档解析：把 PDF / 扫描件 / 图片交给外部服务做结构化提取，产出 markdown 或纯文本。
//     对应设置 `ocrDocEngine` + 各引擎凭据。
//
// 两条通道各自独立生效：图片通道优先用文档解析引擎（若配了），否则走视觉模型；
// 文档通道只认文档解析引擎。详见 media/ocr.ts 的编排注释。

/** 文档解析引擎。空串与未知值一律落 "none"（= 只用视觉模型，行为与引入前一致）。 */
export const OCR_DOC_ENGINES = ["none", "deepseek", "paddle", "mineru"] as const;
export type OcrDocEngine = (typeof OCR_DOC_ENGINES)[number];
export const DEFAULT_OCR_DOC_ENGINE: OcrDocEngine = "none";

/** 未知值收敛到 none，前端下拉因而永远有一个合法选中项。 */
export function normalizeOcrDocEngine(value: unknown): OcrDocEngine {
  const raw = String(value ?? "").trim().toLowerCase();
  return (OCR_DOC_ENGINES as readonly string[]).includes(raw) ? (raw as OcrDocEngine) : DEFAULT_OCR_DOC_ENGINE;
}

/** PaddleOCR 官方托管端点(固定,不给用户改)。常量放在本文件而非 media/ocr-paddle.ts,
 *  是因为前端设置页也要显示它——media/ 下的模块带 Bun/node 依赖,不能被浏览器构建拉进去。 */
export const PADDLE_OCR_JOBS_URL = "https://paddleocr.aistudio-app.com/api/v2/ocr/jobs";

/** PaddleOCR 官方模型名(与 SDK 的 Model 枚举逐字一致)。 */
export const PADDLE_OCR_MODELS = [
  "PP-OCRv6",
  "PP-StructureV3",
  "PaddleOCR-VL-1.6",
  "PaddleOCR-VL-1.5",
] as const;
export type PaddleOcrModel = (typeof PADDLE_OCR_MODELS)[number];
export const DEFAULT_PADDLE_OCR_MODEL: PaddleOcrModel = "PaddleOCR-VL-1.6";

/** 模型名归一:值域外落默认,容忍大小写与空白。 */
export function normalizePaddleOcrModel(value: unknown): PaddleOcrModel {
  const raw = String(value ?? "").trim();
  const hit = PADDLE_OCR_MODELS.find((model) => model.toLowerCase() === raw.toLowerCase());
  return hit ?? DEFAULT_PADDLE_OCR_MODEL;
}

/** MinerU 模型版本。pipeline 快且便宜,vlm 版面理解更强但慢。 */
export const MINERU_MODEL_VERSIONS = ["pipeline", "vlm"] as const;
export type MineruModelVersion = (typeof MINERU_MODEL_VERSIONS)[number];
export const DEFAULT_MINERU_MODEL_VERSION: MineruModelVersion = "pipeline";

/** MinerU 单任务轮询默认上限:MinerU 官方对 200 页文档给的是"几分钟",留 10 分钟余量。 */
export const DEFAULT_MINERU_TIMEOUT_SECONDS = 600;

export function normalizeMineruModelVersion(value: unknown): MineruModelVersion {
  const raw = String(value ?? "").trim().toLowerCase();
  return (MINERU_MODEL_VERSIONS as readonly string[]).includes(raw) ? (raw as MineruModelVersion) : DEFAULT_MINERU_MODEL_VERSION;
}

/** 轮询上限夹到 [30, 3600]:太短会把正常的长文档判死,太长则让失败任务白等一小时。 */
export function normalizeMineruTimeoutSeconds(value: unknown): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return DEFAULT_MINERU_TIMEOUT_SECONDS;
  return Math.min(3600, Math.max(30, Math.round(n)));
}

/**
 * 老库迁移。三个时代的字段要收敛到 `ocrDocEngine`：
 *   ① 最早只有 `deepseekOcrEnabled` 布尔（DeepSeek 是唯一的可选引擎）
 *   ② 之后有 `ocrEngine` 五值（vision / deepseek / paddle / paddle_vl / mineru）
 *   ③ 现在 `ocrDocEngine` 四值（none / deepseek / paddle / mineru），视觉模型独立成一行
 * 迁移只在 ocrDocEngine 还是空串时发生——用户一旦在新字段上有明确选择，就不再参考旧字段。
 */
export function migrateOcrDocEngine(
  savedDocEngine: unknown,
  legacyEngine: unknown,
  deepseekEnabled: boolean,
): OcrDocEngine {
  const raw = String(savedDocEngine ?? "").trim();
  if (raw) return normalizeOcrDocEngine(raw);
  // ② 时代的 ocrEngine：vision 等价于 none，paddle_vl 并入 paddle（现在是模型选择而非独立引擎）。
  const legacy = String(legacyEngine ?? "").trim().toLowerCase();
  if (legacy) {
    if (legacy === "vision") return "none";
    if (legacy === "paddle_vl") return "paddle";
    if ((OCR_DOC_ENGINES as readonly string[]).includes(legacy)) return legacy as OcrDocEngine;
  }
  // ① 时代：旧开关开着说明用户当时在用 DeepSeek 引擎。
  return deepseekEnabled ? "deepseek" : DEFAULT_OCR_DOC_ENGINE;
}