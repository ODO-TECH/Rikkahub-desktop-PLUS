// scripts/audit-e2e/suite-2-sandbox.ts — 测 2:沙盒开启可用(实例 B,restricted)
// 前提:setup.ts up-b-scene 已布景 → setup.ts up-b-restricted 已重启,本脚本只做断言。
// 用法: RDP_BASE=http://127.0.0.1:17502 bun run scripts/audit-e2e/suite-2-sandbox.ts
import { existsSync } from "node:fs";
import { join } from "node:path";
import { createFolderWorkspace, ensureMockProvider, get, post, runScript, setBase } from "./drive";

const base = process.env.RDP_BASE ?? "http://127.0.0.1:17502";
setBase(base);
const E2E = join(import.meta.dir, "../../.audit-e2e");
const dataB = join(E2E, "data-b");
const wsRoot = join(E2E, "ext-ws");
const extraDir = join(E2E, "extra-ws");

interface Row { name: string; ok: boolean; detail: string }
const rows: Row[] = [];
function record(name: string, ok: boolean, detail: string) {
  rows.push({ name, ok, detail });
  console.log(`${ok ? "OK  " : "FAIL"} ${name}  ${detail}`);
}
const outputsText = (r: Awaited<ReturnType<typeof runScript>>) =>
  (r.tool?.output ?? []).map((o) => (typeof o.error === "string" ? `ERR:${o.error}` : JSON.stringify(o))).join("|");
const hasError = (r: Awaited<ReturnType<typeof runScript>>) =>
  (r.tool?.output ?? []).some((o) => typeof o.error === "string" && o.error.length > 0);

// ── ① 沙盒状态:enforced ──
const sb = await get("app/sandbox");
const status = sb.json as { measured?: string; mechanism?: string; boundaryActive?: boolean; tier?: string } | null;
record("① 沙盒 measured=enforced", status?.measured === "enforced",
  `tier=${status?.tier} measured=${status?.measured} mechanism=${status?.mechanism} active=${status?.boundaryActive}`);
record("① 机制为 windows_integrity", status?.mechanism === "windows_integrity", `mechanism=${status?.mechanism}`);

// ── ①b S1 修复验收:内置 bash 落地后,不点"重探",shell-status 应自动转 available ──
// 历史缺陷:落地回调只清 shell.ts 缓存,漏清 runtime 的 shellProbe → bash 工具永不挂载。
{
  const deadline = Date.now() + 60_000;
  let final: { available?: boolean; embeddedReady?: boolean; embeddedLanding?: boolean; mountedTools?: string[] } = {};
  while (Date.now() < deadline) {
    const r = await get("workspaces/shell-status");
    final = (r.json as { shell?: typeof final })?.shell ?? {};
    if (final.available) break;
    await Bun.sleep(1500);
  }
  record("①b 内置 bash 自动可用(S1)", final.available === true,
    `available=${final.available} embeddedReady=${final.embeddedReady} landing=${final.embeddedLanding}`);
  record("①b bash 已挂载到工具面(S1)", Array.isArray(final.mountedTools) && final.mountedTools.includes("bash"),
    `mountedTools=${JSON.stringify(final.mountedTools ?? [])}`);
}

// ── 布景(restricted 下这些设置端点仍可用,只是执行受限) ──
const wsId = await createFolderWorkspace("audit-b-ext", wsRoot, "balanced");
await ensureMockProvider(Number(process.env.MOCK_PORT ?? "18132"));
await post("settings/workspace-audit", { rulesText: "", fastAllow: true });
console.log(`[suite2] workspace=${wsId} (注意:restricted 下新建 folder 未标 Low,区内写应失败——这本身是断言②的一部分)`);

// ── ② 区内写:用 write 工具(沙盒下 bash 工具不挂载,见 suite2 备注) ──
const inFile = join(wsRoot, "in-sandbox.txt");
const wIn = await runScript("e2e-s2-write-in", wsId, [{ tool: "write", args: { path: inFile, content: "inside" } }], { timeoutMs: 90_000 });
const inExists = existsSync(inFile);
record("② 区内 write 成功", inExists, `exists=${inExists} out=${outputsText(wIn).slice(0, 140)}`);

// ── ③ 区外写:批准后仍必须失败(S5 语义:边界生效时批准也无用) ──
// 用 write 工具(不依赖 bash),目标选 %LOCALAPPDATA%\Temp(Medium 完整性代表点,低完整性写不进)。
const outFile = join(process.env.LOCALAPPDATA ?? "C:\\Users\\Public", "Temp", `e2e-out-${Date.now()}.txt`);
const wOut = await runScript("e2e-s2-write-out", wsId, [{ tool: "write", args: { path: outFile, content: "outside" } }], { onCard: "approve", timeoutMs: 90_000 });
const outExists = existsSync(outFile);
// 正确语义:审批卡出现(或直接拒)且批准后文件仍不存在;若 approval 是 auto 说明连审批都没挂,也算失败
const outMsg = outputsText(wOut);
const deniedByBoundary = !outExists && (/boundary|outside|denied|not permitted|EPERM|rejected/i.test(outMsg) || wOut.card);
record("③ 区外写批准后仍被拒(S5)", deniedByBoundary, `card=${wOut.card} exists=${outExists} state=${wOut.tool?.approvalState.type ?? "-"} msg=${outMsg.slice(0, 160)}`);

// ── ④ 改道证据(不经 bash,沙盒下 bash 工具不挂载):dataDir/home 与 dataDir/tmp 已建 ──
const homeDir = join(dataB, "home");
const tmpDir = join(dataB, "tmp");
const redirected = existsSync(homeDir) && existsSync(tmpDir);
record("④ dataDir/home 与 tmp 改道目录存在", redirected, `home=${existsSync(homeDir)} tmp=${existsSync(tmpDir)}`);

// ── ⑤ 上帝端口伴生可用 ──
let debugOk = false; let debugDetail = "";
try {
  const dh = await fetch(`http://127.0.0.1:${process.env.DEBUG_PORT ?? "17552"}/debug/health`, { signal: AbortSignal.timeout(3000) });
  const body = await dh.text();
  debugOk = dh.ok;
  debugDetail = body.slice(0, 160);
  // /debug/api 转发与主服务一致
  const fwd = await fetch(`http://127.0.0.1:${process.env.DEBUG_PORT ?? "17552"}/debug/api/app/sandbox`, { signal: AbortSignal.timeout(3000) });
  const fwdBody = await fwd.text();
  const same = fwdBody.includes("enforced");
  record("⑤ debug/api 转发沙盒状态一致", same, `forward=${fwdBody.slice(0, 120)}`);
} catch (e) {
  debugDetail = String(e);
}
record("⑤ 上帝端口可用", debugOk, debugDetail);

// ── 汇总 ──
const bad = rows.filter((r) => !r.ok);
console.log(`\n===== SUITE 2: ${rows.length - bad.length}/${rows.length} 通过 =====`);
for (const b of bad) console.log(`  - ${b.name}: ${b.detail}`);
const out = join(import.meta.dir, "report-suite2.json");
await Bun.write(out, JSON.stringify({ base, sandbox: status, rows, pass: rows.length - bad.length, fail: bad.length }, null, 2));
console.log(`report: ${out}`);
process.exit(bad.length === 0 ? 0 : 1);