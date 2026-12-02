// Real Windows Low token + Job integration; uses only a temporary test directory.
import { dlopen } from "bun:ffi";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assignSandboxResourceJob, waitForShellLifecycleJob, windowsJobResourceStatus } from "../workspace/windows-job";
import { buildLowSandboxEnvironment, spawnProcessAtLowIntegrity } from "../workspace/low-integrity";
import { sandboxResourcePolicy } from "../workspace/resource-policy";
import { setIntegrityLabels } from "../workspace/labeling";

if (process.platform !== "win32") throw new Error("Windows-only smoke test");
const mode = process.argv[2];
if (mode === "job-child") {
  // Constrain this already-created smoke process, never the parent developer shell.
  const ffi = dlopen("kernel32.dll", { GetCurrentProcess: { args: [], returns: "ptr" } });
  const jobName = assignSandboxResourceJob(BigInt(ffi.symbols.GetCurrentProcess()!), sandboxResourcePolicy({
    RIKKAHUB_SANDBOX_PROCESSES: "2", RIKKAHUB_SANDBOX_MEMORY_MB: "512",
  }));
  const first = Bun.spawn([process.execPath, "-e", "setTimeout(()=>{},10000)"], { stdout: "ignore", stderr: "ignore" });
  let denied = false;
  try {
    const second = Bun.spawn([process.execPath, "-e", "setTimeout(()=>{},10000)"], { stdout: "ignore", stderr: "ignore" });
    const code = await Promise.race([second.exited, new Promise<null>(resolve => setTimeout(() => resolve(null), 1500))]);
    denied = code !== null && code !== 0;
    second.kill();
  } catch { denied = true; }
  first.kill();
  const status = windowsJobResourceStatus(jobName);
  if (!denied || status.processLimit !== 2 || status.memoryBytes !== 512 * 1024 ** 2) throw new Error(`Job limit did not enforce: ${JSON.stringify(status)}`);
  console.log(JSON.stringify({ processCreationDenied: denied, ...status }));
  process.exit(0);
}
if (mode === "low-child") {
  await waitForShellLifecycleJob();
  const inside = process.argv[3], outside = process.argv[4];
  let denied = false;
  try { writeFileSync(join(outside, "escape"), "bad"); } catch { denied = true; }
  const child = Bun.spawnSync([process.execPath, "-e", "const fs=require('node:fs');try{fs.writeFileSync(process.argv[1],'bad');process.exit(3)}catch{process.exit(0)}", join(outside, "child-escape")]);
  const resources = windowsJobResourceStatus();
  writeFileSync(join(inside, "existing", "payload.txt"), "updated at Low");
  writeFileSync(join(inside, "result.json"), JSON.stringify({ denied, childDenied: child.exitCode === 0, resources }));
  process.exit(denied && child.exitCode === 0 && resources.processLimit === 4096 ? 0 : 1);
}
if (mode === "wait-child") {
  await waitForShellLifecycleJob();
  console.log("Lifecycle membership verified");
  process.exit(0);
}
const gateFfi = dlopen("kernel32.dll", {
  CreateJobObjectW: { args: ["ptr", "ptr"], returns: "ptr" },
  OpenProcess: { args: ["u32", "bool", "u32"], returns: "ptr" },
  AssignProcessToJobObject: { args: ["ptr", "ptr"], returns: "bool" },
  CloseHandle: { args: ["ptr"], returns: "bool" },
});
const gateName = `Local\\RikkaHub-QA-Lifecycle-${process.pid}-${Date.now()}`;
const gateJob = gateFfi.symbols.CreateJobObjectW(null, Buffer.from(gateName + "\0", "utf16le"));
if (!gateJob) throw new Error("Create test lifecycle Job failed");
try {
  const waiting = Bun.spawn([process.execPath, import.meta.path, "wait-child"], {
    env: { ...process.env, RIKKAHUB_SHELL_JOB_NAME: gateName }, stdout: "pipe", stderr: "pipe",
  });
  await Bun.sleep(300);
  if (waiting.exitCode !== null) throw new Error("Backend did not wait for lifecycle Job assignment");
  const handle = gateFfi.symbols.OpenProcess(0x101, false, waiting.pid);
  if (!handle) throw new Error("Open test child failed");
  try {
    if (!gateFfi.symbols.AssignProcessToJobObject(gateJob, handle)) throw new Error("Assign lifecycle Job failed");
  } finally { gateFfi.symbols.CloseHandle(handle); }
  const exit = await waiting.exited;
  if (exit !== 0) throw new Error(await new Response(waiting.stderr).text());
  console.log("Delayed lifecycle Job assignment: PASS");
} finally { gateFfi.symbols.CloseHandle(gateJob); gateFfi.close(); }
const resourceTest = Bun.spawnSync([process.execPath, import.meta.path, "job-child"], { stdout: "pipe", stderr: "pipe" });
if (resourceTest.exitCode !== 0) throw new Error(resourceTest.stderr.toString() + resourceTest.stdout.toString());
console.log(resourceTest.stdout.toString().trim());
const outerFfi = dlopen("kernel32.dll", { GetCurrentProcess: { args: [], returns: "ptr" } });
const outerName = assignSandboxResourceJob(BigInt(outerFfi.symbols.GetCurrentProcess()!), sandboxResourcePolicy({}));
const root = mkdtempSync(join(tmpdir(), "rikkahub-windows-sandbox-"));
const inside = join(root, "inside"), outside = join(root, "outside");
mkdirSync(inside); mkdirSync(outside);
mkdirSync(join(inside, "existing"));
writeFileSync(join(inside, "existing", "payload.txt"), "created before labeling");
try {
  const label = setIntegrityLabels([inside], "low");
  if (label.failed.length) throw new Error(JSON.stringify(label.failed));
  const spawned = spawnProcessAtLowIntegrity({
    exe: process.execPath, args: [import.meta.path, "low-child", inside, outside], cwd: process.cwd(),
    env: buildLowSandboxEnvironment(inside, { ...process.env, RIKKAHUB_SHELL_JOB_NAME: outerName }),
  });
  if (!spawned.ok) throw new Error(spawned.error);
  let result: { denied: boolean; childDenied: boolean; resources: { processLimit: number } } | undefined;
  for (let i = 0; i < 120; ++i) {
    try { result = JSON.parse(readFileSync(join(inside, "result.json"), "utf8")); break; } catch { await Bun.sleep(250); }
  }
  if (!result?.denied || !result.childDenied || result.resources.processLimit !== 4096) throw new Error(`Low token/Job smoke failed: ${JSON.stringify(result)}`);
  if (readFileSync(join(inside, "existing", "payload.txt"), "utf8") !== "updated at Low") throw new Error("Native label did not propagate to existing files");
  console.log(JSON.stringify({ lowIntegrity: "enforced", descendants: "enforced", ...result }));
} finally {
  setIntegrityLabels([inside], "medium");
  rmSync(root, { recursive: true, force: true });
}
