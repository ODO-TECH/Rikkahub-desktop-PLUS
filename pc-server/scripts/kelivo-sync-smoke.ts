// scripts/kelivo-sync-smoke.ts — Kelivo 双向同步的独立子进程冒烟。
// 用法：
//   bun run scripts/kelivo-sync-smoke.ts export <zipPath>
//   KELIVO_OPTIONS=conversations,assistants bun run scripts/kelivo-sync-smoke.ts import <zipPath>
//   bun run scripts/kelivo-sync-smoke.ts validate <zipPath>
// 由 backup/kelivo/roundtrip.test.ts 调用；独立进程是为了让 foundation/paths 拿到干净的
// RIKKAHUB_PC_DATA_DIR（同进程改 env 无效）。

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { loadState } from "../persistence/state-load";
import { flushSaveState, saveState, setState, state } from "../persistence/json-store";
import { getConversationsDb, resetConversationsDbTo } from "../conversations";
import { countConversations } from "../conversations/read-queries";
import { memoryStore } from "../memory";
import { defaultAssistant } from "../assistants/index";
import { model, provider } from "../model-providers";
import { applyAndroidZipBackupFromPath } from "../backup/import";
import { normalizeKelivoSyncOptions } from "../backup/kelivo/options";
import { createKelivoBackupZipToPath } from "../backup/kelivo/encode";
import { tempDir } from "../foundation/platform";
import { filesDir } from "../foundation/paths";
import { isRecord } from "../foundation/utils";

const [mode, zipPath] = process.argv.slice(2);
if (!mode || !zipPath) throw new Error("usage: kelivo-sync-smoke.ts <export|import|validate> <zip>");

function emit(payload: unknown) {
  console.log("RESULT " + JSON.stringify(payload));
}

