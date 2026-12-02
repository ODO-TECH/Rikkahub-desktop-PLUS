// media/ocr-engines.test.ts — OCR 两条通道（视觉模型 / 文档解析）的行为锁。
//
// 主线：
//  1. 文档解析引擎枚举与三代老库迁移
//  2. PaddleOCR 官方 jobs 协议（提交 → 轮询 → JSONL）：两条模型线的结果键不同
//  3. MinerU 的 zip → markdown 取文（full.md 在根目录与子目录两种形态）
// 全部用本地 stub server，不打真实接口（那几个都是计费的）。
process.env.RIKKAHUB_PC_DATA_DIR = mkdtempSync(join(tmpdir(), "rkh-ocr-engines-"));

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateRawSync } from "node:zlib";

import { setState } from "../persistence/json-store";

beforeAll(() => {
  setState({
    logs: [],
    stats: { totalRequests: 0, failedRequests: 0, byProvider: {}, byGroup: {} },
    settings: {},
  } as any);
});

import {
  DEFAULT_OCR_DOC_ENGINE,
  migrateOcrDocEngine,
  normalizeMineruModelVersion,
  normalizeMineruTimeoutSeconds,
  normalizeOcrDocEngine,
  OCR_DOC_ENGINES,
} from "../foundation/types/settings/ocr-config";
import {
  DEFAULT_PADDLE_OCR_MODEL,
  isPaddleOcrTextOnlyModel,
  normalizePaddleOcrModel,
  parsePaddleJsonl,
  PADDLE_OCR_MODELS,
} from "./ocr-paddle";

describe("文档解析引擎枚举与归一", () => {
  test("四个引擎在值域里", () => {
    expect([...OCR_DOC_ENGINES]).toEqual(["none", "deepseek", "paddle", "mineru"]);
  });

  test("未知值 / 空值 / 非字符串一律落 none", () => {
    for (const value of [undefined, null, "", "  ", "vision", 42, {}, "gpt"]) {
      expect(normalizeOcrDocEngine(value)).toBe(DEFAULT_OCR_DOC_ENGINE);
    }
  });

  test("合法值原样返回（大小写不敏感）", () => {
    for (const engine of OCR_DOC_ENGINES) expect(normalizeOcrDocEngine(engine)).toBe(engine);
    expect(normalizeOcrDocEngine("  MinerU  ")).toBe("mineru");
  });

  test("三代老库迁移：最早的布尔开关", () => {
    expect(migrateOcrDocEngine("", undefined, true)).toBe("deepseek");
    expect(migrateOcrDocEngine("", undefined, false)).toBe("none");
  });

  test("二代 ocrEngine：vision → none，paddle_vl → paddle", () => {
    expect(migrateOcrDocEngine("", "vision", false)).toBe("none");
    expect(migrateOcrDocEngine("", "paddle_vl", false)).toBe("paddle");
    expect(migrateOcrDocEngine("", "paddle", false)).toBe("paddle");
    expect(migrateOcrDocEngine("", "mineru", false)).toBe("mineru");
    expect(migrateOcrDocEngine("", "deepseek", false)).toBe("deepseek");
  });

  test("新一代字段有明确值时，不再参考任何旧字段", () => {
    expect(migrateOcrDocEngine("mineru", "deepseek", true)).toBe("mineru");
    expect(migrateOcrDocEngine("none", "paddle", true)).toBe("none");
  });

  test("MinerU 选项归一：模型版本只认两值，超时夹到 [30, 3600]", () => {
    expect(normalizeMineruModelVersion("vlm")).toBe("vlm");
    expect(normalizeMineruModelVersion("whatever")).toBe("pipeline");
    expect(normalizeMineruTimeoutSeconds(5)).toBe(30);
    expect(normalizeMineruTimeoutSeconds(99999)).toBe(3600);
    expect(normalizeMineruTimeoutSeconds(NaN)).toBe(600);
  });
});

describe("PaddleOCR 模型清单", () => {
  test("四个模型，默认是 PaddleOCR-VL-1.6", () => {
    expect([...PADDLE_OCR_MODELS]).toEqual(["PP-OCRv6", "PP-StructureV3", "PaddleOCR-VL-1.6", "PaddleOCR-VL-1.5"]);
    expect(DEFAULT_PADDLE_OCR_MODEL).toBe("PaddleOCR-VL-1.6");
  });

  test("模型名归一：大小写不敏感，未知值落默认", () => {
    expect(normalizePaddleOcrModel("pp-ocrv6")).toBe("PP-OCRv6");
    expect(normalizePaddleOcrModel("  paddleocr-vl-1.5 ")).toBe("PaddleOCR-VL-1.5");
    expect(normalizePaddleOcrModel("gpt-4o")).toBe(DEFAULT_PADDLE_OCR_MODEL);
    expect(normalizePaddleOcrModel(undefined)).toBe(DEFAULT_PADDLE_OCR_MODEL);
  });

  test("OCR 线（PP-OCRv6）与文档解析线（其余三个）判定正确", () => {
    expect(isPaddleOcrTextOnlyModel("PP-OCRv6")).toBe(true);
    expect(isPaddleOcrTextOnlyModel("PP-OCRv5")).toBe(true);
    expect(isPaddleOcrTextOnlyModel("PP-StructureV3")).toBe(false);
    expect(isPaddleOcrTextOnlyModel("PaddleOCR-VL-1.6")).toBe(false);
  });
});

