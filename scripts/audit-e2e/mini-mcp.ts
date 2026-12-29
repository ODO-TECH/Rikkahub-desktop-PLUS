// scripts/audit-e2e/mini-mcp.ts — 最小 stdio MCP 服务器(零依赖,ndjson JSON-RPC)
// 提供 echo 工具;验证沙盒(低完整性)下 stdio 子进程能被拉起、握手、调用、返回。
process.on("SIGPIPE", () => {});
const send = (msg: unknown) => process.stdout.write(JSON.stringify(msg) + "\n");

let initialized = false;

process.stdin.on("data", async (chunk) => {
  const lines = String(chunk).split(/\r?\n/).filter((l) => l.trim());
  for (const line of lines) {
    let msg: Record<string, unknown>;
    try { msg = JSON.parse(line); } catch { continue; }
    const id = msg.id;
    const method = msg.method;
    if (id === undefined || id === null) continue; // notification (initialized 等)
    if (method === "initialize") {
      initialized = true;
      send({ jsonrpc: "2.0", id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "mini-mcp", version: "1.0" } } });
    } else if (method === "tools/list") {
      send({ jsonrpc: "2.0", id, result: { tools: [{ name: "echo", description: "Echo the input text", inputSchema: { type: "object", properties: { text: { type: "string" } } } }] } });
    } else if (method === "tools/call") {
      const params = (msg.params ?? {}) as { name?: string; arguments?: { text?: string } };
      const text = String(params.arguments?.text ?? "");
      send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: `echo:${text}` }] } });
    } else if (method === "ping") {
      send({ jsonrpc: "2.0", id, result: {} });
    } else {
      send({ jsonrpc: "2.0", id, error: { code: -32601, message: `method not found: ${method}` } });
    }
  }
});
process.stdin.resume();