function prepareSyntheticState() {
  const p = provider({
    id: "kelivo-test-provider",
    name: "Kelivo Test Provider",
    baseUrl: "https://example.invalid/v1",
    enabled: true,
    type: "openai",
    apiKey: "sk-test",
    builtIn: false,
  });
  p.models = [model("test-model", "Test Model")];
  state.settings.providers.push(p);
  state.settings.chatModelId = p.models[0].id;

  const assistant = {
    ...defaultAssistant(),
    id: "assistant-kelivo-test",
    name: "同步测试助手",
    systemPrompt: "你是测试助手",
    chatModelId: p.models[0].id,
    lorebookIds: ["book-test"],
    modeInjectionIds: ["inject-test"],
    quickMessageIds: ["quick-test"],
    presetMessages: [{ role: "USER", content: "预设" }],
  };
  state.settings.assistants.push(assistant);
  state.settings.assistantId = assistant.id;
  state.settings.lorebooks.push({
    id: "book-test",
    name: "测试世界书",
    description: "d",
    enabled: true,
    entries: [{
      id: "entry-test",
      name: "e",
      enabled: true,
      priority: 1,
      position: "after_system_prompt",
      role: "user",
      injectDepth: 4,
      content: "世界书内容",
      keywords: ["测试"],
      useRegex: false,
      caseSensitive: false,
      scanDepth: 4,
      constantActive: false,
    }],
  });
  state.settings.modeInjections.push({
    type: "mode",
    id: "inject-test",
    name: "测试注入",
    enabled: true,
    priority: 0,
    position: "after_system_prompt",
    content: "注入内容",
    injectDepth: 4,
    role: "user",
  });
  state.settings.quickMessages.push({ id: "quick-test", title: "快捷", content: "快捷内容" });
  state.settings.searchServices.push({ id: "search-test", type: "tavily", apiKey: "tvly-test", depth: "advanced" });
  state.settings.enableWebSearch = true;
  state.settings.exportKelivoBackup = true;
  // Kelivo 兼容备份开启即锁定为逐项导出，不能让「全部数据」并行开启。
  state.settings.backupAllData = false;
  // 可选：用统一同步选项裁剪导出（KELIVO_EXPORT_SCOPE=assistants,memories）。
  // 未设置时 12 项保持默认全开。
  const scopeEnv = process.env.KELIVO_EXPORT_SCOPE;
  if (scopeEnv) {
    const enabled = new Set(scopeEnv.split(",").map((key) => key.trim()).filter(Boolean));
    for (const key of Object.keys(state.settings.backupScope)) {
      (state.settings.backupScope as unknown as Record<string, boolean>)[key] = enabled.has(key);
    }
  }
  // 附件样本：用于验证 Kelivo 导出附件条目/URI 与关闭附件/关闭会话边界。
  const samplePath = join(filesDir, "1-note.txt");
  mkdirSync(filesDir, { recursive: true });
  writeFileSync(samplePath, "附件内容", "utf8");
  state.files.push({
    id: 1,
    path: samplePath,
    fileName: "note.txt",
    mime: "text/plain",
    size: Buffer.byteLength("附件内容"),
  });
  state.nextFileId = Math.max(Number(state.nextFileId ?? 1), 2);
  saveState();

  const at = 1_700_000_000_000;
  resetConversationsDbTo([{
    id: "conv-kelivo-test",
    assistantId: assistant.id,
    systemPrompt: null,
    title: "测试对话",
    chatSuggestions: ["建议1"],
    isPinned: true,
    createAt: at,
    updateAt: at + 100_000,
    messages: [
      {
        id: "node-u1",
        selectIndex: 0,
        messages: [{
          id: "msg-u1",
          role: "USER",
          parts: [{ type: "text", text: "你好" }],
          annotations: [],
          createdAt: new Date(at).toISOString(),
          finishedAt: null,
          modelId: null,
          usage: null,
          translation: null,
        }],
      },
      {
        id: "node-a1",
        selectIndex: 0,
        messages: [{
          id: "msg-a1",
          role: "ASSISTANT",
          parts: [
            { type: "reasoning", reasoning: "想一想", createdAt: new Date(at + 50_000).toISOString(), finishedAt: new Date(at + 60_000).toISOString() },
            { type: "text", text: "你好，世界" },
            { type: "tool", toolCallId: "tc1", toolName: "get_time_info", input: "{}", output: [{ type: "text", text: "ok" }], approvalState: { type: "auto" } },
            { type: "notice", title: "提示标题", text: "提示内容" },
            { type: "document", url: "/api/files/1/content", fileName: "note.txt", mime: "text/plain" },
          ],
          annotations: [],
          createdAt: new Date(at + 50_000).toISOString(),
          finishedAt: new Date(at + 100_000).toISOString(),
          modelId: "test-model",
          usage: { promptTokens: 10, completionTokens: 20, totalTokens: 30, cachedTokens: 0, durationMs: 500 },
          translation: null,
        }],
      },
      {
        id: "node-s1",
        selectIndex: 0,
        messages: [{
          id: "msg-s1",
          role: "SYSTEM",
          parts: [{ type: "text", text: "系统提示" }],
          annotations: [],
          createdAt: new Date(at + 110_000).toISOString(),
          finishedAt: null,
          modelId: null,
          usage: null,
          translation: null,
        }],
      },
      {
        id: "node-t1",
        selectIndex: 0,
        messages: [{
          id: "msg-t1",
          role: "TOOL",
          parts: [{ type: "tool", toolCallId: "tc2", toolName: "extra_tool", input: "{\"a\":1}", output: [{ type: "text", text: "done" }], approvalState: { type: "auto" } }],
          annotations: [],
          createdAt: new Date(at + 120_000).toISOString(),
          finishedAt: null,
          modelId: null,
          usage: null,
          translation: null,
        }],
      },
    ],
  }], []);

  memoryStore.importFlatMemories([
    { id: 0, assistantId: "__global__", content: "全局记忆内容", createdAt: at, updatedAt: at },
    { id: 0, assistantId: assistant.id, content: "助手记忆内容", createdAt: at + 1000, updatedAt: at + 1000 },
  ], "replace");
}

function unzipTo(zip: string, dir: string) {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  // 跨平台解压，与 backup/zip.ts createZipFromDirectory、backup/import.ts 的分支对称：
  // Windows 只有 PowerShell 稳（zip/unzip 不保证在 PATH，且非 ASCII 名会坏），Linux/macOS
  // 用 unzip（CI 与 NAS 容器都走这条）。此前这里无条件 spawn powershell.exe，Linux CI
  // 上直接 ENOENT，validate 模式的两个契约测试全红。
  const proc =
    process.platform === "win32"
      ? Bun.spawnSync({
          cmd: [
            "powershell.exe",
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            [
              "Add-Type -AssemblyName System.IO.Compression.FileSystem",
              `[System.IO.Compression.ZipFile]::ExtractToDirectory('${zip.replace(/'/g, "''")}', '${dir.replace(/'/g, "''")}')`,
            ].join("; "),
          ],
          timeout: 60_000,
        })
      : Bun.spawnSync({ cmd: ["unzip", "-q", "-o", zip, "-d", dir], timeout: 60_000 });
  if (proc.exitCode !== 0) {
    throw new Error(`unzipTo failed (exit ${proc.exitCode}): ${new TextDecoder().decode(proc.stderr ?? new Uint8Array()).slice(0, 500)}`);
  }
}

