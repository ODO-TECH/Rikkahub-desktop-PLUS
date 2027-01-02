// Kelivo 导入兼容性验收：L3Hub 风格包(实体在 settings.json)、settings-only 包、
// 稳定键/凭据保留/多 Key+OAuth 告警、多根附件安全导入与缺失/不支持报告。
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Database } from "bun:sqlite";
import { KELIVO_SCHEMA_STATEMENTS } from "./schema";
import { createZipFromDirectory } from "../zip";
import { applyAndroidZipBackupFromPath, buildImportWarnings } from "../import";
import { DEFAULT_KELIVO_SYNC_OPTIONS } from "./options";
import { defaultState } from "../../app-config/defaults";
import { setState, state } from "../../persistence/json-store";
import { getConversationsDb, loadConversationNodesFromDb, openConversationsDb, resetConversationsDbTo } from "../../conversations";
import { memoryStore } from "../../memory";
import { defaultAssistant } from "../../assistants/index";
import { model as makeModel, provider as makeProvider } from "../../model-providers";

const originalState = state;
const CATEGORIES = [
  "chats", "files", "assistants", "providers", "mcp", "environmentVariables", "skills",
  "worldBooks", "memories", "quickPhrases", "instructions", "workspaces",
  "searchServices", "speechServices", "settings",
];

function sha256Hex(data: Uint8Array | string): string {
  return new Bun.CryptoHasher("sha256").update(data).digest("hex");
}

type ZipFiles = Record<string, string | Uint8Array>;

function manifestFor(files: ZipFiles, opts: {
  includeChats: boolean;
  includeFiles: boolean;
  database?: Record<string, unknown>;
  scopeOverrides?: Record<string, boolean>;
}): string {
  const entries: Record<string, { bytes: number; sha256: string }> = {};
  for (const [name, data] of Object.entries(files)) {
    if (name === "manifest.json") continue;
    const bytes = Buffer.from(data);
    entries[name] = { bytes: bytes.length, sha256: sha256Hex(bytes) };
  }
  const scope: Record<string, boolean> = {};
  for (const category of CATEGORIES) scope[category] = opts.scopeOverrides?.[category] ?? true;
  return JSON.stringify({
    format: "kelivo-backup",
    formatVersion: 3,
    minimumReadableFormatVersion: 3,
    payloadKind: opts.includeChats ? "sqlite" : "settings-only",
    createdAtUtc: new Date().toISOString(),
    appVersion: "kelivo-compat-test",
    includeChats: opts.includeChats,
    includeFiles: opts.includeFiles,
    secretsIncluded: true,
    businessEntityRowIds: {},
    scope,
    ...(opts.includeChats ? { database: opts.database ?? {
      entry: "database/kelivo.db",
      schemaVersion: 5,
      minimumReadableSchemaVersion: 2,
      conversationCount: 0,
      messageCount: 0,
    } } : {}),
    entries,
  });
}

function buildZip(files: ZipFiles): string {
  const root = mkdtempSync(join(tmpdir(), "rkh-kelivo-import-fixture-"));
  const stage = join(root, "stage");
  mkdirSync(stage, { recursive: true });
  for (const [name, data] of Object.entries(files)) {
    const target = join(stage, name);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, data);
  }
  const zipPath = join(root, "fixture.zip");
  createZipFromDirectory(stage, zipPath, 60000);
  return zipPath;
}

function makeKelivoDb(setup: (db: Database) => void): Uint8Array {
  const root = mkdtempSync(join(tmpdir(), "rkh-kelivo-db-"));
  const dbPath = join(root, "kelivo.db");
  const db = new Database(dbPath);
  for (const statement of KELIVO_SCHEMA_STATEMENTS) db.exec(statement);
  db.exec("PRAGMA user_version = 5");
  setup(db);
  db.close();
  return new Uint8Array(readFileSync(dbPath));
}

function insertSharedRows(db: Database): void {
  const now = 1700000000000000;
  db.query("INSERT INTO conversation_rows (id, title, created_at, updated_at, is_pinned, assistant_id) VALUES (?, ?, ?, ?, ?, ?)")
    .run("conv-attach", "附件会话", now, now, 0, "assistant-attach");
  db.query("INSERT INTO message_rows (id, conversation_id, role, timestamp, message_order) VALUES (?, ?, ?, ?, ?)")
    .run("msg-user", "conv-attach", "user", now, 0);
  db.query("INSERT INTO message_rows (id, conversation_id, role, timestamp, message_order) VALUES (?, ?, ?, ?, ?)")
    .run("msg-assistant", "conv-attach", "assistant", now + 1000, 1);
}

