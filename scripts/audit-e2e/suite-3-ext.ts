// scripts/audit-e2e/suite-3-ext.ts — 测 3:沙盒开启+手动放行时,其它目录的 skill / MCP / 工具正常
// 前提:实例 B 已 restricted 运行,且工作区 root(ext-ws)在 restricted 启动前已存在(已被标 Low)。
// 用法: RDP_BASE=http://127.0.0.1:17502 bun run scripts/audit-e2e/suite-3-ext.ts
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ensureMockProvider, get, post, runScript, setBase } from "./drive";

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

// ── 布景:skill 文件 + 工作区 + 助手绑定 + 额外可写目录 ──
const skillName = "e2e-skill";
const skillDir = join(dataB, "skills", skillName);
mkdirSync(skillDir, { recursive: true });
writeFileSync(join(skillDir, "SKILL.md"), `---\nname: ${skillName}\ndescription: e2e sandbox skill test\n---\n\n# E2E Skill\n\nThis skill's only job is to prove use_skill works under the restricted sandbox.\nMark: SKILL_OK_7391\n`, "utf8");
mkdirSync(wsRoot, { recursive: true });
mkdirSync(extraDir, { recursive: true });
console.log(`[suite3] skill at ${skillDir}`);

// 助手:显式启用 skill(assistant/skills 端点校验已安装列表)
const probes = await get("settings");
const assistants = (probes.json as { assistants?: Array<{ id: string; name?: string }> })?.assistants ?? [];
const auditAssistant = assistants.find((a) => a.name === "audit-e2e") ?? assistants.at(-1);
if (!auditAssistant) { console.log("FAIL: no assistant"); process.exit(1); }
await ensureMockProvider(Number(process.env.MOCK_PORT ?? "18132"));
await post("settings/assistant/detail", { ...auditAssistant, id: auditAssistant.id, name: "audit-e2e", enabledSkills: [skillName], mcpServers: [], chatModelId: "audit-model" });
const sk = await post("settings/assistant/skills", { assistantId: auditAssistant.id, enabledSkills: [skillName] });
record("skill 绑定到助手", sk.status === 200, `status=${sk.status} ${sk.text.slice(0, 120)}`);

const wsId = await (async () => {
  const list = await get("workspaces");
  const wss = (list.json as { workspaces?: Array<{ id: string; name: string }> })?.workspaces ?? [];
  return wss.find((w) => w.name === "audit-b-ext")?.id;
})();
if (!wsId) { console.log("FAIL: workspace missing (run suite-2 first)"); process.exit(1); }
await post("settings/workspace-audit", { rulesText: "", fastAllow: true });

// ── ① skill:use_skill 在沙盒下能读到技能正文 ──
{
  const r = await runScript("e2e-s3-skill", wsId, [{ tool: "use_skill", args: { name: skillName } }], { onCard: "approve", timeoutMs: 90_000 });
  const text = outputsText(r);
  record("① use_skill 读到技能正文", text.includes("SKILL_OK_7391"), `card=${r.card} out=${text.slice(0, 200)}`);
}

// ── ② 工作区内工具:read/write 在 Low 目录下正常 ──
{
  const target = join(wsRoot, "tool-file.txt");
  const w = await runScript("e2e-s3-write", wsId, [{ tool: "write", args: { path: target, content: "TOOL_WRITE_OK_5512" } }], { timeoutMs: 90_000 });
  const wrote = existsSync(target);
  const rd = await runScript("e2e-s3-read", wsId, [{ tool: "read", args: { path: target } }], { timeoutMs: 90_000 });
  const readBack = outputsText(rd).includes("TOOL_WRITE_OK_5512");
  record("② write+read 工作区内正常(Low 已标)", wrote && readBack, `wrote=${wrote} readBack=${readBack} err=${outputsText(w).slice(0, 120)}`);
}

// ── ③ bash 在 Low 工作区写文件(已知限制:沙盒下 MSYS2 bash 无法启动,记录为 SKIP 而非 FAIL) ──
{
  const target = join(wsRoot, "bash-low.txt");
  const r = await runScript("e2e-s3-bash", wsId, [{ tool: "bash", args: { command: `echo BASH_LOW_OK > "${target}"` } }], { timeoutMs: 90_000 });
  const out = outputsText(r);
  // S1 修复后沙盒档 bash 应已挂载并可用;仍报 Unknown tool 说明修复未生效(硬失败,不再 SKIP)
  const bashMounted = !out.includes("Unknown tool: bash");
  const wrote = existsSync(target);
  record("③ bash 在 Low 工作区写成功(S1 修复验收)", bashMounted && wrote,
    `mounted=${bashMounted} exists=${wrote} out=${out.slice(0, 160)}`);
}

// ── ④ stdio MCP:沙盒下子进程能起、能调用 ──
{
  const mcpId = "e2e-mini-mcp";
  const mcpScript = join(import.meta.dir, "mini-mcp.ts");
  const detail = await post("settings/mcp-server/detail", {
    id: mcpId, type: "stdio", name: "e2e-mini",
    command: Bun.which("bun") ?? "bun", args: [mcpScript],
    env: [], cwd: "",
    commonOptions: { enable: true, name: "e2e-mini", headers: [], tools: [] },
  });
  record("④a MCP 服务器注册", detail.status === 200, `status=${detail.status} ${detail.text.slice(0, 140)}`);
  const sync = await post("settings/mcp-server/sync", { serverId: mcpId });
  record("④b MCP 同步 tools/list", sync.status === 200, `status=${sync.status} ${sync.text.slice(0, 160)}`);
  // 绑定到助手 + 调用 echo
  await post("settings/assistant/mcp", { assistantId: auditAssistant.id, mcpServerIds: [mcpId] });
  const call = await runScript("e2e-s3-mcp", wsId, [{ tool: "mcp__echo", args: { text: "MCP_SANDBOX_OK" } }], { onCard: "approve", timeoutMs: 90_000 });
  const out = outputsText(call);
  record("④c MCP echo 调用返回", out.includes("echo:MCP_SANDBOX_OK"), `card=${call.card} out=${out.slice(0, 200)}`);
}

// ── 汇总 ──
const bad = rows.filter((r) => !r.ok);
console.log(`\n===== SUITE 3: ${rows.length - bad.length}/${rows.length} 通过 =====`);
for (const b of bad) console.log(`  - ${b.name}: ${b.detail}`);
const out = join(import.meta.dir, "report-suite3.json");
await Bun.write(out, JSON.stringify({ base, rows, pass: rows.length - bad.length, fail: bad.length }, null, 2));
console.log(`report: ${out}`);
process.exit(bad.length === 0 ? 0 : 1);