if (mode === "export") {
  setState(await loadState());
  prepareSyntheticState();
  await flushSaveState();
  const result = createKelivoBackupZipToPath(zipPath);
  emit(result);
  process.exit(0);
}

if (mode === "import") {
  setState(await loadState());
  const options = normalizeKelivoSyncOptions(process.env.KELIVO_OPTIONS ?? "");
  const summary = applyAndroidZipBackupFromPath(zipPath, options);
  await flushSaveState();
  const db = getConversationsDb();
  emit({
    summary,
    options,
    conversations: db ? countConversations(db) : -1,
    assistants: state.settings.assistants.map((assistant) => ({
      id: assistant.id,
      name: assistant.name,
      hasPrompt: assistant.systemPrompt.trim().length > 0,
      model: assistant.chatModelId,
      injections: assistant.modeInjectionIds,
      lorebooks: assistant.lorebookIds,
      quick: assistant.quickMessageIds,
    })),
    providers: state.settings.providers
      .filter((item) => item.id.startsWith("kelivo:"))
      .map((item) => ({ name: item.name, models: item.models.map((entry) => entry.modelId), apiKey: item.apiKey })),
    lorebooks: state.settings.lorebooks.flatMap((item) => (isRecord(item) ? [String(item.id)] : [])),
    injections: state.settings.modeInjections.flatMap((item) => (isRecord(item) ? [String(item.id)] : [])),
    quickMessages: state.settings.quickMessages.flatMap((item) => (isRecord(item) ? [String(item.id)] : [])),
    searchTypes: state.settings.searchServices.flatMap((item) => (isRecord(item) ? [String(item.type)] : [])),
    selectedModel: state.settings.chatModelId,
    memories: memoryStore.exportFlat().map((memory) => [memory.assistantId, memory.content]),
  });
  process.exit(0);
}

