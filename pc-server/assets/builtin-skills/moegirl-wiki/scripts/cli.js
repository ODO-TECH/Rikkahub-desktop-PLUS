#!/usr/bin/env node
// 萌娘百科 CLI（moegirl-wiki 内置 skill 自带，零 npm 依赖）。
// 由 use_skill 工具直接以 JS 运行时执行，也可在命令行直调：node cli.js <search|get|comments> ...
// 检索逻辑源自 https://github.com/ODO-TECH/MoegirlMCP
import { search, get, comments } from './site.js';

const USAGE = `萌娘百科检索 CLI（输出 JSON）

用法:
  node cli.js search <关键词> [条数=6] [偏移=0]
  node cli.js get <条目标题> [章节名或序号] [字数上限=3000]
  node cli.js comments <条目标题> [条数=10]

get 不带章节 → 导语＋章节目录；带章节名或 1 起序号 → 该章全文。
环境变量: MOEGIRL_WIKI_CACHE 缓存目录（默认 ~/.cache/moegirl-wiki-mcp）
`;

const [cmd, arg, extra, extra2] = process.argv.slice(2);
if (!cmd || cmd === 'help' || cmd === '--help' || cmd === '-h') {
  process.stdout.write(USAGE);
  process.exit(0);
}
if (!arg || !['search', 'get', 'comments'].includes(cmd)) {
  process.stderr.write(USAGE);
  process.exit(1);
}
try {
  let out;
  if (cmd === 'search') out = await search(arg, extra ? Number(extra) : 6, extra2 ? Number(extra2) : 0);
  else if (cmd === 'get') out = await get(arg, { section: extra, maxChars: extra2 ? Number(extra2) : undefined });
  else out = await comments(arg, extra ? Number(extra) : 10);
  process.stdout.write(JSON.stringify(out, null, 2) + '\n');
} catch (e) {
  process.stderr.write('错误: ' + (e?.message || e) + '\n');
  process.exit(1);
}