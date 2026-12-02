// Browser UI belongs to the normal desktop session. A restricted backend must
// not start the desktop browser with its token, filesystem rules or filters.
import { dlopen } from "bun:ffi";

export type StartupBrowserOwner = "none" | "backend" | "windows_supervisor" | "linux_supervisor";

export function startupBrowserOwner(
  args: Iterable<string>,
  platform: string,
  supervised: boolean,
  inContainer = false,
): StartupBrowserOwner {
  const flags = new Set(args);
  if (inContainer || flags.has("--dev") || flags.has("--no-open") || flags.has("--ui-shell")) return "none";
  if (supervised && platform === "win32") return "windows_supervisor";
  if (supervised && platform === "linux") return "linux_supervisor";
  return "backend";
}

/** Startup records come from a Low-writable file. Only HTTP loopback targets are
 * eligible for a desktop launch; never accept file URLs, credentials or commands. */
export function loopbackBrowserUrl(raw: string): string {
  if (/[\u0000-\u0020\u007f]/.test(raw)) throw new Error("Invalid control character in browser URL");
  const url = new URL(raw);
  if (url.protocol !== "http:" || !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) ||
      url.username || url.password || !url.port) {
    throw new Error("Startup browser URL must use an explicit HTTP loopback port");
  }
  return url.href;
}

/** Use the Windows URL association directly. No cmd/start interpolation, no
 * Low-token environment, and no handle to the backend's private resource Job. */
export function openWindowsBrowser(target: string): void {
  if (process.platform !== "win32") throw new Error("Windows browser launch is Windows-only");
  const url = Buffer.from(loopbackBrowserUrl(target) + "\0", "utf16le");
  const ffi = dlopen("shell32.dll", {
    ShellExecuteW: { args: ["ptr", "ptr", "ptr", "ptr", "ptr", "i32"], returns: "ptr" },
  });
  try {
    const result = ffi.symbols.ShellExecuteW(null, Buffer.from("open\0", "utf16le"), url, null, null, 1);
    if (!result || Number(result) <= 32) throw new Error(`Windows browser launch failed (${Number(result)})`);
  } finally { ffi.close(); }
}

export function hasLinuxDesktop(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.DISPLAY?.trim() || env.WAYLAND_DISPLAY?.trim());
}

/** Keep the original desktop HOME/DBus environment and pass the URL as argv.
 * A long-lived opener must not block backend lifecycle management. */
export async function openPosixBrowser(target: string): Promise<void> {
  if (process.platform === "linux" && !hasLinuxDesktop()) {
    console.log(`[startup] 无桌面会话，请在浏览器访问 ${loopbackBrowserUrl(target)}`);
    return;
  }
  const command = process.platform === "darwin" ? "open" : "xdg-open";
  const executable = Bun.which(command);
  if (!executable) throw new Error(`${command} is not installed`);
  const child = Bun.spawn([executable, loopbackBrowserUrl(target)], { stdin: "ignore", stdout: "ignore", stderr: "ignore", detached: true });
  const code = await child.exited;
  if (code !== 0) throw new Error(`${command} exited with code ${code}`);
}
