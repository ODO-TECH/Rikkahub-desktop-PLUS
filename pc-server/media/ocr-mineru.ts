// media/ocr-mineru.ts — MinerU v4 精准解析 API。
//
// 协议（2026-12-01 核对 https://mineru.net/apiManage/docs）：
//   · 认证 `Authorization: Bearer <token>` + `Content-Type: application/json`
//   · **本地文件**走三步（这是我们的路径，用户拍板本地直传）：
//       1. POST /api/v4/file-urls/batch   body { files:[{name}], model_version, ... }
//          → { data: { batch_id, file_urls: [ "<OSS 预签名上传地址>" ] } }
//       2. PUT 文件字节到 file_urls[0]（**不带 Content-Type**，OSS 预签名对 header 敏感）
//       3. 上传完即自动建任务；GET /api/v4/extract-results/batch/{batch_id} 轮询，
//          data.extract_result[0].state ∈ pending/running/done/failed/waiting-file
//   · 完成后 data.extract_result[0].full_zip_url 是一个 zip，里面有 full.md 与 JSON
//   · 限制：单文件 200 MB / 200 页；同步接口对超大文件不适用，故一律走异步任务
//
// 为什么不用 `POST /api/v4/extract/task`（提交 URL 那条）：它要求 MinerU 的服务端能
// 访问到该 URL，而我们的附件在本地数据目录里，没有公网地址（与 Paddle 同一理由）。
//
// 纪律：本模块只负责「怎么调 MinerU」，引擎选择与回落编排在 media/ocr.ts。

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JsonValue } from "../foundation/types";
import { fetchWithTimeout } from "../foundation/net";
import { textBody } from "../model-providers";
import { addLog } from "../api/logs";
import { withZipFile } from "../files/zip-file";

const MINERU_BASE = "https://mineru.net";
const MINERU_APPLY_URLS = `${MINERU_BASE}/api/v4/file-urls/batch`;
const MINERU_BATCH_RESULT = (batchId: string) => `${MINERU_BASE}/api/v4/extract-results/batch/${encodeURIComponent(batchId)}`;
/** MinerU 官方上限 200 MB。 */
export const MINERU_MAX_BYTES = 200 * 1024 * 1024;
/** 元数据请求（申请上传链接 / 轮询）的超时；真正的解析耗时靠轮询间隔承担。 */
const MINERU_META_TIMEOUT_MS = 30_000;
/** 上传大文件给的余量（200MB 在慢速上行下可能要几分钟）。 */
const MINERU_UPLOAD_TIMEOUT_MS = 600_000;
/** 轮询间隔：官方文档建议 5–10 秒，取 5 秒（小文件通常十几秒就出结果）。 */
const MINERU_POLL_INTERVAL_MS = 5_000;

export interface MineruOcrResult {
  text: string;
  pageCount: number;
}

export interface MineruOcrRequest {
  apiKey: string;
  modelVersion: string;
  timeoutSeconds: number;
  /** 文件字节 + 带扩展名的文件名（MinerU 靠扩展名判格式）。 */
  bytes: Uint8Array;
  fileName: string;
  label?: string;
}

interface MineruEnvelope {
  code?: number;
  msg?: string;
  data?: any;
}

function mineruFailureDetail(envelope: MineruEnvelope | null, rawText: string, status: number): string {
  const msg = String(envelope?.msg ?? "").trim();
  const code = envelope?.code;
  if (msg) return code !== undefined ? `${msg}（code ${code}）` : msg;
  return String(rawText ?? "").slice(0, 300) || `HTTP ${status}`;
}

