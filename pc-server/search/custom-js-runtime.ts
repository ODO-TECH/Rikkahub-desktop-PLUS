// search/custom-js-runtime.ts — Custom JS 搜索/抓取脚本的运行时。
//
// 对齐安卓端语义(CustomJsSearchService.kt + QuickJSFetch.kt):用户脚本里的 `fetch`
// 是**同步**的——安卓在 QuickJS 里注入 OkHttp 阻塞调用,所以脚本写成
// `var res = fetch(url); res.text()` 就能拿到字符串。PC 早期实现给了 async fetch,
// 同一份脚本在 PC 上 `res.text is not a function`(拿到的其实是 Promise)。
//
// 为什么不能在主线程直接做同步 fetch:Bun 主线程是服务器事件循环,任何 Atomics.wait
// 都会把整个 HTTP 服务冻住。所以脚本连同它的 fetch 一起搬进 Worker 线程:
//   - Worker 里 `fetch` 把自己要发的请求 postMessage 给宿主,然后 Atomics.wait 阻塞;
//   - 宿主用应用统一的 fetchWithTimeout(代理拦截器 / UA 注入 / TLS 兜底全部生效)
//     真正发出请求,把响应写进 SharedArrayBuffer 并 notify;
//   - Worker 被唤醒后返回一个 { status, ok, text(), json() } 对象,和安卓逐字同形状。
// 结果:同步脚本可用、`await fetch()` 也可用(await 一个非 Promise 只是原样返回),
// 用户脚本的死循环也只能冻住这个 Worker —— 宿主超时后直接 terminate。
//
// 每次调用新建一个 Worker(与 QuickJS 沙箱「一次一 VM」同一纪律),用完即收。

import type { JsonValue } from "../foundation/types";
import { fetchWithTimeout } from "../foundation/net";
import { isRecord } from "../foundation/utils";

/** 整段脚本(含它全部 fetch)的总时长上限,与安卓的 30s 对齐。 */
const SCRIPT_TIMEOUT_MS = 30_000;
/** 宿主单次 HTTP 的超时上限(略小于总时长,保证超时错误能写回 Worker 而不是被直接掐死)。 */
const HTTP_TIMEOUT_MS = 25_000;
/** SAB 头部:8 个 Int32。[0]=ready 标志 [1]=status [2]=body 字节数 [3]=meta 字节数。 */
const HEADER_BYTES = 64;
/** 响应元数据(statusText/url/error)区,JSON 文本。 */
const META_BYTES = 8 * 1024;
/** 响应体区。搜索场景常见 2000 字 × 50 条 ≈ 数百 KB,24MB 足够且不占常驻内存。 */
const BODY_BYTES = 24 * 1024 * 1024;
const BODY_OFFSET = HEADER_BYTES + META_BYTES;

/**
 * Worker 源码。Bun `--compile` 不把 `new Worker("./x.ts")` 的路径打进单文件产物
 * (见 foundation/spawn-warm.ts 的实测记录),所以这里用 Blob 内联,随二进制走。
 *
 * 注意:本字符串里不要用模板字面量,避免和外层模板字符串打架。
 */
const WORKER_SOURCE = `
var SAB = null;
var HEAD = null;
var SCRIPT_TIMEOUT = 60000;

function syncFetch(url, options) {
  options = options || {};
  var method = String(options.method || "GET").toUpperCase();
  var headers = options.headers || null;
  var body = options.body;
  if (body && typeof body === "object") body = JSON.stringify(body);
  else if (typeof body !== "string") body = null;

  Atomics.store(HEAD, 0, 0);
  self.postMessage({ type: "http", url: String(url), method: method, headers: headers, body: body });
  var waited = Atomics.wait(HEAD, 0, 0, SCRIPT_TIMEOUT);
  if (waited === "timed-out") throw new Error("fetch(" + url + ") timed out after " + SCRIPT_TIMEOUT + "ms");

  var status = Atomics.load(HEAD, 1);
  var bodyLen = Atomics.load(HEAD, 2);
  var metaLen = Atomics.load(HEAD, 3);
  var decoder = new TextDecoder();
  var meta = {};
  try {
    meta = JSON.parse(decoder.decode(new Uint8Array(SAB, ${HEADER_BYTES}, metaLen)) || "{}");
  } catch (e) { meta = {}; }
  if (meta.error) throw new Error(String(meta.error));
  var text = decoder.decode(new Uint8Array(SAB, ${BODY_OFFSET}, bodyLen));
  // 与安卓 QuickJSFetch 的返回对象逐字段同形:脚本里的 res.text()/res.json() 直接可用。
  return {
    status: status,
    ok: status >= 200 && status < 300,
    statusText: meta.statusText || "",
    url: String(url),
    text: function () { return text; },
    json: function () { return JSON.parse(text); }
  };
}

var AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;

self.onmessage = async function (event) {
  var msg = event.data || {};
  if (msg.type === "init") {
    SAB = msg.sab;
    HEAD = new Int32Array(SAB, 0, 8);
    self.postMessage({ type: "ready" });
    return;
  }
  if (msg.type !== "run") return;
  try {
    var fn = new AsyncFunction(
      "fetch",
      "args",
      '"use strict";\\n' + msg.script + '\\nconst __result = ' + msg.invocation + '.apply(null, args);\\nreturn await __result;'
    );
    var value = await fn(syncFetch, msg.args);
    var json = JSON.stringify(value === undefined ? null : value);
    self.postMessage({ type: "done", json: json === undefined ? "null" : json });
  } catch (error) {
    self.postMessage({ type: "failed", error: (error && (error.stack || error.message)) || String(error) });
  }
};
`;

