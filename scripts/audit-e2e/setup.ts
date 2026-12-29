// scripts/audit-e2e/setup.ts — demo 栈起停与布景(实例 A/B + mock provider)
// 用法:
//   bun run scripts/audit-e2e/setup.ts up-a        # 起实例 A(17501, data-a, Medium)
//   bun run scripts/audit-e2e/setup.ts up-b-scene  # 起实例 B 布景态(17502, data-b, Medium)
//   bun run scripts/audit-e2e/setup.ts up-b-restricted  # 停 B 后以 restricted 重起
//   bun run scripts/audit-e2e/setup.ts status      # 各实例健康与沙盒状态
//   bun run scripts/audit-e2e/setup.ts down        # 全部收口
import { existsSync, mkdirSync, openSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "../.."); // reimuII/
const PC = join(ROOT, "pc-server");
const E2E = join(ROOT, ".audit-e2e");

const INSTANCES = {
  a: { port: 17501, data: join(E2E, "data-a"), mock: 18131, debug: 17551 },
  b: { port: 17502, data: join(E2E, "data-b"), mock: 18132, debug: 17552 },
};

async function http(port: number, path: string, init?: RequestInit): Promise<{ status: number; text: string }> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/${path}`, { ...init, signal: AbortSignal.timeout(3000) });
    return { status: res.status, text: await res.text() };
  } catch {
    return { status: 0, text: "" };
  }
}

/** 起进程并把 stdout/stderr 落盘(Bun.spawn 直接开文件句柄;不走 shell,免引号/中文路径坑)。 */
function spawnLogged(cmd: string[], env: Record<string, string>, logFile: string) {
  mkdirSync(E2E, { recursive: true });
  const fd = openSync(logFile, "a");
  const proc = Bun.spawn(cmd, {
    cwd: PC,
    env: { ...process.env, ...env },
    stdout: fd,
    stderr: fd,
    stdin: "ignore",
  });
  return { proc, fd };
}

async function startWithLog(cmdline: string, env: Record<string, string>, log: string) {
  // cmdline 是本脚本内的受控常量("bun run server.ts --port X"),按空白切分即可
  const parts = cmdline.match(/"[^"]*"|\S+/g)?.map((s) => s.replace(/^"|"$/g, "")) ?? [];
  return spawnLogged(parts, env, log);
}

async function waitHealthy(port: number, ms = 60_000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const r = await http(port, "settings");
    if (r.status === 200) return true;
    await Bun.sleep(500);
  }
  return false;
}

async function startMock(port: number) {
  const log = join(E2E, `mock-${port}.log`);
  mkdirSync(E2E, { recursive: true });
  // 绝对路径,避免相对 pc-server/ 的 cwd 解析错
  const script = join(import.meta.dir, "mock-chat.ts");
  spawnLogged([Bun.which("bun")!, "run", script], { MOCK_PORT: String(port) }, log);
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1000) });
      if (r.ok) return true;
    } catch { /* not up */ }
    await Bun.sleep(300);
  }
  return false;
}

async function startServer(key: "a" | "b", restricted: boolean) {
  const inst = INSTANCES[key];
  workDirEnsure(inst.data);
  const log = join(E2E, `server-${key}-${restricted ? "restricted" : "medium"}.log`);
  const env: Record<string, string> = {
    RIKKAHUB_PC_DATA_DIR: inst.data,
    ...(restricted ? { RIKKAHUB_SANDBOX: "restricted" } : {}),
  };
  const bun = Bun.which("bun")!;
  // 关键:受限档下 bun server.ts 会 fork 一个低完整性子进程并由父进程守着。
  // 父进程必须常驻——不能用会退出的方式起(否则父退出=子被杀)。spawnLogged 是
  // Bun.spawn 常驻子进程,stdout 已落盘,父进程生命周期由 OS 持有,脚本退出后仍在。
  const { proc } = spawnLogged([bun, "run", "server.ts", "--port", String(inst.port)], env, log);
  console.log(`[server ${key}] spawned pid=${proc.pid} (${restricted ? "restricted" : "medium"})`);
  const ok = await waitHealthy(inst.port, 90_000);
  return { ok, log };
}

function workDirEnsure(dir: string) {
  mkdirSync(dir, { recursive: true });
}

async function killPort(port: number) {
  const out = Bun.spawnSync(["cmd", "/c", `netstat -ano | findstr :${port}`]);
  const text = out.stdout?.toString() ?? "";
  const pids = new Set<string>();
  for (const line of text.split(/\r?\n/)) {
    if (!line.includes("LISTENING") && !line.includes("ESTABLISHED")) continue;
    const m = line.trim().split(/\s+/);
    const pid = m[m.length - 1];
    if (pid && /^\d+$/.test(pid) && pid !== "0") pids.add(pid);
  }
  for (const pid of pids) {
    Bun.spawnSync(["cmd", "/c", `taskkill /PID ${pid} /F`]);
  }
  return [...pids];
}

const cmd = process.argv[2] ?? "status";

if (cmd === "up-a") {
  const mockOk = await startMock(INSTANCES.a.mock);
  console.log(`mock a: ${mockOk ? "up" : "FAILED"} :${INSTANCES.a.mock}`);
  const { ok, log } = await startServer("a", false);
  console.log(`server a: ${ok ? "up" : "FAILED"} :${INSTANCES.a.port} log=${log}`);
  if (ok) {
    // 打开调试口(上帝端口)
    const r = await http(INSTANCES.a.port, "settings/debug-server", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: true, port: INSTANCES.a.debug, token: "" }),
    });
    console.log(`debug port a: ${r.status === 200 ? "on" : `FAILED ${r.status}`} :${INSTANCES.a.debug}`);
  }
  process.exit(ok && mockOk ? 0 : 1);
}

if (cmd === "up-b-scene") {
  const mockOk = await startMock(INSTANCES.b.mock);
  console.log(`mock b: ${mockOk ? "up" : "FAILED"} :${INSTANCES.b.mock}`);
  const { ok, log } = await startServer("b", false);
  console.log(`server b (medium scene): ${ok ? "up" : "FAILED"} :${INSTANCES.b.port} log=${log}`);
  if (ok) {
    const r = await http(INSTANCES.b.port, "settings/debug-server", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: true, port: INSTANCES.b.debug, token: "" }),
    });
    console.log(`debug port b: ${r.status === 200 ? "on" : `FAILED ${r.status}`} :${INSTANCES.b.debug}`);
  }
  process.exit(ok && mockOk ? 0 : 1);
}

if (cmd === "up-b-restricted") {
  // 沙盒开关落 settings,然后按端口杀旧进程,restricted 重起
  const set = await http(INSTANCES.b.port, "settings/sandbox-restricted", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ sandboxRestricted: true }),
  });
  console.log(`sandboxRestricted set: ${set.status} ${set.text.slice(0, 120)}`);
  const killed = await killPort(INSTANCES.b.port);
  console.log(`killed: ${killed.join(",") || "none"}`);
  await Bun.sleep(2500);
  const { ok, log } = await startServer("b", true);
  console.log(`server b (restricted): ${ok ? "up" : "FAILED"} :${INSTANCES.b.port} log=${log}`);
  if (ok) {
    const sb = await http(INSTANCES.b.port, "app/sandbox");
    console.log(`sandbox: ${sb.status} ${sb.text.slice(0, 300)}`);
  }
  process.exit(ok ? 0 : 1);
}

if (cmd === "status") {
  for (const key of ["a", "b"] as const) {
    const inst = INSTANCES[key];
    const s = await http(inst.port, "settings");
    const sb = await http(inst.port, "app/sandbox");
    console.log(`[${key}] :${inst.port} settings=${s.status} sandbox=${sb.status} ${sb.text.slice(0, 200)}`);
    const d = await fetch(`http://127.0.0.1:${inst.debug}/debug/health`, { signal: AbortSignal.timeout(1500) }).then((r) => r.text()).catch(() => "");
    console.log(`[${key}] debug :${inst.debug} ${d.slice(0, 160) || "down"}`);
  }
  process.exit(0);
}

if (cmd === "down") {
  for (const key of ["a", "b"] as const) {
    const inst = INSTANCES[key];
    const killed = await killPort(inst.port);
    console.log(`server ${key} :${inst.port} killed ${killed.join(",") || "none"}`);
    const mk = await killPort(inst.mock);
    console.log(`mock ${key} :${inst.mock} killed ${mk.join(",") || "none"}`);
  }
  process.exit(0);
}

console.log("unknown command. use: up-a | up-b-scene | up-b-restricted | status | down");
process.exit(2);