function parseEnvelope(rawText: string): MineruEnvelope | null {
  try {
    const parsed = JSON.parse(rawText);
    return parsed && typeof parsed === "object" ? (parsed as MineruEnvelope) : null;
  } catch {
    return null;
  }
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * 解析一份文件。整条链路（申请链接 → 上传 → 轮询 → 下 zip → 取 full.md）都在这里，
 * 任一步失败都抛出带上下文的错误，由上层决定回落。
 */
export async function recognizeWithMineru(input: MineruOcrRequest): Promise<MineruOcrResult> {
  const apiKey = input.apiKey.trim();
  if (!apiKey) throw new Error("MinerU 未配置 API Token。请到「设置 → 模型 → 场景模型设置 → OCR」填写");
  const size = input.bytes.byteLength;
  if (size > MINERU_MAX_BYTES) {
    throw new Error(`MinerU 单文件不能超过 200 MiB（当前约 ${(size / 1024 / 1024).toFixed(1)} MiB）`);
  }
  const started = Date.now();
  const headers = { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` };
  const label = input.label ?? input.fileName;
  const logBase = {
    providerId: "mineru",
    providerName: "MinerU",
    kind: "provider:ocr" as const,
    method: "POST" as const,
  };

  // ── 1. 申请上传链接（顺带把解析参数带过去，上传完自动建任务）──
  const applyBody: Record<string, JsonValue> = {
    files: [{ name: input.fileName }],
    model_version: input.modelVersion || "pipeline",
    enable_formula: true,
    enable_table: true,
  };
  const applyResponse = await fetchWithTimeout(MINERU_APPLY_URLS, {
    method: "POST",
    headers,
    body: JSON.stringify(applyBody),
    timeoutMs: MINERU_META_TIMEOUT_MS,
  });
  const applyText = await applyResponse.text();
  const applyEnvelope = parseEnvelope(applyText);
  const applyOk = applyResponse.ok && Number(applyEnvelope?.code ?? -1) === 0;
  addLog({
    ...logBase,
    url: MINERU_APPLY_URLS,
    ok: applyOk,
    status: applyResponse.status,
    durationMs: Date.now() - started,
    requestBody: jsonBodyOf(applyBody),
    responseBody: textBody(applyText),
    error: applyOk ? undefined : textBody(applyText),
  });
  if (!applyOk) {
    throw new Error(`MinerU 申请上传链接失败：${mineruFailureDetail(applyEnvelope, applyText, applyResponse.status)}`);
  }
  const batchId = String(applyEnvelope?.data?.batch_id ?? "");
  const uploadUrl = String(applyEnvelope?.data?.file_urls?.[0] ?? "");
  if (!batchId || !uploadUrl) throw new Error("MinerU 返回里缺少 batch_id 或上传地址");

  // ── 2. PUT 文件字节。**不带 Content-Type**：预签名 URL 对参与签名的 header 敏感，
  //      多带一个头就可能 403（官方文档明确要求不设 Content-Type）。 ──
  const uploadResponse = await fetchWithTimeout(uploadUrl, {
    method: "PUT",
    // Buffer 是 Bun/Node 的 BodyInit 合法成员,Uint8Array 在 DOM 类型里不算。
    body: Buffer.from(input.bytes),
    timeoutMs: MINERU_UPLOAD_TIMEOUT_MS,
  });
  if (!uploadResponse.ok) {
    const uploadText = await uploadResponse.text().catch(() => "");
    addLog({
      ...logBase,
      url: uploadUrl.split("?")[0],
      ok: false,
      status: uploadResponse.status,
      durationMs: Date.now() - started,
      requestBody: `PUT ${label} ${size}B`,
      error: textBody(uploadText || `HTTP ${uploadResponse.status}`),
    });
    throw new Error(`MinerU 文件上传失败（HTTP ${uploadResponse.status}）：${uploadText.slice(0, 200) || "上传统道拒绝"}`);
  }
  console.log(`[ocr] MinerU 已上传 ${label}（${(size / 1024 / 1024).toFixed(1)} MiB），batch ${batchId}，开始轮询`);

  // ── 3. 轮询到 done / failed / 超时 ──
  const deadline = Date.now() + Math.max(30, input.timeoutSeconds || 600) * 1000;
  let zipUrl = "";
  let lastState = "";
  while (Date.now() < deadline) {
    await sleep(MINERU_POLL_INTERVAL_MS);
    const pollResponse = await fetchWithTimeout(MINERU_BATCH_RESULT(batchId), {
      headers: { Authorization: `Bearer ${apiKey}` },
      timeoutMs: MINERU_META_TIMEOUT_MS,
    });
    const pollText = await pollResponse.text();
    const pollEnvelope = parseEnvelope(pollText);
    if (!pollResponse.ok || Number(pollEnvelope?.code ?? -1) !== 0) {
      throw new Error(`MinerU 轮询失败：${mineruFailureDetail(pollEnvelope, pollText, pollResponse.status)}`);
    }
    const item = Array.isArray(pollEnvelope?.data?.extract_result) ? pollEnvelope.data.extract_result[0] : null;
    const state = String(item?.state ?? "");
    lastState = state;
    if (state === "failed") {
      const reason = String(item?.err_msg ?? "未知原因");
      addLog({
        ...logBase,
        url: MINERU_BATCH_RESULT(batchId),
        ok: false,
        status: 200,
        durationMs: Date.now() - started,
        requestBody: `poll ${label}`,
        error: textBody(reason),
      });
      throw new Error(`MinerU 解析失败：${reason}`);
    }
    if (state === "done") {
      zipUrl = String(item?.full_zip_url ?? "");
      break;
    }
  }
  if (!zipUrl) {
    throw new Error(`MinerU 解析超时（等待 ${input.timeoutSeconds}s，最后状态 ${lastState || "未知"}）。可在「场景模型设置 → OCR」调大超时时间`);
  }

  // ── 4. 下 zip（流式落临时文件，不进内存整份拷贝）→ 取 full.md ──
  const dir = mkdtempSync(join(tmpdir(), "rkh-mineru-"));
  const zipPath = join(dir, "result.zip");
  try {
    const zipResponse = await fetchWithTimeout(zipUrl, { timeoutMs: MINERU_UPLOAD_TIMEOUT_MS });
    if (!zipResponse.ok) throw new Error(`MinerU 结果下载失败（HTTP ${zipResponse.status}）`);
    writeFileSync(zipPath, new Uint8Array(await zipResponse.arrayBuffer()));
    const markdown = withZipFile(zipPath, (zip) => {
      // MinerU 的条目名可能是 `full.md` 或其上层目录里的 `xxx/full.md`，按后缀挑。
      const entry = zip.entries().find((item) => item.name === "full.md")
        ?? zip.entries().find((item) => item.name.endsWith("/full.md"))
        ?? zip.entries().find((item) => item.name.toLowerCase().endsWith(".md"));
      if (!entry) return "";
      const buf = zip.readEntry(entry);
      return buf ? buf.toString("utf8") : "";
    });
    const text = markdown.trim();
    // 页数:MinerU 的 zip 里带 content_list.json / middle.json，缺省时按 markdown 里的分页标记估算。
    const pageCount = countMineruPages(zipPath);
    addLog({
      ...logBase,
      url: MINERU_BATCH_RESULT(batchId),
      ok: text.length > 0,
      status: 200,
      durationMs: Date.now() - started,
      requestBody: `download ${label}`,
      responseBody: textBody(text.slice(0, 2000)),
      error: text.length > 0 ? undefined : textBody("MinerU 结果里没有 markdown 文本"),
    });
    console.log(`[ocr] MinerU ${label} done: ${pageCount} 页，${text.length} 字，${Date.now() - started}ms`);
    return { text, pageCount };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** 页数:优先读 zip 里的 content_list.json（一页一组条目），拿不到就按 markdown 里的
 *  `<div style="page-break">` / `---` 分隔符数，最后退回 1。只用于进度显示与"扫描件判定"，
 *  不参与计费，所以估得粗一点无妨。 */
function countMineruPages(zipPath: string): number {
  return withZipFile(zipPath, (zip) => {
    const contentEntry = zip.entries().find((item) => item.name.endsWith("content_list.json"));
    if (contentEntry) {
      const buf = zip.readEntry(contentEntry);
      if (buf) {
        try {
          const list = JSON.parse(buf.toString("utf8"));
          if (Array.isArray(list) && list.length > 0) {
            const pages = new Set(list.map((item: any) => Number(item?.page_idx ?? 0)));
            if (pages.size > 0) return pages.size;
          }
        } catch {
          // 解析失败就退回下面的估算
        }
      }
    }
    const mdEntry = zip.getEntry("full.md") ?? zip.entries().find((item) => item.name.endsWith(".md"));
    if (mdEntry) {
      const buf = zip.readEntry(mdEntry);
      if (buf) {
        const text = buf.toString("utf8");
        const breaks = (text.match(/<div[^>]*page-break[^>]*>|---\s*\n/g) ?? []).length;
        if (breaks > 0) return breaks;
      }
    }
    return 1;
  });
}

function jsonBodyOf(value: Record<string, JsonValue>): string {
  try {
    return JSON.stringify(value).slice(0, 4000);
  } catch {
    return "";
  }
}