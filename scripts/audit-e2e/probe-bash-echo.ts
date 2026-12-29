// scripts/audit-e2e/probe-bash-echo.ts — 低完整性下 bash 的 echo/重定向行为细分
// 目的:定位"沙盒档下 bash 探测失败"的真实原因(已证明 MSYS2 bash 在低完整性下能跑)。
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { buildLowSandboxEnvironment, spawnProcessAtLowIntegrity } from "../../pc-server/workspace/low-integrity";
import { setIntegrityLabels } from "../../pc-server/workspace/labeling";

const ROOT = join(import.meta.dir, "../..");
const dataDir = join(ROOT, ".audit-e2e", "probe-low");
mkdirSync(join(dataDir, "tmp"), { recursive: true });
setIntegrityLabels([dataDir], "low");
const env = buildLowSandboxEnvironment(dataDir, process.env as Record<string, string>);
const bash = join(ROOT, ".audit-e2e/data-b/runtime-bin/bash/usr/bin/bash.exe");
const posix = (p: string) => p.split("\\").join("/");

async function run(label: string, args: string[]) {
  const r = spawnProcessAtLowIntegrity({ exe: bash, args, cwd: dataDir, env, supervise: true });
  if (!r.ok || !r.child) { console.log(`${label}: spawn FAILED ${r.error}`); return; }
  let exit: number | null = null;
  for (let i = 0; i < 80; i++) { exit = r.child.exitCode(); if (exit !== null) break; await Bun.sleep(100); }
  r.child.dispose();
  console.log(`${label}: spawn ok pid=${r.pid} exit=${exit}`);
}

const out = join(dataDir, "echo-test.txt");
await run("A 纯 echo(无重定向)", ["-c", "echo hello"]);
await run("B echo + 重定向到 dataDir", ["-c", `echo __rikkahub_shell_ok__ > "${posix(out)}"`]);
console.log(`   B 产物: exists=${existsSync(out)} content=${existsSync(out) ? JSON.stringify(readFileSync(out, "utf8").trim()) : "-"}`);
await run("C echo + 重定向到 /tmp(fstab usertemp)", ["-c", "echo tmp_ok > /tmp/rikkahub-probe.txt"]);
await run("D pwd(看 MSYS 启动自检)", ["-c", "pwd"]);
await run("E 用 -lc(login shell)", ["-lc", "echo login_ok"]);
console.log(`\nenv.TEMP=${env.TEMP}\nenv.TMP=${env.TMP}\nenv.HOME=${env.HOME}`);