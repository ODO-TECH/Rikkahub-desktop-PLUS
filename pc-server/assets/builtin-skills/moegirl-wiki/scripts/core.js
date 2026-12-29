// 核心层（萌娘百科单站）：限并发（≤5）＋起点节拍、退避重试、磁盘缓存、紧凑格式化、别名表。
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

export const VERSION = '0.1.0';
export const UA = `moegirl-wiki-mcp/${VERSION} (+https://github.com/ODO-TECH/MoegirlMCP)`;

export const SITE = {
  name: '萌娘百科',
  api: 'https://zh.moegirl.org.cn/api.php',
  pageUrl: t => 'https://zh.moegirl.org.cn/' + encodeURIComponent(t.replace(/ /g, '_')),
};

// 请求起点最小间隔（毫秒）＋单站并发上限。实测单站 5 并发安全（2026-11-19，两波各 10/10 成功）；
// 持续无间隔批量仍会触软限流（约 7 次连发、停 20s 恢复），靠退避兜底。400ms 仅用于平滑突发起点。
const INTERVAL = 400;
const MAX_CONCURRENT = 5;
const BACKOFF = 20000; // 萌百软限流约 20s 恢复
let last = 0;

const sleep = ms => new Promise(r => setTimeout(r, ms));

/** 节拍器：保证请求起点间隔，供 MediaWiki API 与评论 gRPC 共用。时间戳落盘，跨进程共享。 */
export async function pace() {
  await slot();
}
export const backoff = () => sleep(BACKOFF);

/** 并发闸（API 与 gRPC 共用）：单站最多 MAX_CONCURRENT 个请求同时在飞，超出排队。 */
let active = 0;
const waiters = [];
export function enqueue(fn) {
  return new Promise((resolve, reject) => {
    const run = async () => {
      active++;
      try { resolve(await fn()); } catch (e) { reject(e); }
      finally { active--; const next = waiters.shift(); if (next) next(); }
    };
    if (active < MAX_CONCURRENT) run(); else waiters.push(run);
  });
}

const CACHE_DIR = process.env.MOEGIRL_WIKI_CACHE || path.join(os.homedir(), '.cache', 'moegirl-wiki-mcp');

// 跨进程节拍：CLI 每次调用都是新进程，内存 last 会清零；把上次请求时间戳落盘共享限速。
const PACE_FILE = path.join(CACHE_DIR, '.last-request');
function readLast() {
  try { return Number(fs.readFileSync(PACE_FILE, 'utf8')) || 0; } catch { return 0; }
}
/** 取一个请求起点时隙：距上次起点（含其他进程）至少 INTERVAL，然后记录时间戳。
 *  节拍本身串行（保证起点间隔），请求体在并发闸内可重叠在飞。 */
let paceChain = Promise.resolve();
function slot() {
  const p = paceChain.then(async () => {
    const prev = Math.max(last, readLast());
    const wait = prev + INTERVAL - Date.now();
    if (wait > 0) await sleep(wait);
    last = Date.now();
    try {
      fs.mkdirSync(CACHE_DIR, { recursive: true });
      fs.writeFileSync(PACE_FILE, String(last));
    } catch {}
  });
  paceChain = p.catch(() => {});
  return p;
}

function cacheFile(key) {
  return path.join(CACHE_DIR, createHash('sha1').update(key).digest('hex') + '.json');
}
export function cacheGet(key, ttlMs) {
  try {
    const j = JSON.parse(fs.readFileSync(cacheFile(key), 'utf8'));
    if (Date.now() - j.t < ttlMs) return j.d;
  } catch {}
  return null;
}
export function cacheSet(key, d) {
  try {
    fs.mkdirSync(CACHE_DIR, { recursive: true });
    fs.writeFileSync(cacheFile(key), JSON.stringify({ t: Date.now(), d }));
  } catch {}
}

/**
 * 带限速/重试/缓存的 MediaWiki API 调用。所有请求串行排队。
 * ttl>0 时命中磁盘缓存直接返回（搜索 1h、正文 24h 等由调用方指定）。
 */
export function api(params, { ttl = 0, retries = 2 } = {}) {
  const key = JSON.stringify(params);
  if (ttl) {
    const c = cacheGet(key, ttl);
    if (c !== null) return Promise.resolve(c);
  }
  const run = async () => {
    for (let attempt = 0; ; attempt++) {
      await slot();
      try {
        const u = new URL(SITE.api);
        for (const [k, v] of Object.entries(params)) u.searchParams.set(k, String(v));
        u.searchParams.set('format', 'json');
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 30000);
        const r = await fetch(u, { headers: { 'User-Agent': UA }, signal: ctrl.signal });
        clearTimeout(timer);
        if (!r.ok) throw new Error('HTTP ' + r.status);
        const j = await r.json();
        if (j.error) throw new Error(j.error.code + ': ' + (j.error.info || ''));
        if (ttl) cacheSet(key, j);
        return j;
      } catch (e) {
        if (attempt >= retries) throw e;
        await sleep(BACKOFF);
      }
    }
  };
  return enqueue(run);
}

export function stripHtml(s) {
  return String(s || '')
    .replace(/<[^>]*>/g, '')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&nbsp;/g, ' ');
}
export const clamp = (s, n) => (s.length > n ? s.slice(0, n) + '…[截断]' : s);

// 梗/口语 → 正式条目名。仅在直接搜索 0 命中时启用；可自行扩充 src/aliases.json。
const here = path.dirname(fileURLToPath(import.meta.url));
let ALIASES = {};
try { ALIASES = JSON.parse(fs.readFileSync(path.join(here, 'aliases.json'), 'utf8')); } catch {}
export function resolveAlias(q) {
  return ALIASES[q] || ALIASES[q.toLowerCase()] || null;
}

export const HOUR = 3600e3, DAY = 24 * HOUR, WEEK = 7 * DAY;