describe("PaddleOCR JSONL 结果解析（两条模型线的键不同）", () => {
  test("OCR 线：从 result.ocrResults[].text 取文字", () => {
    const jsonl = [
      JSON.stringify({ result: { ocrResults: [{ text: "第一行" }, { text: "第二行" }] } }),
      JSON.stringify({ result: { ocrResults: [{ text: "第三行" }] } }),
    ].join("\n");
    const parsed = parsePaddleJsonl(jsonl, "PP-OCRv6");
    expect(parsed.text).toBe("第一行\n\n第二行\n\n第三行");
    expect(parsed.pageCount).toBe(3);
  });

  test("文档解析线：从 result.layoutParsingResults[].markdown.text 取正文", () => {
    const jsonl = [
      JSON.stringify({ result: { layoutParsingResults: [{ markdown: { text: "# 标题" } }] } }),
      JSON.stringify({ result: { layoutParsingResults: [{ markdown: { text: "正文段落" } }] } }),
    ].join("\n");
    const parsed = parsePaddleJsonl(jsonl, "PaddleOCR-VL-1.6");
    expect(parsed.text).toBe("# 标题\n\n正文段落");
    expect(parsed.pageCount).toBe(2);
  });

  test("坏行被跳过，不影响其余行（一条坏行不该让整份文档作废）", () => {
    const jsonl = [
      JSON.stringify({ result: { layoutParsingResults: [{ markdown: { text: "好的" } }] } }),
      "{ 这不是 JSON",
      JSON.stringify({ result: { layoutParsingResults: [{ markdown: { text: "也是好的" } }] } }),
    ].join("\n");
    expect(parsePaddleJsonl(jsonl, "PP-StructureV3").text).toBe("好的\n\n也是好的");
  });

  test("空响应 / 全空文本 → 空串而非报错", () => {
    expect(parsePaddleJsonl("", "PP-OCRv6").text).toBe("");
    expect(parsePaddleJsonl(JSON.stringify({ result: { ocrResults: [{ text: "  " }] } }), "PP-OCRv6").text).toBe("");
  });
});

/** 最小 deflate 版 zip 构造器（供 MinerU 结果包用）。 */
function buildZip(entries: Array<{ name: string; data: string }>, compression: 0 | 8 = 8): Buffer {
  const locals: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const raw = Buffer.from(entry.data, "utf8");
    const body = compression === 8 ? deflateRawSync(raw) : raw;
    const nameBytes = Buffer.from(entry.name, "utf8");
    const crc = crc32(raw);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(compression, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    locals.push(local, nameBytes, body);

    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0);
    cen.writeUInt16LE(20, 4);
    cen.writeUInt16LE(20, 6);
    cen.writeUInt16LE(compression, 10);
    cen.writeUInt32LE(crc, 16);
    cen.writeUInt32LE(body.length, 20);
    cen.writeUInt32LE(raw.length, 24);
    cen.writeUInt16LE(nameBytes.length, 28);
    cen.writeUInt32LE(offset, 42);
    central.push(cen, nameBytes);

    offset += 30 + nameBytes.length + body.length;
  }
  const centralBuf = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralBuf, eocd]);
}

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0 ^ -1;
  for (const byte of buf) c = (c >>> 8) ^ CRC_TABLE[(c ^ byte) & 0xff];
  return (c ^ -1) >>> 0;
}

describe("MinerU 结果 zip → markdown", () => {
  const dir = mkdtempSync(join(tmpdir(), "rkh-ocr-zip-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  test("full.md 在根目录时取到全文", async () => {
    const zipPath = join(dir, "root.zip");
    writeFileSync(zipPath, buildZip([
      { name: "full.md", data: "# 标题\n\n正文内容" },
      { name: "content_list.json", data: "[]" },
    ]));
    const { withZipFile } = await import("../files/zip-file");
    const text = withZipFile(zipPath, (zip) => {
      const entry = zip.entries().find((item) => item.name === "full.md");
      return entry ? zip.readEntry(entry)!.toString("utf8") : "";
    });
    expect(text).toBe("# 标题\n\n正文内容");
  });

  test("full.md 嵌在子目录时按后缀命中（MinerU 常见形态）", async () => {
    const zipPath = join(dir, "nested.zip");
    writeFileSync(zipPath, buildZip([
      { name: "book/full.md", data: "# 书名\n\n第一章" },
      { name: "book/images/a.jpg", data: "not-really-a-jpeg" },
    ]));
    const { withZipFile } = await import("../files/zip-file");
    const text = withZipFile(zipPath, (zip) => {
      const entry = zip.entries().find((item) => item.name.endsWith("/full.md"));
      return entry ? zip.readEntry(entry)!.toString("utf8") : "";
    });
    expect(text).toBe("# 书名\n\n第一章");
  });

  test("中文内容按 UTF-8 往返", async () => {
    const zipPath = join(dir, "cn.zip");
    writeFileSync(zipPath, buildZip([{ name: "full.md", data: "中文段落：第一句。第二句。" }]));
    const { withZipFile } = await import("../files/zip-file");
    const text = withZipFile(zipPath, (zip) => {
      const entry = zip.entries().find((item) => item.name === "full.md");
      return entry ? zip.readEntry(entry)!.toString("utf8") : "";
    });
    expect(text).toBe("中文段落：第一句。第二句。");
  });
});

describe("PaddleOCR 提交前的本地闸门", () => {
  test("没配 Token：直接给人话错误，不发请求", async () => {
    const { recognizeWithPaddleOcr } = await import("./ocr-paddle");
    await expect(
      recognizeWithPaddleOcr({
        token: "  ",
        model: "PP-OCRv6",
        bytes: new Uint8Array([1, 2, 3]),
        fileName: "a.png",
      }),
    ).rejects.toThrow(/Access Token/);
  });
});