if (mode === "validate") {
  const extractDir = join(tempDir(), `kelivo-validate-${Date.now()}`);
  try {
    unzipTo(zipPath, extractDir);
    const manifest = JSON.parse(readFileSync(join(extractDir, "manifest.json"), "utf-8"));
    const entries: Record<string, { bytes: number; sha256: string }> = manifest.entries ?? {};
    const hashes: Record<string, boolean> = {};
    for (const [name, meta] of Object.entries(entries)) {
      const bytes = readFileSync(join(extractDir, name));
      const digest = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
      hashes[name] = bytes.length === meta.bytes && digest === meta.sha256;
    }
    const settingsJson = JSON.parse(readFileSync(join(extractDir, "settings.json"), "utf-8"));
    const entityKeys = [
      "assistants_v1", "provider_configs_v1", "provider_groups_v1", "mcp_servers_v1",
      "world_books_v1", "assistant_memories_v1", "quick_phrases_v1", "search_services_v1",
      "tts_services_v1", "instruction_injections_v1", "assistant_tags_v1", "memory_entries_v1",
      "workspaces_v1", "skills_v1", "user_profile_fields_v1",
    ];
    const entitiesAreStrings = Object.fromEntries(entityKeys.map((key) => [key, typeof settingsJson[key] === "string"]));
    const parsedEntities = Object.fromEntries(entityKeys.map((key) => {
      try { return [key, JSON.parse(settingsJson[key])]; } catch { return [key, null]; }
    }));
    const dbPath = join(extractDir, "database", "kelivo.db");
    const db = existsSync(dbPath) ? new Database(dbPath, { readonly: true }) : null;
    try {
      const arrayLength = (key: string) => (Array.isArray(parsedEntities[key])
        ? parsedEntities[key].length
        : Object.keys(parsedEntities[key] ?? {}).length);
      let tables: string[] = [];
      let userVersion = 0;
      let integrity = "ok";
      let foreignKeyIssues = 0;
      let counts = {
        assistants: 0,
        providers: 0,
        conversations: 0,
        messages: 0,
        parts: 0,
        memories: 0,
        worldBooks: 0,
        injections: 0,
        quick: 0,
        search: 0,
      };
      if (db) {
        const tableRows = db.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as Array<{ name: string }>;
        tables = tableRows.map((row) => row.name).sort();
        counts = {
          assistants: (db.query("SELECT count(*) c FROM assistant_rows").get() as { c: number }).c,
          providers: (db.query("SELECT count(*) c FROM provider_rows").get() as { c: number }).c,
          conversations: (db.query("SELECT count(*) c FROM conversation_rows").get() as { c: number }).c,
          messages: (db.query("SELECT count(*) c FROM message_rows").get() as { c: number }).c,
          parts: (db.query("SELECT count(*) c FROM message_part_rows").get() as { c: number }).c,
          memories: (db.query("SELECT count(*) c FROM memory_entry_rows").get() as { c: number }).c,
          worldBooks: (db.query("SELECT count(*) c FROM world_book_rows").get() as { c: number }).c,
          injections: (db.query("SELECT count(*) c FROM instruction_injection_rows").get() as { c: number }).c,
          quick: (db.query("SELECT count(*) c FROM quick_phrase_rows").get() as { c: number }).c,
          search: (db.query("SELECT count(*) c FROM search_service_rows").get() as { c: number }).c,
        };
        userVersion = (db.query("PRAGMA user_version").get() as { user_version: number }).user_version;
        integrity = (db.query("PRAGMA integrity_check").get() as { integrity_check: string }).integrity_check;
        foreignKeyIssues = (db.query("PRAGMA foreign_key_check").all()).length;
      } else {
        // settings-only 包没有数据库：计数直接来自 settings.json 的实体。
        counts = {
          assistants: arrayLength("assistants_v1"),
          providers: arrayLength("provider_configs_v1"),
          conversations: 0,
          messages: 0,
          parts: 0,
          memories: arrayLength("memory_entries_v1"),
          worldBooks: arrayLength("world_books_v1"),
          injections: arrayLength("instruction_injections_v1"),
          quick: arrayLength("quick_phrases_v1"),
          search: arrayLength("search_services_v1"),
        };
      }
      const actualFiles = [...new Bun.Glob("**/*").scanSync({ cwd: extractDir, onlyFiles: true })]
        .map((name) => name.replace(/\\/g, "/"))
        .filter((name) => name !== "manifest.json")
        .sort();
      const preflightIssues: string[] = [];
      const manifestRecord = manifest as Record<string, unknown>;
      if (manifestRecord.format !== "kelivo-backup") preflightIssues.push("manifest_format");
      if (typeof manifestRecord.formatVersion !== "number" || manifestRecord.formatVersion < 3) preflightIssues.push("manifest_format_version");
      if (typeof manifestRecord.payloadKind !== "string") preflightIssues.push("manifest_payload_kind");
      if (typeof manifestRecord.includeChats !== "boolean" || typeof manifestRecord.includeFiles !== "boolean") preflightIssues.push("manifest_fields");
      if (typeof manifestRecord.appVersion !== "string" || typeof manifestRecord.createdAtUtc !== "string") preflightIssues.push("manifest_fields");
      if (manifestRecord.secretsIncluded !== true) preflightIssues.push("manifest_secrets");
      const backupCategories = ["chats", "files", "assistants", "providers", "mcp", "environmentVariables", "skills", "worldBooks", "memories", "quickPhrases", "instructions", "workspaces", "searchServices", "speechServices", "settings"];
      const scopeRecord = isRecord(manifestRecord.scope) ? manifestRecord.scope : null;
      if (!scopeRecord) preflightIssues.push("manifest_scope");
      else for (const key of backupCategories) if (typeof scopeRecord[key] !== "boolean") preflightIssues.push(`manifest_scope:${key}`);
      if (!existsSync(join(extractDir, "settings.json"))) preflightIssues.push("settings.json");
      const manifestEntries = isRecord(manifestRecord.entries) ? manifestRecord.entries as Record<string, unknown> : null;
      if (!manifestEntries) preflightIssues.push("manifest_entries");
      else {
        const entryKeys = Object.keys(manifestEntries).sort();
        if (JSON.stringify(entryKeys) !== JSON.stringify(actualFiles)) preflightIssues.push("manifest_entries");
        const assetRoots = ["upload", "images", "avatars", "fonts", "skills", "workspaces", "sessions"];
        for (const name of entryKeys) {
          const meta = manifestEntries[name];
          if (!isRecord(meta) || typeof meta.bytes !== "number" || typeof meta.sha256 !== "string") { preflightIssues.push(`manifest_entry_meta:${name}`); continue; }
          const isAsset = assetRoots.some((root) => name === root || name.startsWith(root + "/"));
          const known = name === "settings.json" || name === "database/kelivo.db" || isAsset;
          if (!known) preflightIssues.push(`manifest_entry_scope:${name}`);
          if (isAsset && manifestRecord.includeFiles === false) preflightIssues.push(`manifest_files:${name}`);
          const actualPath = join(extractDir, name);
          if (!existsSync(actualPath)) { preflightIssues.push(`manifest_entry_missing:${name}`); continue; }
          const bytes = readFileSync(actualPath);
          const digest = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
          if (bytes.length !== meta.bytes) preflightIssues.push(`manifest_entry_size:${name}`);
          if (digest !== meta.sha256) preflightIssues.push(`manifest_entry_hash:${name}`);
        }
      }
      const hasDbFile = existsSync(join(extractDir, "database", "kelivo.db"));
      if (manifestRecord.payloadKind === "sqlite") {
        if (manifestRecord.includeChats !== true) preflightIssues.push("manifest_database:includeChats");
        if (!hasDbFile) preflightIssues.push("manifest_database:database_file");
        const dbMeta = isRecord(manifestRecord.database) ? manifestRecord.database : null;
        if (!dbMeta) preflightIssues.push("manifest_database");
        else {
          if (dbMeta.entry !== "database/kelivo.db") preflightIssues.push("manifest_database_entry");
          if (typeof dbMeta.schemaVersion !== "number" || !Number.isInteger(dbMeta.schemaVersion) || dbMeta.schemaVersion < 1) preflightIssues.push("manifest_schema_version");
          const minReadable = dbMeta.minimumReadableSchemaVersion;
          if (minReadable !== null && minReadable !== undefined) {
            if (typeof minReadable !== "number" || !Number.isInteger(minReadable) || minReadable < 1 || minReadable > Number(dbMeta.schemaVersion)) preflightIssues.push("manifest_minimum_readable");
          }
          if (db && (dbMeta.conversationCount !== counts.conversations || dbMeta.messageCount !== counts.messages)) preflightIssues.push("manifest_database_metadata");
          if (db && dbMeta.schemaVersion !== userVersion) preflightIssues.push("manifest_schema_user_version");
        }
      } else if (manifestRecord.payloadKind === "settings-only") {
        if (manifestRecord.includeChats !== false) preflightIssues.push("manifest_database:includeChats");
        if (hasDbFile) preflightIssues.push("manifest_database:database_file");
        if (manifestRecord.database !== undefined) preflightIssues.push("manifest_database:metadata");
      } else if (typeof manifestRecord.payloadKind === "string") {
        preflightIssues.push("manifest_payload_kind:unknown");
      }
      const roles = db ? (db.query("SELECT DISTINCT role FROM message_rows ORDER BY role").all() as Array<{ role: string }>).map((row) => row.role) : [];
      const partRows = db ? (db.query("SELECT kind, payload FROM message_part_rows ORDER BY part_id").all() as Array<{ kind: string; payload: string }>) : [];
      const partKinds = partRows.map((row) => row.kind);
      const toolCallPayloads = partRows.filter((row) => row.kind === "tool_call").map((row) => JSON.parse(row.payload));
      const filePayloads = partRows.filter((row) => row.kind === "file" || row.kind === "image").map((row) => JSON.parse(row.payload));
      emit({
        manifest: {
          format: manifest.format,
          formatVersion: manifest.formatVersion,
          payloadKind: manifest.payloadKind,
          includeChats: manifest.includeChats,
          includeFiles: manifest.includeFiles,
          secretsIncluded: manifest.secretsIncluded,
          scopeKeys: Object.keys(manifest.scope ?? {}).sort(),
          scope: manifest.scope,
          database: manifest.database,
        },
        preflight: { ok: preflightIssues.length === 0, issues: preflightIssues },
        hashes,
        tables,
        userVersion,
        integrity,
        foreignKeyIssues,
        counts,
        entitiesAreStrings,
        entityLengths: Object.fromEntries(entityKeys.map((key) => [key, arrayLength(key)])),
        preferences: {
          selectedModel: settingsJson.selected_model_v1,
          searchSelected: settingsJson.search_selected_v1,
          searchEnabled: settingsJson.search_enabled_v1,
          instructionsMap: settingsJson.instruction_injections_active_ids_by_assistant_v1,
          worldBooksMap: settingsJson.world_books_active_ids_by_assistant_v1,
        },
        roles,
        partKinds,
        toolCallPayloads,
        filePayloads,
        firstAssistant: parsedEntities.assistants_v1?.find((item: { name?: string }) => item.name === "同步测试助手") ?? null,
        firstProvider: parsedEntities.provider_configs_v1?.["kelivo-test-provider"] ?? null,
      });
    } finally {
      db?.close(true);
    }
  } finally {
    try { rmSync(extractDir, { recursive: true, force: true }); } catch { /* best-effort */ }
  }
  process.exit(0);
}

throw new Error(`unknown mode ${mode}`);
