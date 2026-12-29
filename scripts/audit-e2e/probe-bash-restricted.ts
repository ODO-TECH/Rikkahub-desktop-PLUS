import { ensureMockProvider, post, get, runScript, setBase } from "./drive";
setBase("http://127.0.0.1:17502");
const wsRoot = `${import.meta.dir}/../../.audit-e2e/ext-ws`;
// 用全新会话
const convId = `e2e-fresh-${Date.now()}`;
const ws = await get("workspaces");
const wsList = (ws.json as { workspaces?: Array<{ id: string; name: string }> })?.workspaces ?? [];
const wsId = wsList.find(w => w.name === "audit-b-ext")?.id;
if (!wsId) { console.log("no workspace"); process.exit(1); }
await ensureMockProvider(18132);
const sh = await get("workspaces/shell-status");
console.log("shell-status:", JSON.stringify((sh.json as any)?.shell?.mountedTools));
const target = `${wsRoot}/fresh-bash.txt`;
const r = await runScript(convId, wsId, [{ tool: "bash", args: { command: `echo FRESH_OK > "${target}"` } }], { timeoutMs: 90000 });
const { existsSync } = await import("node:fs");
console.log("card:", r.card, "out:", JSON.stringify(r.tool?.output ?? []).slice(0,200));
console.log("file written:", existsSync(target));
