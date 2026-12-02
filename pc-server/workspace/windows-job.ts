// A separate resource Job also covers direct/headless Low launches. Tauri keeps
// ownership of its existing kill-on-close lifecycle Job. This Job deliberately
// survives the short-lived Medium preparer: closing its handle must not kill Low.
import { dlopen } from "bun:ffi";
import { availableParallelism } from "node:os";
import { randomUUID } from "node:crypto";
import type { SandboxResourcePolicy, SandboxResourceStatus } from "./resource-policy";

const ACTIVE_PROCESS = 0x8;
const JOB_MEMORY = 0x200;
const EXTENDED_INFO = 9;
const CPU_INFO = 15;
const EXTENDED_SIZE = 144; // Windows x64 JOBOBJECT_EXTENDED_LIMIT_INFORMATION.

function jobFfi() {
  return dlopen("kernel32.dll", {
    CreateJobObjectW: { args: ["ptr", "ptr"], returns: "ptr" },
    OpenJobObjectW: { args: ["u32", "bool", "ptr"], returns: "ptr" },
    IsProcessInJob: { args: ["ptr", "ptr", "ptr"], returns: "bool" },
    GetCurrentProcess: { args: [], returns: "ptr" },
    DuplicateHandle: { args: ["ptr", "ptr", "ptr", "ptr", "u32", "bool", "u32"], returns: "bool" },
    SetInformationJobObject: { args: ["ptr", "i32", "ptr", "u32"], returns: "bool" },
    QueryInformationJobObject: { args: ["ptr", "i32", "ptr", "u32", "ptr"], returns: "bool" },
    AssignProcessToJobObject: { args: ["ptr", "ptr"], returns: "bool" },
    CloseHandle: { args: ["ptr"], returns: "bool" },
    GetLastError: { args: [], returns: "u32" },
  });
}

/** Target must still be suspended. Failure never resumes an unrestricted child. */
export function newSandboxJobName(): string { return `Local\\RikkaHub-${randomUUID()}`; }

/** Tauri installs its lifecycle Job after spawning the transport. Do not spawn
 * the Low backend until membership is confirmed, including under nested Jobs. */
export async function waitForShellLifecycleJob(): Promise<void> {
  const name = process.env.RIKKAHUB_SHELL_JOB_NAME;
  if (process.platform !== "win32" || !name) return;
  const ffi = jobFfi();
  try {
    const job = ffi.symbols.OpenJobObjectW(0x4, false, Buffer.from(name + "\0", "utf16le"));
    if (!job) throw new Error(`Shell lifecycle Job is unavailable (${ffi.symbols.GetLastError()})`);
    try {
      const deadline = Date.now() + 10000;
      const membership = new Uint32Array(1);
      do {
        if (!ffi.symbols.IsProcessInJob(ffi.symbols.GetCurrentProcess(), job, membership)) {
          throw new Error(`Shell lifecycle Job membership query failed (${ffi.symbols.GetLastError()})`);
        }
        if (membership[0]) return;
        await Bun.sleep(20);
      } while (Date.now() < deadline);
      throw new Error("Shell did not assign the backend to its lifecycle Job");
    } finally { ffi.symbols.CloseHandle(job); }
  } finally { ffi.close(); }
}

export function assignSandboxResourceJob(processHandle: bigint, policy: SandboxResourcePolicy, name = newSandboxJobName()): string {
  const ffi = jobFfi();
  const encoded = Buffer.from(name + "\0", "utf16le");
  const job = ffi.symbols.CreateJobObjectW(null, encoded);
  if (!job) {
    const error = ffi.symbols.GetLastError();
    ffi.close();
    throw new Error(`CreateJobObject failed (${error})`);
  }
  try {
    if (ffi.symbols.GetLastError() === 183) throw new Error("Resource Job name already exists");
    const info = new Uint8Array(EXTENDED_SIZE);
    const view = new DataView(info.buffer);
    view.setUint32(16, (policy.processes ? ACTIVE_PROCESS : 0) | (policy.memoryBytes ? JOB_MEMORY : 0), true);
    view.setUint32(40, policy.processes, true);
    view.setBigUint64(120, BigInt(policy.memoryBytes), true);
    if (!ffi.symbols.SetInformationJobObject(job, EXTENDED_INFO, info, info.length)) {
      throw new Error(`SetInformationJobObject failed (${ffi.symbols.GetLastError()})`);
    }
    if (policy.cpus > 0) {
      const cpu = new Uint32Array([0x1 | 0x4, Math.max(1, Math.min(10000, Math.round(policy.cpus / availableParallelism() * 10000)))]);
      if (!ffi.symbols.SetInformationJobObject(job, CPU_INFO, cpu, cpu.byteLength)) {
        throw new Error(`SetInformationJobObject(CPU) failed (${ffi.symbols.GetLastError()})`);
      }
    }
    if (!ffi.symbols.AssignProcessToJobObject(job, processHandle)) {
      throw new Error(`AssignProcessToJobObject failed (${ffi.symbols.GetLastError()})`);
    }
    // Keep a non-inheritable QUERY-only handle alive in the target. The Medium
    // preparer exits immediately, and the Job name otherwise disappears after
    // its last handle closes. The backend cannot use this handle to widen limits.
    const targetHandle = new BigUint64Array(1);
    if (!ffi.symbols.DuplicateHandle(ffi.symbols.GetCurrentProcess(), job, processHandle, targetHandle, 0x4, false, 0)) {
      throw new Error(`DuplicateHandle(Job query) failed (${ffi.symbols.GetLastError()})`);
    }
    return name;
  } finally {
    ffi.symbols.CloseHandle(job);
    ffi.close();
  }
}

