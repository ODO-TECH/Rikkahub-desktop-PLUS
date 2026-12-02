import { dlopen } from "bun:ffi";
import { closeSync, existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { dataDir, rootDir } from "../foundation/paths";
import { collectFolderWorkspaceRoots } from "./labeling";
import { peekSandboxExtraWritableDirs } from "../persistence/json-store";
import { sandboxResourcePolicy, type SandboxResourceStatus } from "./resource-policy";
import { rejectPosixWritableDirReason } from "./writable-dirs";
import { randomUUID } from "node:crypto";

export interface LinuxSandboxReport {
  version: 1;
  pid: number;
  landlockAbi: number;
  seccomp: true;
  noNewPrivileges: true;
  outsideCreateDenied: true;
  outsideTruncateDenied: true;
  insideWritable: true;
  resources: SandboxResourceStatus;
}

let reportCache: LinuxSandboxReport | null | undefined;

/** Consume the launcher's sealed report once, then close it before spawning tools.
 * Also check the kernel's current seccomp/NNP state. An environment flag alone is
 * never sufficient to skip the restricted launch. */
export function linuxSandboxReport(): LinuxSandboxReport | null {
  if (reportCache !== undefined) return reportCache;
  const rawFd = process.env.RIKKAHUB_SANDBOX_REPORT_FD;
  delete process.env.RIKKAHUB_SANDBOX_REPORT_FD;
  reportCache = null;
  if (process.platform !== "linux" || !rawFd) return null;
  if (!/^\d+$/.test(rawFd) || Number(rawFd) < 3) throw new Error("Invalid Linux sandbox report descriptor");
  const fd = Number(rawFd);
  try {
    const ffi = dlopen("libc.so.6", { fcntl: { args: ["i32", "i32"], returns: "i32" } });
    try {
      const seals = ffi.symbols.fcntl(fd, 1034);
      if (seals < 0 || (seals & 0xf) !== 0xf) throw new Error("Linux sandbox report is not sealed");
    } finally { ffi.close(); }
    const raw = JSON.parse(readFileSync(fd, "utf8")) as Record<string, unknown>;
    const status = readFileSync("/proc/self/status", "utf8");
    if (raw.version !== 1 || raw.pid !== process.pid || typeof raw.landlockAbi !== "number" || raw.landlockAbi < 3 ||
        raw.seccomp !== true || raw.noNewPrivileges !== true || raw.outsideCreateDenied !== true ||
        raw.outsideTruncateDenied !== true || raw.insideWritable !== true ||
        !/^NoNewPrivs:\s+1$/m.test(status) || !/^Seccomp:\s+2$/m.test(status)) {
      throw new Error("Linux sandbox report or kernel enforcement check failed");
    }
    const resources = raw.resources as Record<string, unknown> | undefined;
    if (!resources || !["enforced", "unlimited", "unavailable"].includes(String(resources.state)) ||
        ![resources.memoryBytes, resources.processLimit, resources.cpus].every(value => typeof value === "number" && Number.isFinite(value) && value >= 0) ||
        typeof resources.detail !== "string") throw new Error("Invalid Linux resource report");
    reportCache = {
      ...(raw as unknown as LinuxSandboxReport),
      resources: {
        mechanism: "cgroup_v2", state: resources.state as SandboxResourceStatus["state"],
        memoryBytes: Number(resources.memoryBytes) || null, processLimit: Number(resources.processLimit) || null,
        cpus: Number(resources.cpus) || null, countsThreads: true, detail: resources.detail,
      },
    };
    return reportCache;
  } finally { closeSync(fd); }
}

function launcherPath(): string {
  const configured = process.env.RIKKAHUB_SANDBOX_LAUNCHER?.trim();
  if (configured) return realpathSync(configured);
  const candidates = [join(dirname(process.execPath), "rikkahub-sandbox"), join(rootDir, "dist", "rikkahub-sandbox")];
  const path = candidates.find(candidate => existsSync(candidate));
  if (!path) throw new Error("Linux sandbox launcher is missing; run scripts/build-sandbox-linux.sh or use the complete Linux package");
  return path;
}

export interface LinuxSandboxLaunch {
  child: ReturnType<typeof Bun.spawn>;
  startupFile: string;
}

export function launchLinuxSandbox(): LinuxSandboxLaunch {
  const policy = sandboxResourcePolicy();
  const paths = [...new Set([dataDir, ...collectFolderWorkspaceRoots(), ...peekSandboxExtraWritableDirs()])];
  const writable: string[] = [];
  for (const path of paths) {
    if (path === dataDir) mkdirSync(path, { recursive: true });
    const real = realpathSync(path);
    const reason = rejectPosixWritableDirReason(real);
    if (reason) throw new Error(`Cannot grant writable directory ${path}: ${reason}`);
    writable.push(real);
  }
  const home = join(dataDir, "home");
  const tmp = join(dataDir, "tmp");
  for (const path of [home, tmp, join(home, ".cache")]) mkdirSync(path, { recursive: true });
  mkdirSync(join(dataDir, "logs"), { recursive: true });
  const startupFile = join(dataDir, "logs", `linux-sandbox-startup-${process.pid}-${randomUUID()}.json`);
  const args = [launcherPath(), ...writable.flatMap(path => ["--writable", path]),
    "--pids", String(policy.pids), "--memory-bytes", String(policy.memoryBytes), "--cpus", String(policy.cpus)];
  if (policy.requireLinuxResources) args.push("--require-resources");
  if (process.env.RIKKAHUB_CGROUP_PARENT?.trim()) args.push("--cgroup-parent", process.env.RIKKAHUB_CGROUP_PARENT.trim());
  args.push("--", process.execPath, ...Bun.argv.slice(1));
  const child = Bun.spawn({ cmd: args, cwd: process.cwd(), stdin: "inherit", stdout: "inherit", stderr: "inherit", env: {
    ...process.env, RIKKAHUB_SANDBOX: "restricted", RIKKAHUB_PC_DATA_DIR: dataDir,
    RIKKAHUB_LINUX_SANDBOX_SUPERVISED: "1", RIKKAHUB_LINUX_SANDBOX_STARTUP_FILE: startupFile,
    RIKKAHUB_LINUX_SANDBOX_DEPLOYMENT: process.env.RIKKAHUB_SANDBOX?.trim().toLowerCase() === "restricted" ? "1" : "0",
    HOME: home, TMPDIR: tmp, TMP: tmp, TEMP: tmp,
    XDG_CACHE_HOME: join(home, ".cache"), XDG_CONFIG_HOME: join(home, ".config"), XDG_DATA_HOME: join(home, ".local", "share"),
    npm_config_cache: join(home, ".npm"), UV_CACHE_DIR: join(home, ".cache", "uv"),
    UV_TOOL_DIR: join(home, ".local", "uv-tools"), PIP_CACHE_DIR: join(home, ".cache", "pip"),
  } });
  return { child, startupFile };
}
