// The unrestricted preparer retains the desktop environment and owns restarts.
// The native launcher watches its parent and owns cleanup of the confined tree.
import { readFileSync, rmSync, watch, writeFileSync, type FSWatcher } from "node:fs";
import { basename, dirname } from "node:path";
import { loopbackBrowserUrl, openPosixBrowser, startupBrowserOwner } from "../foundation/browser-launch";
import { launchLinuxSandbox, type LinuxSandboxLaunch } from "./linux-sandbox";

export const LINUX_SANDBOX_RESTART_EXIT = 75;

export function publishLinuxSandboxStartup(uiOrigin: string, uiEntry: string): void {
  const path = process.env.RIKKAHUB_LINUX_SANDBOX_STARTUP_FILE;
  if (process.platform !== "linux" || process.env.RIKKAHUB_LINUX_SANDBOX_SUPERVISED !== "1" || !path) return;
  writeFileSync(path, JSON.stringify({ pid: process.pid, uiOrigin, uiEntry }));
}

function readStartup(launch: LinuxSandboxLaunch): { pid: number; uiOrigin: string; uiEntry: string } | null {
  try {
    const record = JSON.parse(readFileSync(launch.startupFile, "utf8")) as { pid: number; uiOrigin: string; uiEntry: string };
    if (!Number.isSafeInteger(record.pid) || record.pid <= 0 || typeof record.uiOrigin !== "string" || typeof record.uiEntry !== "string") return null;
    // Validate both the untrusted record and actual kernel ancestry. The browser
    // handoff may come only from this native launcher's immediate backend child.
    const status = readFileSync(`/proc/${record.pid}/status`, "utf8");
    const parent = Number(status.match(/^PPid:\s+(\d+)$/m)?.[1]);
    if (parent !== launch.child.pid) return null;
    const origin = new URL(loopbackBrowserUrl(record.uiOrigin));
    loopbackBrowserUrl(record.uiEntry);
    if (origin.pathname !== "/" || origin.search || origin.hash) return null;
    return record;
  } catch { return null; }
}

/** Linux file notifications avoid an unconditional 50ms browser poll. Always
 * re-read and validate the record/ancestry; notifications confer no authority.
 * Check once after subscribing so an already-written startup cannot be missed. */
function observeStartup(launch: LinuxSandboxLaunch, ready: (record: NonNullable<ReturnType<typeof readStartup>>) => void): () => void {
  let watcher: FSWatcher | undefined;
  let fallback: ReturnType<typeof setInterval> | undefined;
  let closed = false;
  const close = () => {
    closed = true;
    watcher?.close();
    if (fallback) clearInterval(fallback);
  };
  const check = () => {
    if (closed) return;
    const record = readStartup(launch);
    if (!record) return;
    close();
    ready(record);
  };
  const poll = () => {
    watcher?.close();
    if (!closed && !fallback) fallback = setInterval(check, 50);
  };
  try {
    watcher = watch(dirname(launch.startupFile), { persistent: false }, (_event, name) => {
      if (!name || name === basename(launch.startupFile)) check();
    });
    watcher.on("error", poll);
  } catch { poll(); }
  check();
  return close;
}

export async function superviseLinuxSandbox(initial: LinuxSandboxLaunch): Promise<number> {
  let launch = initial;
  let stopping = false;
  let browserOpened = false;
  const ownsBrowser = startupBrowserOwner(Bun.argv.slice(1), "linux", true) === "linux_supervisor";
  const forward = (signal: "SIGTERM" | "SIGINT" | "SIGHUP") => {
    stopping = true;
    launch.child.kill(signal);
  };
  const terminate = () => forward("SIGTERM"), interrupt = () => forward("SIGINT"), hangup = () => forward("SIGHUP");
  process.on("SIGTERM", terminate);
  process.on("SIGINT", interrupt);
  process.on("SIGHUP", hangup);
  try {
    while (true) {
      const stopObserving = ownsBrowser && !browserOpened ? observeStartup(launch, startup => {
        browserOpened = true;
        void openPosixBrowser(startup.uiEntry).catch(error => {
          console.warn(`[startup] 自动打开浏览器失败，请手动访问 ${startup.uiOrigin}：${String(error)}`);
        });
      }) : () => {};
      let code: number;
      try { code = await launch.child.exited; }
      finally { stopObserving(); }
      rmSync(launch.startupFile, { force: true });
      if (code !== LINUX_SANDBOX_RESTART_EXIT || stopping) return code;
      // Re-enter through the trusted preparer. A new runtime gets a new sealed
      // report, inherited rules, and current approved workspace grants.
      launch = launchLinuxSandbox();
    }
  } finally {
    process.off("SIGTERM", terminate);
    process.off("SIGINT", interrupt);
    process.off("SIGHUP", hangup);
    rmSync(launch.startupFile, { force: true });
  }
}
