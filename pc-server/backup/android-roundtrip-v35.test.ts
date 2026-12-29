// Android v35 本地互导验收：v35 缓存库基座（config/preview/workspace_cwd/folder_id）、
// memory_file 导入/清理防回滚、media_creation/ 不透明附件保留、upload 文件名映射与 WAL/SHM。
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { waitForServerReady } from "../test-utils/e2e-server";
import { readZipEntries } from "../files/index";
import { memoryProfileMarkdown } from "./export";

const serverEntry = join(import.meta.dir, "..", "server.ts");
const ASSISTANT_ID = "0950e2dc-9bd5-4801-afa3-aa887aa36b4e";

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function buildStoredZip(entries: Array<{ name: string; data: Buffer }>): Buffer {
  const localChunks: Buffer[] = [];
  const centralChunks: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const checksum = crc32(entry.data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(entry.data.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    localChunks.push(local, nameBuf, entry.data);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(entry.data.length, 20);
    central.writeUInt32LE(entry.data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    centralChunks.push(central, nameBuf);
    offset += 30 + nameBuf.length + entry.data.length;
  }
  const centralDir = Buffer.concat(centralChunks);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localChunks, centralDir, eocd]);
}

function buildAndroidV35Db(configJson: string, memoryText: string): Buffer {
  const db = new Database(":memory:");
  db.exec("PRAGMA user_version = 35");
  db.exec(`
    CREATE TABLE ConversationEntity (
      id TEXT NOT NULL PRIMARY KEY,
      assistant_id TEXT NOT NULL DEFAULT '0950e2dc-9bd5-4801-afa3-aa887aa36b4e',
      title TEXT NOT NULL,
      nodes TEXT NOT NULL,
      create_at INTEGER NOT NULL,
      update_at INTEGER NOT NULL,
      suggestions TEXT NOT NULL DEFAULT '[]',
      is_pinned INTEGER NOT NULL DEFAULT 0,
      custom_system_prompt TEXT NOT NULL DEFAULT '',
      mode_injection_ids TEXT NOT NULL DEFAULT '[]',
      lorebook_ids TEXT NOT NULL DEFAULT '[]',
      workspace_cwd TEXT NOT NULL DEFAULT '',
      folder_id TEXT NOT NULL DEFAULT '',
      config TEXT NOT NULL DEFAULT '',
      preview TEXT NOT NULL DEFAULT ''
    );
    CREATE TABLE message_node (
      id TEXT NOT NULL PRIMARY KEY,
      conversation_id TEXT NOT NULL,
      node_index INTEGER NOT NULL,
      messages TEXT NOT NULL,
      select_index INTEGER NOT NULL
    );
    CREATE TABLE memory_file (
      assistant_id TEXT NOT NULL,
      path TEXT NOT NULL,
      content TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (assistant_id, path)
    );
  `);
  db.prepare(
    "INSERT INTO ConversationEntity (id, assistant_id, title, nodes, create_at, update_at, suggestions, is_pinned, custom_system_prompt, mode_injection_ids, lorebook_ids, workspace_cwd, folder_id, config, preview) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
  ).run(
    "conv-v35-1", ASSISTANT_ID, "V35 会话", "[]", 1760000000000, 1760000100000, "[]", 0,
    "保留的系统提示", "[]", "[]", "D:/workspace/project", "folder-v35", configJson, "最近消息预览",
  );
  const message = {
    id: "m-v35-1",
    role: "user",
    parts: [
      { type: "text", text: "hello v35" },
      { type: "image", url: "file:///data/user/0/me.rerere.rikkahub/files/upload/photo.png" },
    ],
    annotations: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    finishedAt: null,
    modelId: null,
  };
  db.prepare("INSERT INTO message_node (id, conversation_id, node_index, messages, select_index) VALUES (?,?,?,?,?)")
    .run("node-v35-1", "conv-v35-1", 0, JSON.stringify([message]), 0);
  if (memoryText) {
    db.prepare("INSERT INTO memory_file (assistant_id, path, content, updated_at) VALUES (?,?,?,?)")
      .run(ASSISTANT_ID, "/profile.md", memoryText, 1760000000000);
  }
  const bytes = Buffer.from(db.serialize());
  db.close();
  return bytes;
}

