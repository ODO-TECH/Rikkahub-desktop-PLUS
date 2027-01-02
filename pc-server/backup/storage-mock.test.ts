// WebDAV / S3 云备份契约测试（mock fetch，不连真实云、不用真实凭据）。
// 对齐 Android WebDavSync.kt / S3Sync.kt：命名、时间戳、目录前缀、列表过滤排序、上传/删除。
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import {
  s3Backup,
  s3Delete,
  s3ListBackups,
  webDavBackup,
  webDavDelete,
  webDavListBackups,
} from "./storage";

const webDavConfig = {
  url: "https://dav.example.test",
  username: "alice",
  password: "secret",
  path: "backups",
  items: [],
};

const s3Config = {
  endpoint: "https://s3.example.test",
  accessKeyId: "AKIATESTKEY",
  secretAccessKey: "test-secret-key",
  bucket: "my-bucket",
  region: "us-east-1",
  pathStyle: true,
  items: [],
};

interface CapturedCall {
  url: string;
  method: string;
  headers: Headers;
  bodyLength: number;
}

async function drainBody(body: BodyInit | null | undefined): Promise<number> {
  if (!body) return 0;
  if (body instanceof ReadableStream) {
    const reader = body.getReader();
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value?.length ?? 0;
    }
    return total;
  }
  if (typeof body === "string") return Buffer.byteLength(body);
  if (body instanceof ArrayBuffer) return body.byteLength;
  if (ArrayBuffer.isView(body)) return body.byteLength;
  try {
    return (await new Response(body as BodyInit).arrayBuffer()).byteLength;
  } catch {
    return 0;
  }
}

