// Android v24 旧版导入基线验收：vendored Room v24 schema 与参考仓 24.json 对齐，
// 导出产物 user_version=24 且仍以 MemoryEntity 承载记忆（无 v35 的 config/memory_file），
// Android 侧 v24→v35 迁移起点可被当前 PLUS 按 Android 原生 ZIP 正常回导。
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";

const sandbox = mkdtempSync(join(tmpdir(), "rkh-android-v24-"));
process.env.RIKKAHUB_PC_DATA_DIR = sandbox;

import androidSchemaV24 from "./android-schema-v24.json";
import { createSettingsBackupZipToPath, FULL_BACKUP_SCOPE, memoryProfileMarkdown } from "./export";
import { applyAndroidZipBackupFromPath } from "./import";
import { createZipFromDirectory } from "./zip";
import { readZipEntries } from "../files/index";
import { dataDir } from "../foundation/paths";
import { defaultState } from "../app-config/defaults";
import { state, setState } from "../persistence/json-store";
import { openConversationsDb } from "../conversations";
import { memoryStore } from "../memory/index";

const priorState = state;
beforeAll(() => {
  setState(defaultState() as unknown as typeof state);
  openConversationsDb();
});
afterAll(() => {
  for (const item of memoryStore.exportFlat()) {
    if (item.content.includes("v24 基线记忆")) memoryStore.deleteMemory(item.id);
  }
  setState(priorState);
  rmSync(sandbox, { recursive: true, force: true });
});

describe("Android v24 基线", () => {
  test("vendored v24 schema 与参考 Room 24.json 一致", () => {
    const refSchemaPath = join(import.meta.dir, "..", "..", "..", "reference", "rikkahub-android", "app", "schemas", "me.rerere.rikkahub.data.db.AppDatabase", "24.json");
    if (existsSync(refSchemaPath)) {
      const refSchema = JSON.parse(readFileSync(refSchemaPath, "utf8"));
      expect(androidSchemaV24).toEqual(refSchema);
    }
    expect((androidSchemaV24 as { database: { version: number } }).database.version).toBe(24);
  });

  test("导出保持 v24 结构，Android 原生 ZIP 回导当前 PLUS 能读到 MemoryEntity 记忆", async () => {
    memoryStore.addMemory({ scope: "global", content: "v24 基线记忆" }, false);
    const exportZip = join(sandbox, "v24-export.zip");
    createSettingsBackupZipToPath(exportZip, undefined, FULL_BACKUP_SCOPE);
    const entries = readZipEntries(readFileSync(exportZip));
    const settingsEntry = entries.find((entry) => entry.name === "settings.json");
    const dbEntry = entries.find((entry) => entry.name === "rikka_hub.db");
    expect(settingsEntry).toBeDefined();
    expect(dbEntry).toBeDefined();

    const dbPath = join(sandbox, "exported-v24.db");
    writeFileSync(dbPath, dbEntry!.data);
    const db = new Database(dbPath, { readonly: true });
    try {
      expect((db.query("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(24);
      const tables = (db.query("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>).map((row) => row.name);
      expect(tables).toContain("MemoryEntity");
      expect(tables).not.toContain("memory_file");
      const columns = (db.query("PRAGMA table_info(ConversationEntity)").all() as Array<{ name: string }>).map((row) => row.name);
      expect(columns).not.toContain("config");
      expect(columns).not.toContain("preview");
      const memory = db.query("SELECT content FROM MemoryEntity").all() as Array<{ content: string }>;
      expect(memory.some((row) => row.content.includes("v24 基线记忆"))).toBe(true);
    } finally {
      db.close();
    }
    // 仅保留 Android 原生 ZIP 会携带的条目，避免 pc-backup.json 把导入导向 PC 路径。
    const stage = join(sandbox, "android-zip-stage");
    mkdirSync(stage, { recursive: true });
    writeFileSync(join(stage, "settings.json"), settingsEntry!.data);
    writeFileSync(join(stage, "rikka_hub.db"), dbEntry!.data);
    const androidZip = join(sandbox, "android-v24-origin.zip");
    await createZipFromDirectory(stage, androidZip);

    setState(defaultState() as unknown as typeof state);
    memoryStore.importFlatMemories([], "replace");
    const result = await applyAndroidZipBackupFromPath(androidZip);
    expect(result.dbReadError).toBeNull();
    const restored = memoryStore.exportFlat();
    expect(restored.some((entry) => entry.content.includes("v24 基线记忆"))).toBe(true);
  }, 60_000);
});
