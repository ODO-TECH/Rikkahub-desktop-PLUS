// Optional desktop/export tools must not hold up HTTP readiness. In particular,
// unsuccessful synchronous PATH lookups can be slow on a developer's machine.
import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { delimiter, join } from "node:path";

const toolGroups = [
  { commands: ["unzip"], description: "unzip  (backup restore from ZIP)" },
  { commands: ["zip"], description: "zip  (backup export)" },
  { commands: ["wl-copy", "xclip"], description: "wl-clipboard or xclip  (clipboard tool)" },
  { commands: ["espeak-ng"], description: "espeak-ng  (system TTS)" },
] as const;

/** Inspect argv executable candidates without running them. Keep PATH order,
 * follow symlinks, and require an executable file, as the actual tools do. */
export async function missingLinuxTools(path = process.env.PATH ?? ""): Promise<string[]> {
  const directories = [...new Set(path.split(delimiter))];
  const has = async (command: string): Promise<boolean> => {
    for (const directory of directories) {
      const candidate = join(directory || ".", command);
      try {
        await access(candidate, constants.X_OK);
        if ((await stat(candidate)).isFile()) return true;
      } catch { /* Missing/inaccessible PATH entries are normal. */ }
    }
    return false;
  };
  const checks = await Promise.all(toolGroups.map(async group => {
    const found = await Promise.all(group.commands.map(has));
    return found.some(Boolean) ? null : group.description;
  }));
  return checks.filter((value): value is NonNullable<typeof value> => value !== null);
}

/** Advisory only: readiness and application behavior do not depend on this. */
export async function warnMissingLinuxTools(): Promise<void> {
  if (process.platform !== "linux") return;
  try {
    const missing = await missingLinuxTools();
    if (missing.length) {
      console.warn("[startup] Missing optional Linux tools — some features will not work:");
      for (const dependency of missing) console.warn(`  - ${dependency}`);
    }
  } catch { /* Diagnostics must never prevent startup. */ }
}
