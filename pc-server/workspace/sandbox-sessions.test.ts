// workspace/sandbox-sessions.test.ts — 云沙箱会话生命周期与配置锁定对齐测试
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// paths.ts 在 import 时刻固化 dataDir——必须先设环境变量再动态加载被测模块。
process.env.RIKKAHUB_PC_DATA_DIR = mkdtempSync(join(tmpdir(), "rkh-sandbox-sessions-test-"));

const conversations = await import("../conversations");
conversations.openConversationsDb();
const ws = await import("./index");
const sessions = await import("./sandbox/sessions");
const {
  SandboxBusyException, SandboxLockedException, SandboxLostException, SandboxRequestException,
} = await import("./sandbox/config");

const BASE_INPUT = {
  apiUrl: "https://api.example.test",
  domain: "example.test",
  apiKey: "test-key",
  template: "base",
  workspaceDir: "/home/user",
  idleTimeoutSeconds: 300,
  autoPause: true,
  publicAccess: false,
  dialect: "E2B",
};

const createdIds: string[] = [];
function createSandboxWorkspace(name: string, extra: Record<string, unknown> = {}) {
  const workspace = ws.createWorkspace({ type: "sandbox", name, sandbox: { ...BASE_INPUT, ...extra } });
  createdIds.push(workspace.id);
  return workspace;
}

afterEach(() => {
  for (const id of createdIds.splice(0)) {
    sessions.forgetWorkspaceSandbox(id);
    try { ws.deleteWorkspace(id); } catch { /* ignore */ }
  }
});

type FetchHandler = (url: string, init?: RequestInit) => Response | Promise<Response>;
function stubFetch(handler: FetchHandler): () => void {
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    return handler(String(input), init);
  }) as typeof fetch;
  return () => { globalThis.fetch = original; };
}

describe("云沙箱配置锁定", () => {
  test("无实例时可改配置；有实例后身份字段被锁，目录/超时/密钥仍可改；重置后可改", async () => {
    const workspace = createSandboxWorkspace("locked");
    const updated = ws.updateWorkspace(workspace.id, { sandbox: { ...BASE_INPUT, template: "tpl2" } })!;
    expect(updated.sandboxConfig?.template).toBe("tpl2");
    expect(ws.setWorkspaceSandboxState(workspace.id, "sbx-locked", updated.sandboxConfig!.revision)).toBe(true);

    expect(() => ws.updateWorkspace(workspace.id, { sandbox: { ...BASE_INPUT, template: "tpl3" } }))
      .toThrow(SandboxLockedException);
    expect(() => ws.updateWorkspace(workspace.id, { sandbox: { ...BASE_INPUT, template: "tpl2", publicAccess: true } }))
      .toThrow(SandboxLockedException);
    expect(ws.getWorkspace(workspace.id)!.sandboxConfig!.template).toBe("tpl2");

    const adjusted = ws.updateWorkspace(workspace.id, {
      sandbox: { ...BASE_INPUT, template: "tpl2", workspaceDir: "/work", idleTimeoutSeconds: 120, apiKey: "" },
    })!;
    expect(adjusted.sandboxId).toBe("sbx-locked");
    expect(adjusted.sandboxConfig!.apiKey).toBe("test-key");
    expect(adjusted.sandboxConfig!.workspaceDir).toBe("/work");
    expect(adjusted.root).toBe("/work");
    expect(adjusted.sandboxConfig!.idleTimeoutSeconds).toBe(120);

    const restore = stubFetch(async (_url, init) => {
      expect(init?.method).toBe("DELETE");
      return new Response(null, { status: 204 });
    });
    try {
      await sessions.killWorkspaceSandbox(ws.getWorkspace(workspace.id)!);
      expect(ws.getWorkspace(workspace.id)!.sandboxId).toBeNull();
      const afterReset = ws.updateWorkspace(workspace.id, { sandbox: { ...BASE_INPUT, template: "tpl3" } })!;
      expect(afterReset.sandboxConfig?.template).toBe("tpl3");
    } finally { restore(); }
  });
});

