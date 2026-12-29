import { ensureMockProvider, get, runScript, setBase } from "./drive";
setBase("http://127.0.0.1:17502");
const ws = await get("workspaces");
const wsList = (ws.json as { workspaces?: Array<{ id: string; name: string }> })?.workspaces ?? [];
const wsId = wsList.find(w => w.name === "audit-b-ext")?.id;
if (!wsId) process.exit(1);
await ensureMockProvider(18132);
// 1) 简单命令无重定向
const r1 = await runScript(`p1-${Date.now()}`, wsId, [{ tool: "bash", args: { command: "echo hi" } }], { timeoutMs: 60000 });
console.log("1 echo:", JSON.stringify(r1.tool?.output ?? []).slice(0,300), "state:", r1.tool?.approvalState.type);
// 2) pwd
const r2 = await runScript(`p2-${Date.now()}`, wsId, [{ tool: "bash", args: { command: "pwd" } }], { timeoutMs: 60000 });
console.log("2 pwd:", JSON.stringify(r2.tool?.output ?? []).slice(0,300));