describe("Android v35 本地 ZIP 互导", () => {
  test("导入 v35 缓存库 + memory_file + media_creation → 清理旧记忆后导出仍保留 config/附件/媒体目录", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "rkh-android-v35-"));
    const proc = Bun.spawn([process.execPath, serverEntry, "--port", "18268", "--no-open"], {
      env: { ...process.env, RIKKAHUB_PC_DATA_DIR: dataDir, RIKKAHUB_ANALYTICS: "0" },
      stdout: "pipe",
      stderr: "pipe",
    });
    try {
      const port = await waitForServerReady(proc);
      const base = `http://127.0.0.1:${port}`;
      const configJson = JSON.stringify({
        chatModelId: null,
        reasoningLevel: "HIGH",
        enableWebSearch: true,
        builtInSearch: false,
        mcpServers: [],
        workspaceId: null,
        enabledSkills: [],
      });
      const memoryText = memoryProfileMarkdown(["安卓旧记忆-待清理"]);
      const dbBytes = buildAndroidV35Db(configJson, memoryText);
      const settings = {
        assistants: [{ id: ASSISTANT_ID, name: "V35 助手", enableMemory: true }],
      };
      const zip = buildStoredZip([
        { name: "settings.json", data: Buffer.from(JSON.stringify(settings), "utf8") },
        { name: "rikka_hub.db", data: dbBytes },
        { name: "rikka_hub-wal", data: Buffer.alloc(0) },
        { name: "rikka_hub-shm", data: Buffer.alloc(0) },
        { name: "upload/photo.png", data: Buffer.from("PNGDATA", "utf8") },
        { name: "media_creation/conv-v35-1/record-1/clip.mp4", data: Buffer.from("MP4DATA", "utf8") },
        { name: "media_creation/conv-v35-1/draft/partial.partial", data: Buffer.from("PARTIAL", "utf8") },
      ]);

      const importRes = await fetch(`${base}/api/data/import`, {
        method: "POST",
        headers: { "Content-Type": "application/octet-stream", "X-Filename": "backup_android_v35.zip" },
        body: new Uint8Array(zip),
      });
      expect(importRes.status).toBe(200);

      // media_creation/ 不透明附件保留，跳过 .partial 临时文件
      expect(existsSync(join(dataDir, "media_creation", "conv-v35-1", "record-1", "clip.mp4"))).toBe(true);
      expect(existsSync(join(dataDir, "media_creation", "conv-v35-1", "draft", "partial.partial"))).toBe(false);

      // memory_file 已导入 PC 记忆台账，删除后缓存基底也不能把它带回来
      const memRes = await (await fetch(`${base}/api/memory/assistant/${ASSISTANT_ID}`)).json() as {
        memories?: Array<{ id: number; content: string }>;
      };
      const legacy = (memRes.memories ?? []).find((m) => m.content.includes("安卓旧记忆-待清理"));
      expect(legacy).toBeDefined();
      const delRes = await fetch(`${base}/api/memory/assistant/${ASSISTANT_ID}/${legacy!.id}`, { method: "DELETE" });
      expect(delRes.status).toBe(200);

      const exportRes = await fetch(`${base}/api/data/export`);
      expect(exportRes.status).toBe(200);
      const zipBuf = Buffer.from(await exportRes.arrayBuffer());
      const entries = readZipEntries(zipBuf);
      const dbEntry = entries.find((entry) => entry.name === "rikka_hub.db");
      expect(dbEntry).toBeDefined();
      expect(entries.find((entry) => entry.name === "rikka_hub-wal")).toBeDefined();
      expect(entries.find((entry) => entry.name === "rikka_hub-shm")).toBeDefined();
      const mediaEntry = entries.find((entry) => entry.name === "media_creation/conv-v35-1/record-1/clip.mp4");
      expect(mediaEntry).toBeDefined();
      expect(mediaEntry!.data.toString("utf8")).toBe("MP4DATA");
      expect(entries.find((entry) => entry.name.endsWith(".partial"))).toBeUndefined();
      expect(entries.find((entry) => entry.name === "upload/photo.png")).toBeDefined();

      const outDbPath = join(dataDir, "export-check.db");
      writeFileSync(outDbPath, dbEntry!.data);
      const outDb = new Database(outDbPath, { readonly: true });
      try {
        const conv = outDb.query("SELECT config, preview, workspace_cwd, folder_id, custom_system_prompt FROM ConversationEntity WHERE id = ?").get("conv-v35-1") as Record<string, unknown> | null;
        expect(conv).not.toBeNull();
        expect(conv!.config).toBe(configJson);
        expect(conv!.preview).toBe("最近消息预览");
        expect(conv!.workspace_cwd).toBe("D:/workspace/project");
        expect(conv!.folder_id).toBe("folder-v35");
        expect(conv!.custom_system_prompt).toBe("保留的系统提示");
        const memoryRows = outDb.query("SELECT assistant_id, path, content FROM memory_file").all() as Array<Record<string, unknown>>;
        expect(memoryRows.some((row) => String(row.content).includes("安卓旧记忆-待清理"))).toBe(false);
        const node = outDb.query("SELECT messages FROM message_node WHERE id = ?").get("node-v35-1") as { messages: string } | null;
        expect(node).not.toBeNull();
        expect(node!.messages).toContain("file:///data/user/0/me.rerere.rikkahub/files/upload/photo.png");
        expect((outDb.query("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(35);
      } finally {
        outDb.close();
      }
    } finally {
      proc.kill();
      await proc.exited;
      for (let attempt = 0; ; attempt++) {
        try {
          rmSync(dataDir, { recursive: true, force: true });
          break;
        } catch (error) {
          if (attempt >= 9) throw error;
          await Bun.sleep(100);
        }
      }
    }
  }, 90_000);
});