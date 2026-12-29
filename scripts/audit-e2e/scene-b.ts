import { createFolderWorkspace, ensureMockProvider, post, setBase } from "./drive";
setBase(process.env.RDP_BASE ?? "http://127.0.0.1:17502");
const wsRoot = `${import.meta.dir}/../../.audit-e2e/ext-ws`;
const extra = `${import.meta.dir}/../../.audit-e2e/extra-ws`;
const wsId = await createFolderWorkspace("audit-b-ext", wsRoot, "balanced");
await ensureMockProvider(Number(process.env.MOCK_PORT ?? "18132"));
const extraRes = await post("settings/sandbox-extra-dirs", { dirs: [extra] });
await post("settings/workspace-audit", { rulesText: "", fastAllow: true });
console.log("ws=", wsId, "extraDirs=", extraRes.status, extraRes.text.slice(0, 120));