/** The visible launcher owns this handle. Windows closes it even when the
 * launcher console is forcibly closed, so the hidden backend cannot linger. */
export function createSandboxLifetimeJob(processHandle: bigint): () => void {
  const ffi = jobFfi();
  const job = ffi.symbols.CreateJobObjectW(null, null);
  if (!job) {
    const error = ffi.symbols.GetLastError();
    ffi.close();
    throw new Error(`Create sandbox lifetime Job failed (${error})`);
  }
  try {
    const info = new Uint8Array(EXTENDED_SIZE);
    new DataView(info.buffer).setUint32(16, 0x2000, true); // KILL_ON_JOB_CLOSE
    if (!ffi.symbols.SetInformationJobObject(job, EXTENDED_INFO, info, info.length) ||
        !ffi.symbols.AssignProcessToJobObject(job, processHandle)) {
      throw new Error(`Assign sandbox lifetime Job failed (${ffi.symbols.GetLastError()})`);
    }
  } catch (error) {
    ffi.symbols.CloseHandle(job);
    ffi.close();
    throw error;
  }
  let closed = false;
  return () => {
    if (closed) return;
    closed = true;
    ffi.symbols.CloseHandle(job);
    ffi.close();
  };
}

export function windowsJobResourceStatus(name = process.env.RIKKAHUB_SANDBOX_JOB_NAME): SandboxResourceStatus {
  const status: SandboxResourceStatus = {
    mechanism: "job_object", state: "unknown", memoryBytes: null,
    processLimit: null, countsThreads: false, cpus: null, detail: "",
  };
  let ffi: ReturnType<typeof jobFfi> | undefined;
  let queryJob: ReturnType<ReturnType<typeof jobFfi>["symbols"]["OpenJobObjectW"]> | null = null;
  try {
    ffi = jobFfi();
    if (!name) return { ...status, state: "unavailable", detail: "No RikkaHub resource Job was installed for this backend" };
    queryJob = ffi.symbols.OpenJobObjectW(0x4, false, Buffer.from(name + "\0", "utf16le"));
    if (!queryJob) return { ...status, state: "unknown", detail: `Resource Job open failed (${ffi.symbols.GetLastError()})` };
    const membership = new Uint32Array(1);
    if (!ffi.symbols.IsProcessInJob(ffi.symbols.GetCurrentProcess(), queryJob, membership) || !membership[0]) {
      return { ...status, state: "unavailable", detail: "Backend is not assigned to the reported resource Job" };
    }
    const info = new Uint8Array(EXTENDED_SIZE);
    if (!ffi.symbols.QueryInformationJobObject(queryJob, EXTENDED_INFO, info, info.length, null)) {
      return { ...status, state: "unavailable", detail: `Job query failed (${ffi.symbols.GetLastError()})` };
    }
    const view = new DataView(info.buffer);
    const flags = view.getUint32(16, true);
    status.processLimit = flags & ACTIVE_PROCESS ? view.getUint32(40, true) : null;
    status.memoryBytes = flags & JOB_MEMORY ? Number(view.getBigUint64(120, true)) : null;
    const cpu = new Uint32Array(2);
    if (ffi.symbols.QueryInformationJobObject(queryJob, CPU_INFO, cpu, cpu.byteLength, null) && (cpu[0] & 0x5) === 0x5) {
      status.cpus = cpu[1] / 10000 * availableParallelism();
    }
    status.state = status.processLimit || status.memoryBytes || status.cpus ? "enforced" : "unlimited";
    status.detail = "Job memory counts committed bytes; CPU and memory are unlimited by default.";
    return status;
  } catch (error) {
    return { ...status, state: "unavailable", detail: String(error) };
  } finally {
    if (queryJob) ffi?.symbols.CloseHandle(queryJob);
    ffi?.close();
  }
}