describe("云沙箱会话生命周期", () => {
  test("创建后复用、暂停保留实例、恢复连接、运行中拒绝暂停、状态错误不吞", async () => {
    const workspace = createSandboxWorkspace("live");
    const config = ws.getWorkspace(workspace.id)!.sandboxConfig!;
    let createdCount = 0;
    let connectCount = 0;
    let pauseCount = 0;
    let deleteCount = 0;
    let statusCode = 200;
    const restore = stubFetch((url, init) => {
      const path = new URL(url).pathname;
      const method = init?.method ?? "GET";
      if (method === "POST" && path === "/v2/sandboxes") {
        createdCount += 1;
        return Response.json({ sandboxID: "sbx-live", envdVersion: "0.4.0", domain: "sbx-live.example.test" });
      }
      if (method === "POST" && path === "/v2/sandboxes/sbx-live/connect") {
        connectCount += 1;
        return Response.json({ sandboxID: "sbx-live", envdVersion: "0.4.0" });
      }
      if (method === "POST" && path === "/sandboxes/sbx-live/pause") {
        pauseCount += 1;
        return new Response(null, { status: 200 });
      }
      if (method === "POST" && path === "/sandboxes/sbx-live/timeout") return new Response(null, { status: 200 });
      if (method === "DELETE" && path === "/sandboxes/sbx-live") {
        deleteCount += 1;
        return new Response(null, { status: 204 });
      }
      if (method === "GET" && path === "/sandboxes/sbx-live") {
        if (statusCode !== 200) return new Response(JSON.stringify({ message: "boom" }), { status: statusCode });
        return Response.json({ state: "running" });
      }
      throw new Error(`unexpected fetch ${method} ${url}`);
    });
    try {
      const first = await sessions.useSandbox(workspace.id, config, 30_000, async ({ sandbox }) => sandbox.sandboxID);
      expect(first).toBe("sbx-live");
      expect(createdCount).toBe(1);
      expect(ws.getWorkspace(workspace.id)!.sandboxId).toBe("sbx-live");
      expect(sessions.hasSandboxSession(workspace.id)).toBe(true);

      const second = await sessions.useSandbox(workspace.id, config, 30_000, async ({ sandbox }) => sandbox.sandboxID);
      expect(second).toBe("sbx-live");
      expect(createdCount).toBe(1);
      expect(connectCount).toBe(0);

      expect(await sessions.sandboxStatusForWorkspace(ws.getWorkspace(workspace.id)!)).toBe("RUNNING");
      statusCode = 500;
      await expect(sessions.sandboxStatusForWorkspace(ws.getWorkspace(workspace.id)!))
        .rejects.toBeInstanceOf(SandboxRequestException);
      statusCode = 200;

      let release!: () => void;
      let entered!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const started = new Promise<void>((resolve) => { entered = resolve; });
      const running = sessions.useSandbox(workspace.id, config, 30_000, async () => {
        entered();
        await gate;
        return "done";
      });
      await started;
      await expect(sessions.pauseWorkspaceSandbox(ws.getWorkspace(workspace.id)!))
        .rejects.toBeInstanceOf(SandboxBusyException);
      release();
      expect(await running).toBe("done");

      await sessions.pauseWorkspaceSandbox(ws.getWorkspace(workspace.id)!);
      expect(pauseCount).toBe(1);
      expect(ws.getWorkspace(workspace.id)!.sandboxId).toBe("sbx-live");
      expect(sessions.hasSandboxSession(workspace.id)).toBe(false);

      const resumed = await sessions.useSandbox(workspace.id, config, 30_000, async ({ sandbox }) => sandbox.sandboxID);
      expect(resumed).toBe("sbx-live");
      expect(connectCount).toBe(1);
      expect(createdCount).toBe(1);

      await sessions.killWorkspaceSandbox(ws.getWorkspace(workspace.id)!);
      expect(deleteCount).toBe(1);
      expect(ws.getWorkspace(workspace.id)!.sandboxId).toBeNull();
      expect(sessions.hasSandboxSession(workspace.id)).toBe(false);
    } finally { restore(); }
  });

  test("实例丢失:先报丢失并清 sandboxId，下次使用创建新沙箱", async () => {
    const workspace = createSandboxWorkspace("lost");
    const config = ws.getWorkspace(workspace.id)!.sandboxConfig!;
    expect(ws.setWorkspaceSandboxState(workspace.id, "sbx-gone", config.revision)).toBe(true);
    const restore = stubFetch((url, init) => {
      const path = new URL(url).pathname;
      const method = init?.method ?? "GET";
      if (method === "POST" && path === "/v2/sandboxes/sbx-gone/connect") return new Response(null, { status: 404 });
      if (method === "POST" && path === "/v2/sandboxes") {
        return Response.json({ sandboxID: "sbx-new", envdVersion: "0.4.0" });
      }
      throw new Error(`unexpected fetch ${method} ${url}`);
    });
    try {
      await expect(sessions.useSandbox(workspace.id, config, 30_000, async ({ sandbox }) => sandbox.sandboxID))
        .rejects.toBeInstanceOf(SandboxLostException);
      expect(ws.getWorkspace(workspace.id)!.sandboxId).toBeNull();
      const fresh = await sessions.useSandbox(workspace.id, config, 30_000, async ({ sandbox }) => sandbox.sandboxID);
      expect(fresh).toBe("sbx-new");
      expect(ws.getWorkspace(workspace.id)!.sandboxId).toBe("sbx-new");
    } finally { restore(); }
  });
});

describe("删除云沙箱工作区", () => {
  test("终止失败时不删除工作区记录；成功后才删除", async () => {
    const workspace = createSandboxWorkspace("delete");
    const config = ws.getWorkspace(workspace.id)!.sandboxConfig!;
    expect(ws.setWorkspaceSandboxState(workspace.id, "sbx-delete", config.revision)).toBe(true);
    let fail = true;
    const restore = stubFetch((url, init) => {
      const path = new URL(url).pathname;
      expect(init?.method).toBe("DELETE");
      expect(path).toBe("/sandboxes/sbx-delete");
      if (fail) return new Response(JSON.stringify({ message: "boom" }), { status: 500 });
      return new Response(null, { status: 204 });
    });
    try {
      await expect(sessions.deleteWorkspaceSandbox(workspace.id, () => ws.deleteWorkspace(workspace.id)))
        .rejects.toBeInstanceOf(SandboxRequestException);
      expect(ws.getWorkspace(workspace.id)?.sandboxId).toBe("sbx-delete");

      fail = false;
      expect(await sessions.deleteWorkspaceSandbox(workspace.id, () => ws.deleteWorkspace(workspace.id))).toBe(true);
      expect(ws.getWorkspace(workspace.id)).toBeNull();
      createdIds.splice(createdIds.indexOf(workspace.id), 1);
    } finally { restore(); }
  });
});
