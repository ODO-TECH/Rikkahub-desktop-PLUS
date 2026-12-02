import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { missingLinuxTools } from "./linux-tools";

(process.platform === "linux" ? describe : describe.skip)("optional Linux tool diagnostics", () => {
  test("finds executable symlinks and either clipboard provider across PATH entries", async () => {
    const root = mkdtempSync(join(tmpdir(), "reimu-linux-tools-"));
    const first = join(root, "first"), second = join(root, "second");
    mkdirSync(first); mkdirSync(second);
    try {
      for (const command of ["unzip", "zip", "xclip", "espeak-ng"]) {
        symlinkSync("/bin/true", join(second, command));
      }
      // A broken first candidate must not hide a valid one later in PATH.
      symlinkSync(join(root, "missing"), join(first, "zip"));
      expect(await missingLinuxTools(`${first}:${second}`)).toEqual([]);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("reports missing/non-executable tools and does not mistake a directory for a tool", async () => {
    const root = mkdtempSync(join(tmpdir(), "reimu-linux-tools-"));
    try {
      mkdirSync(join(root, "unzip"));
      writeFileSync(join(root, "zip"), "not executable");
      chmodSync(join(root, "zip"), 0o600);
      symlinkSync("/bin/true", join(root, "wl-copy"));
      expect(await missingLinuxTools(root)).toEqual([
        "unzip  (backup restore from ZIP)", "zip  (backup export)", "espeak-ng  (system TTS)",
      ]);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