/** 宿主把一次 HTTP 结果写回共享内存(Worker 正阻塞在 Atomics.wait 上)。 */
function replyToWorker(
  sab: SharedArrayBuffer,
  payload: { status: number; statusText?: string; error?: string; body?: string },
): void {
  const head = new Int32Array(sab, 0, 8);
  const encoder = new TextEncoder();
  let body = payload.body ?? "";
  let bodyBytes = encoder.encode(body);
  if (bodyBytes.length > BODY_BYTES) {
    // 超长响应截断而不是让写入越界:Custom JS 的消费者(search/scrape)本来就有自己的
    // 长度裁剪,这里只保证不把 Worker 卡死。
    body = body.slice(0, Math.floor(BODY_BYTES / 3));
    bodyBytes = encoder.encode(body);
  }
  const metaBytes = encoder.encode(
    JSON.stringify({ statusText: payload.statusText ?? "", error: payload.error }),
  );
  if (metaBytes.length > META_BYTES) {
    new Uint8Array(sab, HEADER_BYTES, META_BYTES).set(metaBytes.slice(0, META_BYTES));
  } else {
    new Uint8Array(sab, HEADER_BYTES, metaBytes.length).set(metaBytes);
  }
  new Uint8Array(sab, BODY_OFFSET, bodyBytes.length).set(bodyBytes);
  head[1] = payload.status;
  head[2] = bodyBytes.length;
  head[3] = Math.min(metaBytes.length, META_BYTES);
  Atomics.store(head, 0, 1);
  Atomics.notify(head, 0);
}

/**
 * 在 Worker 里跑一段用户脚本,脚本里的 `fetch` 同步可用。
 * `invocation` 是脚本内要调用的函数名(如 "search"),`args` 原样展开成参数。
 */
export async function runCustomJsFunction(
  script: string,
  invocation: string,
  args: JsonValue[],
): Promise<any> {
  const sab = new SharedArrayBuffer(BODY_OFFSET + BODY_BYTES);
  const worker = new Worker(
    URL.createObjectURL(new Blob([WORKER_SOURCE], { type: "text/javascript" })),
    { type: "module" },
  );
  const input = { script, invocation, args };

  return await new Promise<any>((resolve, reject) => {
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        worker.terminate();
      } catch {
        // Worker 已经自己退了:无事可做。
      }
      fn();
    };
    const timer = setTimeout(() => {
      finish(() => reject(new Error(`Custom JS script timed out after ${SCRIPT_TIMEOUT_MS}ms`)));
    }, SCRIPT_TIMEOUT_MS);

    worker.onmessage = (event: MessageEvent) => {
      const msg = event.data as Record<string, unknown> | null;
      const type = String(msg?.type ?? "");
      if (type === "ready") {
        worker.postMessage({ type: "run", ...input });
        return;
      }
      if (type === "http") {
        // Worker 正阻塞等这一次响应:必须写回,失败也要写回(否则它只能等自己的超时)。
        void (async () => {
          try {
            const headers: Record<string, string> = {};
            if (isRecord(msg?.headers)) {
              for (const [key, value] of Object.entries(msg.headers)) headers[key] = String(value);
            }
            const response = await fetchWithTimeout(String(msg?.url ?? ""), {
              method: String(msg?.method ?? "GET").toUpperCase(),
              headers,
              body: typeof msg?.body === "string" ? msg.body : undefined,
              timeoutMs: HTTP_TIMEOUT_MS,
            });
            const body = await response.text();
            replyToWorker(sab, { status: response.status, statusText: response.statusText, body });
          } catch (error) {
            replyToWorker(sab, {
              status: 0,
              error: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
            });
          }
        })();
        return;
      }
      if (type === "done") {
        const json = String(msg?.json ?? "null");
        finish(() => resolve(JSON.parse(json)));
        return;
      }
      if (type === "failed") {
        finish(() => reject(new Error(String(msg?.error ?? "Custom JS script failed"))));
      }
    };
    worker.onerror = (event: ErrorEvent) => {
      finish(() => reject(new Error(event.message || "Custom JS worker failed")));
    };
    worker.postMessage({ type: "init", sab });
  });
}