// scripts/audit-e2e/probe-inbackend-shell.ts — 在"真·低完整性后端进程"里跑 shellRunsBash
// 前面 probe 用的是 Medium 父进程 spawn Low 子进程(句柄跨完整性,不能代表后端真实情况)。
// 这里把整个探针脚本自己以低完整性重启,再在里面调 getShellConfig/shellRunsBash——
// 这才是沙盒档下 bash 探测的真实路径。
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildLowSandboxEnvironment, spawnProcessAtLowIntegrity } from "../../pc-server/workspace/low-integrity";
import { setIntegrityLabels } from "../../pc-server/workspace/labeling";

const ROOT = join(import.meta.dir, "../..");
const dataDir = process.env.PROBE_DATA_DIR ?? join(ROOT, ".audit-e2e", "probe-backend");
mkdirSync(join(dataDir, "tmp"), { recursive: true });
mkdirSync(join(dataDir, "home"), { recursive: true });
const reportFile = join(dataDir, "report.json");
const isChild = process.env.RIKKAHUB_SANDBOX_LAUNCHED === "1";

if (!isChild) {
  setIntegrityLabels([dataDir], "low");
  const env = buildLowSandboxEnvironment(dataDir, process.env as Record<string, string>);
  const exe = process.execPath; // bun.exe
  const args = ["run", join(import.meta.dir, "probe-inbackend-shell.ts")];
  console.log(`[parent] relaunching self at LOW integrity: ${exe}`);
  const r = spawnProcessAtLowIntegrity({ exe, args, cwd: join(ROOT, "pc-server"), env, supervise: true });
  if (!r.ok || !r.child) { console.log("spawn failed:", r.error); process.exit(1); }
  for (let i = 0; i < 150; i++) { if (r.child.exitCode() !== null) break; await Bun.sleep(100); }
  console.log(`[parent] child exit=${r.child.exitCode()}`);
  r.child.dispose();
  console.log("[parent] report:", existsSync(reportFile) ? readFileSync(reportFile, "utf8") : "(no report)");
  process.exit(0);
}

// ── 子进程:此刻自己是低完整性,与真实后端同构 ──
const results: Record<string, unknown> = { integrity: "low(child)", pid: process.pid };
try {
  const { getShellConfig, shellRunsBash } = await import("../../pc-server/workspace/tools/shell");
  const { embeddedBashAvailableSync } = await import("../../pc-server/workspace/tools/embedded-bash");
  results.embeddedPath = embeddedBashAvailableSync();
  try {
    const cfg = getShellConfig();
    results.getShellConfig = { ok: true, shell: cfg.shell };
  } catch (e) {
    results.getShellConfig = { ok: false, error: String(e).slice(0, 400) };
  }
  // 直接对每个候选做 shellRunsBash,看谁过谁不过
  const cands = [
    join(ROOT, ".audit-e2e/data-b/runtime-bin/bash/usr/bin/bash.exe"),
    "D:\\Software\\Produce\\Git\\bin\\bash.exe",
    "D:\\Software\\Produce\\Git\\usr\\bin\\bash.exe",
  ].filter(existsSync);
  results.candidates = cands.map((p) => ({ path: p, runs: shellRunsBash({ shell: p, args: ["-c"] }) }));
} catch (e) {
  results.fatal = String(e).slice(0, 400);
}
writeFileSync(reportFile, JSON.stringify(results, null, 2));