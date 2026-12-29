// 萌娘百科适配器：search / get（三级紧凑输出）/ comments（gRPC-web 评论）。
import { SITE, api, clamp, resolveAlias, cacheGet, cacheSet, pace, backoff, enqueue, UA, HOUR, DAY, WEEK } from './core.js';

const GRPC = 'https://api.moegirl.org.cn/moegirl.moepad.MoepadCommunityService/';

/* ---------------- search ---------------- */

async function doSearch(q, limit, offset) {
  // 萌百匿名白名单：generator=search + extracts 摘要，一次请求完成
  const j = await api({
    action: 'query', generator: 'search', gsrsearch: q, gsrlimit: limit, gsroffset: offset,
    prop: 'extracts', exintro: 1, explaintext: 1, exsentences: 2,
  }, { ttl: HOUR });
  const pages = Object.values(j.query?.pages || {}).sort((a, b) => (a.index || 0) - (b.index || 0));
  return {
    hits: pages.map(p => ({ title: p.title, pageid: p.pageid, snippet: clamp(p.extract || '', 150), url: SITE.pageUrl(p.title) })),
    more: !!j.continue,
  };
}

export async function search(q, limit = 6, offset = 0) {
  let r = await doSearch(q, limit, offset);
  if (!r.hits.length && offset === 0) {
    const alias = resolveAlias(q);
    if (alias) r = { ...(await doSearch(alias, limit, offset)), aliasUsed: alias };
  }
  return { query: q, ...r };
}

/* ---------------- get：导语＋目录 / 指定章节 ---------------- */

function splitSections(text) {
  const marks = [];
  let off = 0;
  for (const line of text.split('\n')) {
    const m = /^(={2,6})\s*(.+?)\s*\1\s*$/.exec(line);
    if (m) marks.push({ name: m[2], level: m[1].length, start: off });
    off += line.length + 1;
  }
  const lead = marks.length ? text.slice(0, marks[0].start) : text;
  const sections = marks.map((m, i) => ({
    name: m.name,
    chars: (marks[i + 1]?.start ?? text.length) - m.start,
    body: text.slice(m.start, marks[i + 1]?.start ?? text.length),
  }));
  return { lead, sections };
}

export async function get(title, { section, maxChars = 3000 } = {}) {
  const j = await api({ action: 'query', titles: title, prop: 'extracts|info', explaintext: 1, redirects: 1 }, { ttl: DAY });
  const p = Object.values(j.query?.pages || {})[0];
  if (!p || 'missing' in p) throw new Error('页面不存在: ' + title);
  const text = p.extract || '';
  const url = SITE.pageUrl(p.title);
  const { lead, sections } = splitSections(text);
  if (section === undefined || section === null || section === '') {
    return {
      title: p.title, url, totalChars: text.length,
      lead: clamp(lead.trim(), 1200),
      sections: sections.map(s => ({ name: s.name, chars: s.chars })),
      hint: '用 section 参数（章节名或序号）取指定章节全文，避免整篇灌入上下文。',
    };
  }
  let sec = null;
  if (/^\d+$/.test(String(section))) sec = sections[Number(section) - 1];
  else sec = sections.find(s => s.name === section) || sections.find(s => s.name.includes(String(section)));
  if (!sec) throw new Error('章节不存在: ' + section + '；可选: ' + sections.map(s => s.name).join(' / '));
  return { title: p.title, url, section: sec.name, text: clamp(sec.body.trim(), maxChars), truncated: sec.body.length > maxChars };
}

/* ---------------- comments：gRPC-web 最小实现（协议格式经浏览器抓包逆向验证） ---------------- */

async function pageidOf(title) {
  const j = await api({ action: 'query', titles: title, prop: 'info', redirects: 1 }, { ttl: DAY });
  const p = Object.values(j.query?.pages || {})[0];
  if (!p || 'missing' in p) throw new Error('页面不存在: ' + title);
  return { pageid: p.pageid, title: p.title };
}

const b64 = buf => buf.toString('base64');
const strField = (tag, s) => { const b = Buffer.from(s, 'utf8'); return Buffer.concat([Buffer.from([tag, b.length]), b]); };
const varField = (tag, v) => { const out = [tag]; do { let b = v & 0x7f; v >>>= 7; out.push(b | (v ? 0x80 : 0)); } while (v); return Buffer.from(out); };
const frame = msg => b64(Buffer.concat([Buffer.from([0, 0, 0, 0, msg.length]), msg]));

