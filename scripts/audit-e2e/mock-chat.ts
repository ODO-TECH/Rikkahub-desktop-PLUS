// scripts/audit-e2e/mock-chat.ts — 无状态假聊天供应商(OpenAI chat/completions SSE)
// 剧本协议:用户消息里嵌 `<AUDIT_TEST b64="<base64 JSON {tool,args}>"/>` 标记(按出现顺序=步骤);
// 请求历史中"最后一条 user 消息之后的 role:tool 消息数"= 已执行步骤数 → 回下一个 tool_call;
// 步骤耗尽或找不到标记 → 回纯文本收尾。无标记(如标题生成)→ 回短文本,永不 500。
import { once } from "node:events";

const port = Number(process.env.MOCK_PORT ?? "18131");

interface Marker { tool: string; args: Record<string, unknown> }

function decodeMarker(b64: string): Marker | null {
  try {
    const m = JSON.parse(Buffer.from(b64, "base64").toString("utf8"));
    if (typeof m?.tool === "string") return { tool: m.tool, args: typeof m.args === "object" && m.args ? m.args : {} };
  } catch { /* 非标记消息 */ }
  return null;
}

function parseSteps(messages: Array<Record<string, unknown>>): { steps: Marker[]; done: number } {
  let lastUserIdx = -1;
  for (let i = messages.length - 1; i >= 0; i--) if (messages[i]?.role === "user") { lastUserIdx = i; break; }
  if (lastUserIdx < 0) return { steps: [], done: 0 };
  const userContent = (() => {
    const c = messages[lastUserIdx]?.content;
    if (typeof c === "string") return c;
    if (Array.isArray(c)) return c.map((p: Record<string, unknown>) => String(p?.text ?? "")).join("");
    return "";
  })();
  const steps = [...userContent.matchAll(/<AUDIT_TEST b64="([^"]+)"\s*\/>/g)].map((m) => decodeMarker(m[1]!)).filter((x): x is Marker => !!x);
  let done = 0;
  for (let i = lastUserIdx + 1; i < messages.length; i++) if (messages[i]?.role === "tool") done++;
  return { steps, done };
}

const server = Bun.serve({
  hostname: "127.0.0.1",
  port,
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/health") return Response.json({ ok: true });
    if (req.method !== "POST" || !url.pathname.endsWith("/chat/completions")) return new Response("not found", { status: 404 });
    const body = await req.json() as { messages?: Array<Record<string, unknown>>; stream?: boolean };
    const { steps, done } = parseSteps(Array.isArray(body.messages) ? body.messages : []);
    const next = steps[done];
    if (!next) {
      const text = "OK";
      if (body.stream === false) return Response.json({ id: "mock", object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } });
      return new Response(`data: ${JSON.stringify({ id: "mock", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ id: "mock", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
    }
    const call = { index: 0, id: `mockcall-${Date.now()}-${done}`, type: "function", function: { name: next.tool, arguments: JSON.stringify(next.args) } };
    const frames = [
      { id: "mock", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", tool_calls: [call] }, finish_reason: null }] },
      { id: "mock", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }], usage: { prompt_tokens: 1, completion_tokens: 1 } },
    ];
    return new Response(frames.map((f) => `data: ${JSON.stringify(f)}\n\n`).join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
  },
});

console.log(`[mock-chat] listening on http://127.0.0.1:${port}`);
process.on("SIGTERM", () => { server.stop(); process.exit(0); });
void once;
