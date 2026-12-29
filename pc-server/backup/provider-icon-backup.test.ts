// provider.icon 缓存随 PC 备份导出/恢复的回归：pc-backup 保留引用与文件，安卓 settings.json 剥离字段。
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.RIKKAHUB_PC_DATA_DIR = mkdtempSync(join(tmpdir(), "rkh-provider-icon-bak-"));

const jsonStore = await import("../persistence/json-store");
const { defaultState } = await import("../app-config/defaults");
const { dataDir } = await import("../foundation/paths");
const { createSettingsBackupZipToPath, FULL_BACKUP_SCOPE } = await import("./export");
const { applyAndroidZipBackupFromPath } = await import("./import");
const { readZipEntries } = await import("../files/index");
const { resolveCachedIconPath, storeCachedIcon } = await import("../assets/provider-icons");

import type { State } from "../foundation/types";

const priorState = jsonStore.state;
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7, 7, 7]);
let iconId = "";
let zipPath = "";

beforeAll(() => {
  jsonStore.setState(defaultState() as unknown as State);
  iconId = storeCachedIcon(PNG, "png");
  jsonStore.state.settings.providers.push({
    id: "icon-provider",
    type: "openai",
    name: "Icon Provider",
    enabled: true,
    builtIn: false,
    shortDescription: "",
    description: "",
    apiKey: "",
    baseUrl: "https://example.com/v1",
    icon: { kind: "cached", id: iconId, source: "favicon" },
    models: [],
    balanceOption: { enabled: false, apiPath: "/credits", resultPath: "data.total_credits" },
  } as never);
  zipPath = join(dataDir, "img-icon-backup.zip");
  createSettingsBackupZipToPath(zipPath, undefined, FULL_BACKUP_SCOPE);
});

afterAll(() => {
  jsonStore.setState(priorState);
  rmSync(zipPath, { force: true });
});

describe("provider.icon 备份往返", () => {
  test("导出：settings.json 剥离 icon、pc-backup 保留、zip 携带缓存文件", () => {
    const entries = readZipEntries(readFileSync(zipPath));
    const names = entries.map((entry) => entry.name);
    expect(names).toContain(`provider-icons/${iconId}`);

    const androidSettings = JSON.parse(entries.find((e) => e.name === "settings.json")!.data.toString("utf8"));
    const androidProvider = androidSettings.providers.find((p: { id: string }) => p.id === "icon-provider");
    expect(androidProvider.icon).toBeUndefined();

    const pcBackup = JSON.parse(entries.find((e) => e.name === "pc-backup.json")!.data.toString("utf8"));
    const pcProvider = pcBackup.state.settings.providers.find((p: { id: string }) => p.id === "icon-provider");
    expect(pcProvider.icon).toEqual({ kind: "cached", id: iconId, source: "favicon" });
  }, 30_000);

  test("导入：恢复 Provider 引用与缓存图标文件", () => {
    const cachedPath = resolveCachedIconPath(iconId)!;
    rmSync(cachedPath, { force: true });
    expect(existsSync(cachedPath)).toBe(false);
    jsonStore.setState(defaultState() as unknown as State);

    const result = applyAndroidZipBackupFromPath(zipPath);
    expect(result.settingsImported).toBe(true);
    const restored = jsonStore.state.settings.providers.find((p) => p.id === "icon-provider");
    expect(restored?.icon).toEqual({ kind: "cached", id: iconId, source: "favicon" });
    expect(existsSync(cachedPath)).toBe(true);
  }, 60_000);
});