function baseAssistant(id: string, name: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { ...defaultAssistant(), id, name, ...extra };
}

function selectedMessages(conversationId: string): any[] {
  const db = getConversationsDb();
  if (!db) return [];
  return loadConversationNodesFromDb(db, conversationId).flatMap((node) => {
    const message = node.messages[node.selectIndex ?? 0] ?? node.messages[0];
    return message ? [message] : [];
  });
}

describe("Kelivo 导入兼容性与安全", () => {
  beforeEach(() => {
    setState(defaultState());
    state.settings.exportKelivoBackup = false;
    openConversationsDb();
    resetConversationsDbTo([], []);
    memoryStore.importFlatMemories([], "replace");
  });

  afterAll(() => {
    setState(originalState);
  });

  test("L3Hub 风格包：会话从 SQLite、助手与供应商从 settings.json 补齐", () => {
    const now = 1700000000000000;
    const settings = {
      assistants_v1: JSON.stringify([{
        id: "l3-assistant",
        name: "L3Hub 助手",
        systemPrompt: "L3 提示词",
        chatModelProvider: "l3-provider",
        chatModelId: "l3-model",
      }]),
      provider_configs_v1: JSON.stringify({
        "l3-provider": {
          id: "l3-provider",
          name: "L3 Provider",
          providerType: "openai",
          apiKey: "l3-secret",
          baseUrl: "https://l3.example/v1",
          models: ["l3-model"],
          enabled: true,
        },
      }),
      providers_order_v1: JSON.stringify(["l3-provider"]),
      selected_model_v1: "l3-provider::l3-model",
    };
    const dbBytes = makeKelivoDb((db) => {
      db.query("INSERT INTO conversation_rows (id, title, created_at, updated_at, is_pinned, assistant_id) VALUES (?, ?, ?, ?, ?, ?)")
        .run("conv-l3", "L3Hub 会话", now, now, 0, "l3-assistant");
      db.query("INSERT INTO message_rows (id, conversation_id, role, timestamp, message_order) VALUES (?, ?, ?, ?, ?)")
        .run("l3-msg-1", "conv-l3", "user", now, 0);
      db.query("INSERT INTO message_rows (id, conversation_id, role, timestamp, message_order) VALUES (?, ?, ?, ?, ?)")
        .run("l3-msg-2", "conv-l3", "assistant", now + 1000, 1);
      db.query("INSERT INTO message_part_rows (conversation_id, revision_id, ordinal, kind, payload, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .run("conv-l3", "l3-msg-1", 0, "text", "你好", now, now);
      db.query("INSERT INTO message_part_rows (conversation_id, revision_id, ordinal, kind, payload, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .run("conv-l3", "l3-msg-2", 0, "image", JSON.stringify({ uri: "kelivo-file:///upload/pic.png" }), now, now);
      db.query("INSERT INTO asset_rows (id, content_hash, path, byte_size, created_at, last_referenced_at) VALUES (?, ?, ?, ?, ?, ?)")
        .run("asset-pic", "hash-pic", "kelivo-file:///upload/pic.png", 8, now, now);
    });
    const files: ZipFiles = {
      "settings.json": JSON.stringify(settings),
      "database/kelivo.db": dbBytes,
      "upload/pic.png": "PNG-L3HUB",
    };
    files["manifest.json"] = manifestFor(files, {
      includeChats: true,
      includeFiles: true,
      database: {
        entry: "database/kelivo.db",
        schemaVersion: 5,
        minimumReadableSchemaVersion: 2,
        conversationCount: 1,
        messageCount: 2,
      },
    });
    const summary = applyAndroidZipBackupFromPath(buildZip(files), DEFAULT_KELIVO_SYNC_OPTIONS) as any;
    expect(summary.origin).toBe("kelivo");
    expect(summary.kelivoSummary.conversations).toBe(1);
    expect(summary.report.filesMissing ?? 0).toBe(0);
    expect(summary.report.filesUnsupported ?? 0).toBe(0);
    const importedProvider = state.settings.providers.find((item) => item.id === "kelivo:l3-provider");
    expect(importedProvider).toBeTruthy();
    expect(importedProvider?.apiKey).toBe("l3-secret");
    const importedAssistant = state.settings.assistants.find((item) => item.name === "L3Hub 助手");
    expect(importedAssistant).toBeTruthy();
    expect(importedAssistant?.systemPrompt).toBe("L3 提示词");
    const l3Model = importedProvider?.models.find((item) => item.modelId === "l3-model");
    expect(l3Model).toBeTruthy();
    expect(importedAssistant?.chatModelId).toBe(l3Model!.id);
    expect(state.settings.chatModelId).toBe(l3Model!.id);
    const importedFile = state.files.find((item) => item.fileName === "pic.png");
    expect(importedFile).toBeTruthy();
    const assistantMessage = selectedMessages("conv-l3").find((item) => item.role === "ASSISTANT");
    const imagePart = (assistantMessage?.parts ?? []).find((part: any) => part.type === "image") as any;
    expect(imagePart?.url).toBe(`/api/files/${importedFile?.id}/content`);
  });

  test("settings-only 包：稳定键匹配、保留本地凭据、不按名重绑、多 Key/OAuth 告警与记忆兜底", () => {
    const existing = makeProvider({
      id: "kelivo:acme",
      name: "本地 Acme",
      baseUrl: "https://local.example/v1",
      type: "openai",
      apiKey: "local-secret",
      builtIn: false,
    });
    const sharedModel = makeModel("shared-model", "Shared Model");
    existing.models = [sharedModel];
    state.settings.providers.push(existing);
    const sameNameLocal = makeProvider({
      id: "local-same-name",
      name: "同名供应商",
      baseUrl: "https://local-same.example/v1",
      type: "openai",
      apiKey: "local-keep",
      builtIn: false,
    });
    sameNameLocal.models = [makeModel("local-model", "Local Model")];
    state.settings.providers.push(sameNameLocal);

    const settings = {
      provider_configs_v1: JSON.stringify({
        acme: {
          id: "acme",
          name: "Acme 远程",
          providerType: "openai",
          apiKey: "remote-secret",
          baseUrl: "https://remote.example/v1",
          models: ["shared-model", "new-model"],
          enabled: true,
          multiKeyEnabled: true,
          apiKeys: [{ id: "k1", key: "remote-key-2", isEnabled: true }],
        },
        "oauth-one": {
          id: "oauth-one",
          name: "OAuth One",
          providerType: "google",
          apiKey: "",
          baseUrl: "https://oauth.example/v1",
          models: ["oauth-model"],
          enabled: true,
          oauthProvider: "google",
          oauthCredentials: { refreshToken: "remote-refresh" },
        },
        "other-name": {
          id: "other-name",
          name: "同名供应商",
          providerType: "openai",
          apiKey: "other-secret",
          baseUrl: "https://other.example/v1",
          models: ["other-model"],
          enabled: true,
        },
      }),
      assistants_v1: JSON.stringify([{
        id: "remote-assistant",
        name: "远程助手",
        systemPrompt: "远程提示",
        chatModelProvider: "acme",
        chatModelId: "shared-model",
      }]),
      memory_entries_v1: JSON.stringify([{
        id: "remote-mem",
        scope: "global",
        content: "来自设置文件的记忆",
        type: "workflow",
        status: "active",
        entry_created_at: 1700000000000000,
        entry_updated_at: 1700000000000000,
      }]),
    };
    const files: ZipFiles = { "settings.json": JSON.stringify(settings) };
    files["manifest.json"] = manifestFor(files, {
      includeChats: false,
      includeFiles: false,
      scopeOverrides: { chats: false, files: false },
    });
    const summary = applyAndroidZipBackupFromPath(buildZip(files), DEFAULT_KELIVO_SYNC_OPTIONS) as any;
    expect(summary.origin).toBe("kelivo");
    expect(summary.kelivoSummary.conversations).toBe(0);
    expect(summary.kelivoSummary.multiKeyProviders).toBe(1);
    expect(summary.kelivoSummary.oauthProviders).toBe(1);
    expect(summary.kelivoSummary.unsupportedFiles ?? 0).toBe(0);
    expect(summary.report.kelivoWarnings?.length).toBe(2);
    expect(summary.report.kelivoWarnings.some((w: string) => w.includes("多 API Key"))).toBe(true);
    expect(summary.report.kelivoWarnings.some((w: string) => w.includes("OAuth"))).toBe(true);
    const warnings = buildImportWarnings(summary.report);
    expect(warnings.some((w) => w.includes("多 API Key"))).toBe(true);
    expect(warnings.some((w) => w.includes("OAuth"))).toBe(true);
    const acme = state.settings.providers.find((item) => item.id === "kelivo:acme");
    expect(acme?.apiKey).toBe("local-secret");
    expect(acme?.models.some((item) => item.modelId === "shared-model" && item.id === sharedModel.id)).toBe(true);
    expect(acme?.models.some((item) => item.modelId === "new-model")).toBe(true);
    expect(state.settings.providers.find((item) => item.id === "local-same-name")?.apiKey).toBe("local-keep");
    expect(state.settings.providers.some((item) => item.id === "kelivo:other-name")).toBe(true);
    expect(state.settings.providers.filter((item) => item.name === "同名供应商").length).toBe(2);
    const oauth = state.settings.providers.find((item) => item.id === "kelivo:oauth-one");
    expect(oauth).toBeTruthy();
    expect(oauth?.apiKey ?? "").toBe("");
    const assistant = state.settings.assistants.find((item) => item.name === "远程助手");
    expect(assistant?.systemPrompt).toBe("远程提示");
    expect(assistant?.chatModelId).toBe(sharedModel.id);
    expect(memoryStore.exportFlat().some((item) => item.content === "来自设置文件的记忆")).toBe(true);
  });

  test("附件多根安全导入：改写 kelivo-file URI，缺失与不支持来源分别报告", () => {
    const now = 1700000000000000;
    const settings = {
      assistants_v1: JSON.stringify([baseAssistant("assistant-attach", "附件测试助手")]),
    };
    const dbBytes = makeKelivoDb((db) => {
      insertSharedRows(db);
      db.query("INSERT INTO message_part_rows (conversation_id, revision_id, ordinal, kind, payload, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .run("conv-attach", "msg-user", 0, "text", "看图", now, now);
      db.query("INSERT INTO message_part_rows (conversation_id, revision_id, ordinal, kind, payload, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .run("conv-attach", "msg-assistant", 0, "image", JSON.stringify({ uri: "kelivo-file:///upload/pic.png" }), now, now);
      db.query("INSERT INTO message_part_rows (conversation_id, revision_id, ordinal, kind, payload, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .run("conv-attach", "msg-assistant", 1, "image", JSON.stringify({ uri: "kelivo-file:///images/thumb.png" }), now, now);
      const insertAsset = db.query("INSERT INTO asset_rows (id, content_hash, path, byte_size, thumbnail_path, created_at, last_referenced_at) VALUES (?, ?, ?, ?, ?, ?, ?)");
      insertAsset.run("asset-pic", "hash-pic", "kelivo-file:///upload/pic.png", 8, "kelivo-file:///images/thumb.png", now, now);
      insertAsset.run("asset-missing", "hash-missing", "kelivo-file:///upload/missing.png", 4, null, now, now);
      insertAsset.run("asset-external", "hash-external", "https://external.example/x.png", 4, null, now, now);
      insertAsset.run("asset-traversal", "hash-traversal", "kelivo-file:///upload/..%2F..%2Fevil.txt", 4, null, now, now);
    });
    const files: ZipFiles = {
      "settings.json": JSON.stringify(settings),
      "database/kelivo.db": dbBytes,
      "upload/pic.png": "PNG-ROOT",
      "images/thumb.png": "PNG-THUMB",
    };
    files["manifest.json"] = manifestFor(files, {
      includeChats: true,
      includeFiles: true,
      database: {
        entry: "database/kelivo.db",
        schemaVersion: 5,
        minimumReadableSchemaVersion: 2,
        conversationCount: 1,
        messageCount: 2,
      },
    });
    const summary = applyAndroidZipBackupFromPath(buildZip(files), DEFAULT_KELIVO_SYNC_OPTIONS) as any;
    expect(summary.origin).toBe("kelivo");
    expect(summary.report.filesMissing).toBe(1);
    expect(summary.report.filesUnsupported).toBe(2);
    const pic = state.files.find((item) => item.fileName === "pic.png");
    const thumb = state.files.find((item) => item.fileName === "thumb.png");
    expect(pic).toBeTruthy();
    expect(thumb).toBeTruthy();
    expect(state.files.some((item) => item.fileName === "missing.png")).toBe(false);
    const assistantMessage = selectedMessages("conv-attach").find((item) => item.role === "ASSISTANT");
    const images = (assistantMessage?.parts ?? []).filter((part: any) => part.type === "image") as any[];
    expect(images.map((part) => part.url)).toEqual([
      `/api/files/${pic?.id}/content`,
      `/api/files/${thumb?.id}/content`,
    ]);
    const warnings = buildImportWarnings(summary.report);
    expect(warnings.some((w) => w.includes("1 个附件在备份包里缺失"))).toBe(true);
    expect(warnings.some((w) => w.includes("2 个附件引用使用了不支持的来源"))).toBe(true);
  });
});