function pbFields(b) {
  const out = [];
  let i = 0;
  const varint = () => { let v = 0n, s = 0n; while (i < b.length) { const x = b[i++]; v |= BigInt(x & 0x7f) << s; if (!(x & 0x80)) break; s += 7n; } return v; };
  while (i < b.length) {
    const tag = Number(varint()); const f = tag >> 3, w = tag & 7;
    if (w === 0) out.push({ f, w, v: varint() });
    else if (w === 2) { const n = Number(varint()); if (i + n > b.length) break; out.push({ f, w, v: b.subarray(i, i + n) }); i += n; }
    else if (w === 5) { out.push({ f, w, v: b.subarray(i, i + 4) }); i += 4; }
    else if (w === 1) { out.push({ f, w, v: b.subarray(i, i + 8) }); i += 8; }
    else break;
  }
  return out;
}
const utf8 = b => Buffer.from(b).toString('utf8');

async function grpc(endpoint, body) {
  return enqueue(async () => {
    for (let attempt = 0; ; attempt++) {
      await pace();
      try {
        const r = await fetch(GRPC + endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/grpc-web-text+proto', 'User-Agent': UA },
          body,
        });
        if (!r.ok) throw new Error('HTTP ' + r.status);
        let buf = Buffer.from(await r.arrayBuffer());
        if (buf[0] === 0x41) buf = Buffer.from(buf.toString('latin1'), 'base64'); // grpc-web-text → 二进制
        // 剥离 gRPC 帧：flag(1) + len(4BE) + payload；只保留数据帧(0x00)，跳过 trailer(0x80)
        const parts = [];
        let i = 0;
        while (i + 5 <= buf.length) {
          const flag = buf[i], n = buf.readUInt32BE(i + 1);
          if (flag === 0x00) parts.push(buf.subarray(i + 5, i + 5 + n));
          i += 5 + n;
        }
        return Buffer.concat(parts);
      } catch (e) {
        if (attempt >= 1) throw e;
        await backoff();
      }
    }
  });
}

async function boardId(pageid) {
  const key = 'board:' + pageid;
  const c = cacheGet(key, WEEK);
  if (c) return c;
  const buf = await grpc('GetWikiPageArticleByWikiPageIdWithUserInfo',
    frame(Buffer.concat([strField(0x0a, 'moegirl-zh'), strField(0x12, String(pageid))])));
  // 与已验证的 Python 版一致：扫描 payload 中的可打印字符串，取第一个纯数字串即 board id
  const strs = buf.toString('utf8').match(/[\x20-~一-鿿]{3,}/g) || [];
  const board = strs.map(s => s.trim()).find(s => /^\d{1,7}$/.test(s));
  if (!board) throw new Error('该页面没有评论区');
  cacheSet(key, board);
  return board;
}

function parseComments(buf) {
  const comments = [];
  const walk = (b, depth) => {
    if (depth > 6) return;
    const fs = pbFields(b);
    // 评论节点特征：f7（实测）或 f12 为 Quill delta JSON 字符串
    const delta = fs.find(f => (f.f === 7 || f.f === 12) && f.w === 2 && utf8(f.v).startsWith('[{"insert"'));
    if (delta) {
      const get = n => fs.find(f => f.f === n);
      let text = '';
      try { text = JSON.parse(utf8(delta.v)).map(op => op.insert || '').join('').trim(); } catch {}
      let time = null;
      const t = get(14);
      if (t?.w === 2) { const tv = pbFields(t.v).find(f => f.f === 1 && f.w === 0); if (tv) time = Number(tv.v); }
      comments.push({
        user: get(5)?.w === 2 ? utf8(get(5).v) : undefined,
        text, time,
        ip: get(19)?.w === 2 ? utf8(get(19).v) : undefined,
      });
      return;
    }
    for (const f of fs) if (f.w === 2) walk(f.v, depth + 1);
  };
  walk(buf, 0);
  return comments;
}

export async function comments(title, limit = 10) {
  const { pageid, title: real } = await pageidOf(title);
  const board = await boardId(pageid);
  const inner = Buffer.concat([
    strField(0x0a, board), varField(0x18, limit), varField(0x20, 0), varField(0x28, 1), Buffer.from([0x32, 0x01, 0x01]),
  ]);
  const buf = await grpc('GetWikiPageArticleCommentListWithUserInfo',
    frame(Buffer.concat([Buffer.from([0x1a, inner.length]), inner])));
  const cs = parseComments(buf);
  for (const c of cs) if (c.time) c.time = new Date(c.time * 1000).toISOString();
  return { title: real, url: SITE.pageUrl(real), count: cs.length, comments: cs };
}