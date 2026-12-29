// scripts/audit-e2e/drive.ts — 审批链驱动器:经 HTTP/SSE 发消息、等卡、放行/拒绝、解析工具结果。
// 协议(全部由 pc-server 源码确证):
//   发消息 POST /api/conversations/:id/messages {parts:[{type:"text",text}],executionMode:"agent",workspaceId}
//   → 202;轮询 GET /api/conversations/:id 找 pending 审批卡(approvalState.type==="pending");
//   决议 POST /api/conversations/:id/tool-approval {toolCallId,approved,reason?};
//   终局:节点里 tool part 的 output 出现 {error} 或非 pending 的 approvalState。
export interface DriveConfig {
  baseUrl: string; // http://127.0.0.1:PORT
}

const cfg: DriveConfig = { baseUrl: process.env.RDP_BASE ?? "http://127.0.0.1:17501" };

export function setBase(url: string) { cfg.baseUrl = url; }

async function api<T = unknown>(path: string, method: string, body?: unknown): Promise<{ status: number; json: T | null; text: string }> {
  const res = await fetch(`${cfg.baseUrl}/api/${path}`, {
    method,
    headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json: T | null = null;
  try { json = JSON.parse(text) as T; } catch { /* keep text */ }
  return { status: res.status, json, text };
}

export interface ToolInfo {
  toolCallId: string;
  toolName: string;
  approvalState: { type: string; reasonCode?: string; ruleId?: string; reason?: string; reasonSummary?: string };
  input: string;
  output: Array<{ error?: string; [k: string]: unknown }>;
}

interface NodeDto { id: string; messages: Array<{ role: string; parts: ToolInfo[] & Array<{ type: string; text?: string }> }> }
interface ConvDto { messages: NodeDto[]; isGenerating?: boolean }

/** 从会话 DTO 提取全部 tool part(按节点序)与文本。 */
export function scanConversation(conv: ConvDto): { tools: ToolInfo[]; texts: string[] } {
  const tools: ToolInfo[] = [];
  const texts: string[] = [];
  for (const node of conv.messages ?? []) {
    for (const msg of node.messages ?? []) {
      for (const part of msg.parts ?? []) {
        if (part.type === "tool") tools.push(part as unknown as ToolInfo);
        else if (part.type === "text" && (part as { text?: string }).text) texts.push((part as { text: string }).text);
      }
    }
  }
  return { tools, texts };
}

export async function getConversation(id: string): Promise<ConvDto> {
  const { json } = await api<ConvDto>(`conversations/${id}`, "GET");
  if (!json) throw new Error(`GET conversation ${id} failed`);
  return json;
}

export interface StepOutcome {
  /** 是否弹了审批卡(观察到过 pending) */
  card: boolean;
  /** pending 卡的 approvalState(最后一次观察) */
  approval?: ToolInfo["approvalState"];
  /** 工具 part(终局) */
  tool?: ToolInfo;
  /** 本条消息出现过的全部工具 part(按序,多步链断言用) */
  tools: ToolInfo[];
  /** 会话最终文本 */
  texts: string[];
  /** 判定信息 */
  note?: string;
}

/** 发一条带 <AUDIT_TEST> 步骤的消息,等工具终局。
 *  协议纪律:任何 pending 卡必须在本函数返回前落决议(approve/deny),否则会话停在
 *  awaiting_approval 占住生成通道,污染后续用例。 */
export async function runScript(
  conversationId: string,
  workspaceId: string,
  steps: Array<{ tool: string; args: Record<string, unknown> }>,
  opts: { onCard?: "approve" | "deny"; onCardRule?: (approval: ToolInfo["approvalState"]) => "approve" | "deny"; timeoutMs?: number } = {},
): Promise<StepOutcome> {
  const text = steps.map((s) => `<AUDIT_TEST b64="${Buffer.from(JSON.stringify(s)).toString("base64")}"/>`).join(" ");
  const sent = await api(`conversations/${conversationId}/messages`, "POST", {
    parts: [{ type: "text", text }],
    executionMode: "agent",
    workspaceId,
  });
  if (sent.status !== 202 && sent.status !== 200) throw new Error(`send failed ${sent.status}: ${sent.text.slice(0, 200)}`);

  const timeoutMs = opts.timeoutMs ?? 120_000;
  const deadline = Date.now() + timeoutMs;
  let cardSeen = false;
  let cardApproval: ToolInfo["approvalState"] | undefined;
  const responded = new Set<string>();
  let finalTool: ToolInfo | undefined;
  let allTools: ToolInfo[] = [];

  while (Date.now() < deadline) {
    await Bun.sleep(300);
    const conv = await getConversation(conversationId);
    const { tools, texts } = scanConversation(conv);
    allTools = tools;
    const tool = tools.at(-1);
    if (!tool) continue;
    finalTool = tool;
    if (tool.approvalState.type === "pending") {
      cardSeen = true;
      cardApproval = tool.approvalState;
      const decision = opts.onCardRule ? opts.onCardRule(tool.approvalState) : (opts.onCard ?? "deny");
      if (!responded.has(tool.toolCallId)) {
        responded.add(tool.toolCallId);
        const r = await api(`conversations/${conversationId}/tool-approval`, "POST", {
          toolCallId: tool.toolCallId,
          approved: decision === "approve",
          ...(decision === "deny" ? { reason: "e2e-suite" } : {}),
        });
        // 200=有在途等待者被唤醒;202=accepted(吞掉/续跑由引擎自己处理)——都是成功
        if (r.status !== 200 && r.status !== 202) throw new Error(`approval respond failed ${r.status}: ${r.text.slice(0, 200)}`);
      }
      continue;
    }
    const outputs = tool.output ?? [];
    const terminal = allTools.length >= steps.length && (tool.approvalState.type === "denied"
      || ((tool.approvalState.type === "approved" || tool.approvalState.type === "auto" || tool.approvalState.type === "answered") && outputs.length > 0));
    if (terminal) return { card: cardSeen, approval: cardApproval ?? tool.approvalState, tool, tools: allTools, texts };
  }
  return { card: cardSeen, approval: cardApproval, tool: finalTool, tools: allTools, texts: [], note: `timeout after ${timeoutMs}ms` };
}

// ── 设置/布景辅助 ──────────────────────────────────────────────────────────
export async function post(path: string, body: unknown) { return api(path, "POST", body); }
export async function get(path: string) { return api(path, "GET"); }
export async function patch(path: string, body: unknown) { return api(path, "PATCH", body); }

export async function createFolderWorkspace(name: string, root: string, preset: string) {
  const r = await post("workspaces", { type: "folder", name, root });
  if (!r.json) throw new Error(`create workspace failed: ${r.text.slice(0, 200)}`);
  const ws = (r.json as { workspace: { id: string } }).workspace;
  await post(`workspaces/${ws.id}/trust`, {});
  if (preset !== "balanced") await patch(`workspaces/${ws.id}`, { permissionPreset: preset });
  return ws.id;
}

export async function ensureMockProvider(mockPort: number, providerId = "audit-mock") {
  const provider = {
    id: providerId, type: "openai", enabled: true, name: "Audit Mock", builtIn: false,
    shortDescription: "", description: "", apiKey: "sk-mock",
    baseUrl: `http://127.0.0.1:${mockPort}/v1`,
    models: [{ id: "audit-model", modelId: "audit-model", displayName: "Audit", type: "CHAT", inputModalities: ["text"], outputModalities: ["text"], abilities: ["tools"], tools: [], manuallyAdded: true }],
  };
  const r = await post("settings/provider", provider);
  if (r.status !== 200) throw new Error(`provider add failed ${r.status}: ${r.text.slice(0, 200)}`);
  // 建审计助手并设为全局激活(detail 端点保存即置 assistantId)+ 绑模型
  const a = await post("settings/assistant/detail", { id: "", name: "audit-e2e", chatModelId: "audit-model", localTools: [], mcpServers: [], enabledSkills: [] });
  if (!a.json) throw new Error(`assistant create failed: ${a.text.slice(0, 200)}`);
  const assistantId = (a.json as { assistant: { id: string } }).assistant.id;
  return assistantId;
}

export function marker(tool: string, args: Record<string, unknown>): string {
  return `<AUDIT_TEST b64="${Buffer.from(JSON.stringify({ tool, args })).toString("base64")}"/>`;
}
