// scripts/audit-e2e/probe-low-shells.ts — 实测:低完整性进程能启动哪些 shell?
// 这是 P1 方案选型的硬依据,不靠推断。用 spawnProcessAtLowIntegrity 逐个拉起候选,
// 让它把 echo 结果写进 dataDir(低完整性可写区),再读回来判定。
//
// 用法(Medium 下跑):
//   cd pc-server && bun run ../scripts/audit-e2e/probe-low-shells.ts
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { buildLowSandboxEnvironment, spawnProcessAtLowIntegrity } from "../../pc-server/workspace/low-integrity";
import { setIntegrityLabels, readIntegrityLabel } from "../../pc-server/workspace/labeling";

const ROOT = join(import.meta.dir, "../..");
const dataDir = join(ROOT, ".audit-e2e", "probe-low");
mkdirSync(join(dataDir, "tmp"), { recursive: true });
mkdirSync(join(dataDir, "home"), { recursive: true });
// 关键:先把 dataDir 标 Low(与 restricted-launch 同一步),否则子进程连自己的目录都写不了
const label = setIntegrityLabels([dataDir], "low");
console.log(`[label] ${JSON.stringify(label)} now=${readIntegrityLabel(dataDir)}`);
const env = buildLowSandboxEnvironment(dataDir, process.env as Record<string, string>);

interface Candidate { label: string; exe: string; args: (marker: string) => string[] }

const gitBash = join(ROOT, ".audit-e2e/data-b/runtime-bin/bash/usr/bin/bash.exe");
const candidates: Candidate[] = [
  { label: "embedded msys2 bash", exe: gitBash, args: (m) => ["-c", `echo ${m}`] },
  { label: "cmd.exe", exe: "C:\\Windows\\System32\\cmd.exe", args: (m) => ["/d", "/s", "/c", `echo ${m}`] },
  { label: "powershell", exe: "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe", args: (m) => ["-NoProfile", "-Command", `Write-Output '${m}'`] },
  { label: "pwsh (if any)", exe: "C:\\Program Files\\PowerShell\\7\\pwsh.exe", args: (m) => ["-NoProfile", "-Command", `Write-Output '${m}'`] },
];

for (const c of candidates) {
  if (!existsSync(c.exe)) { console.log(`SKIP  ${c.label} — not installed (${c.exe})`); continue; }
  const marker = `LOW_OK_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  // 让子进程把结果写进 dataDir(Low 可写),而不是靠捕获 stdout(该 API 不接管管道)
  const outFile = join(dataDir, `probe-${c.label.replace(/[^\w]/g, "_")}.txt`);
  try { rmSync(outFile, { force: true }); } catch { /* ignore */ }
  const writeArgs = c.label.includes("cmd")
    ? ["/d", "/s", "/c", `echo ${marker}> "${outFile}"`]
    : c.label.includes("bash")
      ? ["-c", `echo ${marker} > "${outFile.replace(/\\/g, "/")}"`]
      : ["-NoProfile", "-Command", `Set-Content -Path '${outFile}' -Value '${marker}'`];

  const res = spawnProcessAtLowIntegrity({ exe: c.exe, args: writeArgs, cwd: dataDir, env, supervise: true });
  if (!res.ok || !res.child) {
    console.log(`FAIL  ${c.label} — spawn refused: ${res.error}`);
    continue;
  }
  // 等最多 8s
  let exited: number | null = null;
  for (let i = 0; i < 80; i++) {
    exited = res.child.exitCode();
    if (exited !== null) break;
    await Bun.sleep(100);
  }
  res.child.dispose();
  const wrote = existsSync(outFile);
  const content = wrote ? readFileSync(outFile, "utf8").trim() : "";
  const ok = wrote && content.includes(marker);
  console.log(`${ok ? "OK  " : "FAIL"}  ${c.label.padEnd(22)} pid=${res.pid} exit=${exited} wrote=${wrote} content=${JSON.stringify(content.slice(0, 40))}`);
}
console.log(`\nprobe dir: ${dataDir}`);