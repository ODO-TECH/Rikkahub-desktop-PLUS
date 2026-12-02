// The Medium process manages lifecycle and opens the validated loopback UI in
// the normal desktop browser. It never executes tools or lifts confinement.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { dataDir } from "../foundation/paths";
import { loopbackBrowserUrl, openWindowsBrowser, startupBrowserOwner } from "../foundation/browser-launch";
import { spawnProcessAtLowIntegrity, type LowIntegritySpawnOptions, type WindowsSandboxChild } from "./low-integrity";

export const WINDOWS_SANDBOX_RESTART_EXIT = 75;

interface SandboxStartupRecord { pid: number; uiOrigin: string; uiEntry: string }

export function sandboxSupervisorEnvironment(): Record<string, string> {
  const dir = join(dataDir, "logs");
  mkdirSync(dir, { recursive: true });
  return {
    RIKKAHUB_SANDBOX_SUPERVISED: "1",
    RIKKAHUB_SANDBOX_STARTUP_FILE: join(dir, `sandbox-startup-${process.pid}-${randomUUID()}.json`),
  };
}

/** Only a child process publishes its own startup, no inherited native handles. */
export function publishWindowsSandboxStartup(uiOrigin: string, uiEntry: string): void {
  const path = process.env.RIKKAHUB_SANDBOX_STARTUP_FILE;
  if (process.platform !== "win32" || process.env.RIKKAHUB_SANDBOX_SUPERVISED !== "1" || !path) return;
  writeFileSync(path, JSON.stringify({ pid: process.pid, uiOrigin, uiEntry } satisfies SandboxStartupRecord));
}

function readStartup(path: string, childPid: number): SandboxStartupRecord | null {
  try {
    const record = JSON.parse(readFileSync(path, "utf8")) as SandboxStartupRecord;
    if (record.pid !== childPid || typeof record.uiOrigin !== "string" || typeof record.uiEntry !== "string") return null;
    const origin = new URL(loopbackBrowserUrl(record.uiOrigin));
    loopbackBrowserUrl(record.uiEntry);
    // The record is writable by Low. Never let it direct the Medium launcher to
    // non-loopback endpoints, supply credentials, or execute a shell command.
    if (origin.pathname !== "/" || origin.search || origin.hash) return null;
    return record;
  } catch { return null; }
}

function childFailure(childPid: number, code: number): string {
  try {
    const log = readFileSync(join(dataDir, "logs", `server.boot.pending.${childPid}.log`), "utf8");
    const fatal = log.split("\n").reverse().find(line => line.includes("startupFatal:"));
    if (fatal) return fatal.slice(fatal.indexOf("startupFatal:") + "startupFatal:".length).trim();
  } catch { /* Native-runtime failure before boot tracing: show exit code. */ }
  return `受限后端退出(code ${code})；启动日志见 ${join(dataDir, "logs")}`;
}

/** Remain visible until the Low backend exits, relay real startup markers and
 * gracefully stop it on console signals. Forced launcher exit closes its private
 * Job and kills the complete restricted process tree. */
export async function superviseWindowsSandbox(
  initial: WindowsSandboxChild,
  options: LowIntegritySpawnOptions,
  openBrowser: (target: string) => void = openWindowsBrowser,
): Promise<number> {
  let child = initial;
  let stopping = false;
  let stopAt = 0;
  let startup: SandboxStartupRecord | null = null;
  const ownsBrowser = startupBrowserOwner(options.args, "win32", true) === "windows_supervisor";
  let browserOpened = false;
  const path = options.env.RIKKAHUB_SANDBOX_STARTUP_FILE;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    stopAt = Date.now();
    if (startup) {
      void fetch(new URL("/api/app/shutdown", startup.uiOrigin), { method: "POST", signal: AbortSignal.timeout(5000) })
        .catch(() => { /* Closing the lifetime Job is the bounded fallback. */ });
    }
  };
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  for (const signal of signals) process.on(signal, stop);
  const cleanup = () => child.dispose();
  process.once("exit", cleanup);
  try {
    console.log(`[startup] 受限沙盒启动中(pid ${child.pid})；此窗口将持续管理后端。`);
    while (true) {
      if (!startup) {
        startup = readStartup(path, child.pid);
        if (startup) {
          console.log(`RIKKAHUB_UI_ORIGIN:${startup.uiOrigin}`);
          console.log(`RIKKAHUB_UI_ENTRY:${startup.uiEntry}`);
          console.log(`RIKKAHUB_PORT:${new URL(startup.uiOrigin).port}`);
          console.log(`RikkaHub 受限后端已启动：${startup.uiOrigin}；按 Ctrl+C 停止。`);
          if (ownsBrowser && !browserOpened) {
            try {
              openBrowser(startup.uiEntry);
              browserOpened = true;
              console.log(`[startup] 浏览器已由普通权限启动进程打开(pid ${process.pid})。`);
            } catch (error) {
              console.warn(`[startup] 自动打开浏览器失败，请手动访问 ${startup.uiOrigin}：${String(error)}`);
            }
          }
        }
      }
      const code = child.exitCode();
      if (code !== null) {
        child.dispose();
        if (code === WINDOWS_SANDBOX_RESTART_EXIT && !stopping) {
          // The replacement uses the same Low token path and fixed grant set.
          // Do not relabel directories or run an unrestricted replacement.
          rmSync(path, { force: true });
          const next = spawnProcessAtLowIntegrity(options);
          if (!next.ok || !next.child) throw new Error(next.error || "Restricted replacement process missing");
          child = next.child;
          startup = null;
          continue;
        }
        if (code !== 0 && !stopping) {
          const message = childFailure(child.pid, code);
          console.error(`[startup] ${message}`);
          console.log(`RIKKAHUB_FATAL:${code}:${message.replace(/[\r\n]+/g, " ")}`);
        }
        return code;
      }
      if (stopping && Date.now() - stopAt > 5000) return 0;
      await Bun.sleep(50);
    }
  } finally {
    for (const signal of signals) process.off(signal, stop);
    process.off("exit", cleanup);
    child.dispose();
    rmSync(path, { force: true });
  }
}