function xmlEscape(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

const originalFetch = globalThis.fetch;
const jsonStore = await import("../persistence/json-store");
const { defaultState } = await import("../app-config/defaults");
const { openConversationsDb } = await import("../conversations");
const originalState = jsonStore.state;

beforeAll(() => {
  jsonStore.setState(defaultState() as unknown as Parameters<typeof jsonStore.setState>[0]);
  if (jsonStore.state.settings) (jsonStore.state.settings as unknown as Record<string, unknown>).exportKelivoBackup = false;
  openConversationsDb();
});

afterAll(() => {
  if (originalState !== undefined) jsonStore.setState(originalState);
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("WebDAV 云备份契约", () => {
  test("ensure collection + 列表过滤/排序 + Basic auth + 路径编码", async () => {
    const calls: CapturedCall[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const url = String(input);
      const method = String(init.method ?? "GET").toUpperCase();
      const headers = new Headers(init.headers as HeadersInit);
      await drainBody(init.body);
      calls.push({ url, method, headers, bodyLength: 0 });
      if (method === "PROPFIND" && headers.get("Depth") === "0") {
        return new Response("", { status: 207 });
      }
      if (method === "PROPFIND" && headers.get("Depth") === "1") {
        const entry = (name: string, modified: string, size: number, collection = false) =>
          `<D:response><D:href>/backups/${encodeURIComponent(name)}</D:href>` +
          `<D:propstat><D:prop><D:displayname>${xmlEscape(name)}</D:displayname>` +
          `<D:getcontentlength>${size}</D:getcontentlength>` +
          `<D:getlastmodified>${modified}</D:getlastmodified>` +
          `<D:resourcetype>${collection ? "<D:collection/>" : ""}</D:resourcetype>` +
          `</D:prop></D:propstat></D:response>`;
        const xml = `<D:multistatus xmlns:D="DAV:">` +
          entry("backups", "Fri, 02 Jan 2026 00:00:00 GMT", 0, true) +
          entry("backup_20260101_100000.zip", "Thu, 01 Jan 2026 10:00:00 GMT", 111) +
          entry("backup_20260102_100000.zip", "Fri, 02 Jan 2026 10:00:00 GMT", 222) +
          entry("kelivo_backup_20260101_100000.zip", "Thu, 01 Jan 2026 11:00:00 GMT", 333) +
          entry("notes.txt", "Fri, 02 Jan 2026 12:00:00 GMT", 1) +
          entry("backup_folder.zip", "Fri, 02 Jan 2026 12:00:00 GMT", 0, true) +
          `</D:multistatus>`;
        return new Response(xml, { status: 207, headers: { "content-type": "application/xml" } });
      }
      return new Response("", { status: 200 });
    }) as typeof fetch;

    const items = await webDavListBackups(webDavConfig);
    expect(items.map((item) => item.displayName)).toEqual([
      "backup_20260102_100000.zip",
      "kelivo_backup_20260101_100000.zip",
      "backup_20260101_100000.zip",
    ]);
    expect(items[0]!.size).toBe(222);
    expect(items[0]!.href).toBe("/backups/backup_20260102_100000.zip");
    expect(calls.length).toBe(2);
    expect(calls[0]!.method).toBe("PROPFIND");
    expect(calls[0]!.headers.get("Depth")).toBe("0");
    expect(calls[1]!.headers.get("Depth")).toBe("1");
    expect(calls[0]!.url).toBe("https://dav.example.test/backups");
    const expectedAuth = "Basic " + Buffer.from("alice:secret").toString("base64");
    expect(calls[0]!.headers.get("Authorization")).toBe(expectedAuth);
    expect(calls[1]!.headers.get("Authorization")).toBe(expectedAuth);
  });

  test("上传文件名为 backup_yyyyMMdd_HHmmss.zip 且 Content-Type=application/zip；删除按 displayName", async () => {
    const calls: CapturedCall[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const method = String(init.method ?? "GET").toUpperCase();
      const headers = new Headers(init.headers as HeadersInit);
      const bodyLength = await drainBody(init.body);
      calls.push({ url: String(input), method, headers, bodyLength });
      return new Response("", { status: method === "PROPFIND" ? 207 : 200 });
    }) as typeof fetch;

    const result = await webDavBackup(webDavConfig);
    expect(result.fileName).toMatch(/^backup_\d{8}_\d{6}\.zip$/);
    const put = calls.find((call) => call.method === "PUT");
    expect(put).toBeDefined();
    expect(put!.url).toBe(`https://dav.example.test/backups/${result.fileName}`);
    expect(put!.headers.get("Content-Type")).toBe("application/zip");
    expect(put!.bodyLength).toBeGreaterThan(0);

    await webDavDelete(webDavConfig, "backup_20260102_100000.zip");
    const del = calls.find((call) => call.method === "DELETE");
    expect(del).toBeDefined();
    expect(del!.url).toBe("https://dav.example.test/backups/backup_20260102_100000.zip");
  }, 60_000);
});

describe("S3 云备份契约", () => {
  test("列表使用 rikkahub_backups/ 前缀并翻页，过滤直系子项且按时间倒序", async () => {
    const calls: Array<{ url: URL; auth: string }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const url = new URL(String(input));
      const headers = new Headers(init.headers as HeadersInit);
      calls.push({ url, auth: headers.get("Authorization") ?? "" });
      const token = url.searchParams.get("continuation-token");
      const contents = (key: string, size: number, modified: string) =>
        `<Contents><Key>${xmlEscape(key)}</Key><Size>${size}</Size><LastModified>${modified}</LastModified></Contents>`;
      const xml = token
        ? `<ListBucketResult><IsTruncated>false</IsTruncated>` +
          contents("rikkahub_backups/backup_20260101_090000.zip", 10, "2026-01-01T09:00:00.000Z") +
          `</ListBucketResult>`
        : `<ListBucketResult><IsTruncated>true</IsTruncated><NextContinuationToken>page-2</NextContinuationToken>` +
          contents("rikkahub_backups/backup_20260102_090000.zip", 20, "2026-01-02T09:00:00.000Z") +
          contents("rikkahub_backups/kelivo_backup_20260101_120000.zip", 30, "2026-01-01T12:00:00.000Z") +
          contents("rikkahub_backups/notes.txt", 1, "2026-01-03T00:00:00.000Z") +
          contents("rikkahub_backups/nested/backup_20260103_000000.zip", 1, "2026-01-03T00:00:00.000Z") +
          contents("other/backup_20260103_000000.zip", 1, "2026-01-03T00:00:00.000Z") +
          `</ListBucketResult>`;
      return new Response(xml, { status: 200, headers: { "content-type": "application/xml" } });
    }) as typeof fetch;

    const items = await s3ListBackups(s3Config);
    expect(items.map((item) => item.displayName)).toEqual([
      "backup_20260102_090000.zip",
      "kelivo_backup_20260101_120000.zip",
      "backup_20260101_090000.zip",
    ]);
    expect(items[0]!.href).toBe("rikkahub_backups/backup_20260102_090000.zip");
    expect(items[2]!.size).toBe(10);
    expect(calls.length).toBe(2);
    expect(calls[0]!.url.searchParams.get("prefix")).toBe("rikkahub_backups/");
    expect(calls[0]!.url.searchParams.get("list-type")).toBe("2");
    expect(calls[1]!.url.searchParams.get("continuation-token")).toBe("page-2");
    expect(calls[1]!.url.searchParams.get("prefix")).toBe("rikkahub_backups/");
    expect(calls[0]!.auth).toContain("AWS4-HMAC-SHA256");
    expect(calls[0]!.auth).toContain("Credential=AKIATESTKEY/");
  });

  test("上传 key 为 rikkahub_backups/backup_yyyyMMdd_HHmmss.zip；删除用完整 key", async () => {
    const calls: CapturedCall[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const method = String(init.method ?? "GET").toUpperCase();
      const headers = new Headers(init.headers as HeadersInit);
      const bodyLength = await drainBody(init.body);
      calls.push({ url: String(input), method, headers, bodyLength });
      return new Response("", { status: method === "DELETE" ? 204 : 200 });
    }) as typeof fetch;

    const result = await s3Backup(s3Config);
    expect(result.fileName).toMatch(/^backup_\d{8}_\d{6}\.zip$/);
    const put = calls.find((call) => call.method === "PUT");
    expect(put).toBeDefined();
    const putUrl = new URL(put!.url);
    expect(putUrl.pathname).toBe(`/my-bucket/rikkahub_backups/${result.fileName}`);
    expect(put!.headers.get("Content-Type")).toBe("application/zip");
    expect(put!.headers.get("Authorization")).toContain("AWS4-HMAC-SHA256");
    expect(put!.bodyLength).toBeGreaterThan(0);

    await s3Delete(s3Config, "backup_20260102_100000.zip");
    const del = calls.find((call) => call.method === "DELETE");
    expect(del).toBeDefined();
    const delUrl = new URL(del!.url);
    expect(delUrl.pathname).toBe("/my-bucket/rikkahub_backups/backup_20260102_100000.zip");
    expect(del!.headers.get("Authorization")).toContain("AWS4-HMAC-SHA256");
  }, 60_000);
});