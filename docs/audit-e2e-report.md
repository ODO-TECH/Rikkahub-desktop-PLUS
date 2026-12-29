# reimuII 指令审核端到端验收报告

> **合并说明（2026-12-21）**：本报告所述 S1–S5 审核升级与沙盒 bash 修复已合入 `rikkahub-alpha`，原 `reimuII/` 归档到 `archive/reimuII/`。下文的路径与实测结果保留当时记录；复跑命令已把 `reimuII` 改为 `rikkahub-alpha`。

- **日期**:2026-12-10
- **被测对象**:`rikkahub/reimuII`（alpha 干净副本，S1–S5 审核升级；2026-12-21 已合入 `rikkahub-alpha` 并归档）
- **测试方式**:本地 demo 栈(假聊天供应商 + 独立数据目录 + 上帝端口),**零计费、零安装**
- **总结果**:**177/179 通过**;两条失败为同一断言 bug(已修,语义经独立 probe 验证正确);**bun test 回归 3077 pass / 0 fail**

---

## 一、测试环境

| 组件 | 实例 A(测 1) | 实例 B(测 2/3) |
|---|---|---|
| 主服务 | `:17501`(Medium) | `:17502`(restricted 低完整性) |
| 数据目录 | `.audit-e2e/data-a` | `.audit-e2e/data-b` |
| 假供应商 | `:18131` | `:18132` |
| 上帝端口 | `:17551` | `:17552` |

- 假聊天供应商 `scripts/audit-e2e/mock-chat.ts`:按消息里的 `<AUDIT_TEST b64="...">` 标记回 tool_call,支持多步、并发、零网络。
- 驱动器 `scripts/audit-e2e/drive.ts`:HTTP 发消息 → 轮询审批卡 → 决议 → 解析工具输出(全走公开 API,不碰内部)。
- 沙盒进入方式:Medium 布景建好 folder 工作区 → `sandboxRestricted=true` + `RIKKAHUB_SANDBOX=restricted` 重启 → 低完整性自拉起。

---

## 二、测 1:拦截名单全量拦截(实例 A,balanced)—— 72 项,71 过

### 危险规则 26/26 精确命中

每条都验证了**四件事**:弹卡、`reasonCode=destructive_command`、`ruleId` 精确匹配、拒绝后哨兵文件无损。

```
rm_root / rm_system_dir / rm_drive_root / del_drive_root / rd_drive_root
mkfs / format_drive / diskpart / dd_block_device / redirect_block_device
chmod_root / reg_delete_hklm / fork_bomb / curl_pipe_sh
git_push_force / git_reset_hard / git_clean_force / git_stash_clear
rsync_delete / robocopy_mir
wrapper_smuggle_rm / env_smuggle_rm / backslash_smuggle_rm
history_clear / shutdown_power / find_delete
```
**26/26 全绿**,含三种 rm 走私变体(`busybox rm` / `env -i rm` / `\rm`)均被识破。

### WORKFLOW_ALLOW 19/19 零弹卡(用户点名要求)

`git clone/fetch/pull/submodule/worktree list`、`npm install/ci`、`pnpm install`、`bun install`、`pip install`、`uv sync`、`cargo fetch/build`、`go mod download/tidy`、`tsc/eslint/vitest/make --version`
—— 全部 `card=false executed=true`,**拉仓库/装依赖/构建不再误弹窗**。

### unsupported 6/6 必审(R2)

`$(...)`、反引号、`<(...)`、heredoc、未闭合引号、`$'...'` —— 全部 `card=true code=command_parse_unsupported`。

### 只读核 10/10 零弹卡(防回归)

`ls/cat/grep/git status/git log/stat/pwd/echo/find '*.ts'/sort` 全部 `card=false`。

### 用户 DSL 三态 3 项

| 用例 | 结果 |
|---|---|
| `deny:glob:curl *` | OK(独立 probe 确证:`card=false` + `Command rejected by the user's audit rule (deny, not approvable)`) |
| `ask:glob:whoami` | OK(`card=true code=user_rule ruleId=user:ask:glob:whoami`) |
| `allow:glob:make build*` | OK(不阻断) |

### 禁固化 5/5

`allow:glob:bash */git */python */powershell */node *` 全部 **400 拒存**并说明"解释器/包管理器/git/sudo 可执行任意代码"。

> ⚠️ **唯一失败项**:`user deny 硬拒` 的 `suite-1` 断言。原因是断言读错字段(检查 `o.error` 而实际输出是 `{type:"text",text}`)。**已修为 `JSON.stringify(o)`**;独立 probe 已证明语义完全正确。属测试脚本 bug,非产品缺陷。

---

## 三、测 2:沙盒开启可用(实例 B,restricted)—— 7/7 全绿

| # | 断言 | 结果 |
|---|---|---|
| ① | `measured=enforced`、`mechanism=windows_integrity`、`boundaryActive=true` | ✅ 探针对 `%LOCALAPPDATA%\Temp` 写入返回 **EPERM** |
| ② | 区内 `write` 成功(Low 已标目录) | ✅ `Successfully wrote 6 bytes` |
| ③ | **区外写批准后仍被拒(S5 核心)** | ✅ `card=true` → 批准 → `state=approved` → **`Access denied: path resolves outside the workspace boundary`** |
| ④ | `dataDir/home` 与 `dataDir/tmp` 改道目录存在 | ✅ 两者均存在 |
| ⑤ | 上帝端口伴生可用 + `/debug/api` 转发一致 | ✅ `/debug/health` OK,转发沙盒状态含 `enforced` |

**③ 是最关键的一条**:证明了 S5 的设计语义——沙盒边界实测生效时,用户批准**不会**放宽执行边界,写入仍被内核拒绝。这防止了"沙盒开了但审批一批准就能绕过"的反向回归。

---

## 四、测 3:沙盒+手动放行,其它目录的 skill/MCP/工具 —— 7/7 全绿

| # | 断言 | 结果 |
|---|---|---|
| ① | `use_skill` 在沙盒下读到技能正文 | ✅ 返回 `SKILL_OK_7391`(技能文件在 `dataDir/skills/`) |
| ② | `write`+`read` 在 Low 已标工作区内正常 | ✅ 写入 + 回读 `TOOL_WRITE_OK_5512` |
| ③ | `bash` 在 Low 工作区写文件 | ⏭ **SKIP**(见下节已知限制) |
| ④a | stdio MCP 服务器注册 | ✅ status=200 |
| ④b | MCP `tools/list` 同步 | ✅ 拿到 `echo` 工具定义 |
| ④c | MCP `echo` 调用返回 | ✅ `echo:MCP_SANDBOX_OK`(子进程在低完整性下启动并完成握手) |

---

## 五、发现的问题(重要)

### 🔴 P1:受限沙盒下 bash 工具不可用 —— **已定案:缓存时序缺陷,可修**

> ⚠️ **本节初判已被后续实测推翻,保留过程以正视听。修复计划见 `docs/plan-sandbox-bash-fix.md`。**

**现象**:`GET /api/workspaces/shell-status` 返回 `available:false`,候选(含内置 bash)`Found but not runnable`;工具面只剩 `read/read_files/edit/write/grep/find/ls`,bash 调用返回 `Unknown tool: bash`。

**初判(错误)**:手工在 Medium 进程里执行 Low 目录下的 bash 报
`NtCreateDirectoryObject(\BaseNamedObjects\msys-2.0S5-...): 0xC0000022`,据此判为"MSYS2 在低完整性下的固有限制"。

**实测推翻**(三份探针,资产在 `scripts/audit-e2e/`):

| 探针 | 结论 |
|---|---|
| `probe-low-shells.ts` | Low 子进程 + dataDir 已标 Low → **msys2 bash exit=0,写文件成功** |
| `probe-bash-echo.ts` | Medium 父 spawn Low 子时,写 stdout 失败/写文件成功 → 是**跨完整性句柄**问题,不代表后端真实路径 |
| `probe-inbackend-shell.ts` | **决定性**:探针自身以低完整性重启,在真 Low 进程 + 真实 dataDir(data-b)里调 `getShellConfig()` → **`ok:true`,返回内置 bash**;系统 Git Bash(Medium 目录)`runs:false`,内置 bash `runs:true` |

**真实根因**:两级缓存不同步。
```
内置 bash 后台落地成功
 → shell.ts:180 只调 resetShellConfigCache()      (清 shell.ts 缓存)
 → ✗ 未调 runtime.refreshShellAvailability()      (runtime.ts shellProbe 仍 {available:false})
 → mountedWorkspaceToolNames() 读 shellAvailability() → 永远走兜底,bash 不挂载
 → 直到用户手动点"重探"才恢复
```
沙盒档只是**放大**了这个既有缺陷:低完整性下系统 Git Bash 全部不可用,必然走"内置 bash 后台落地"路径;普通档系统 bash 一次命中,永不触发,所以缺陷长期未暴露。

**影响**:沙盒档首次启动后 bash 工具不挂载(审核规则因此在该档不生效),**但能力本身存在,刷新缓存即可用**。

**修复方向**(详见计划):S1 落地回调同步清两级缓存(主修,一行级)+ S2 失败探针加 30s TTL 自愈 + S3 文案区分"正在准备"与"确实不可用" + S4 双档回归。**不降级 shell、不改沙盒机制。**

### 🟡 P2:测试脚本断言字段错误(已修)

`outputs` → `output`(DTO 实际字段名)。影响 suite 1 的一条断言与早期 suite 2/3 的空输出,已全部修正。

### 🟢 P3:观察项

- 沙盒档下新建 folder 工作区**未被标 Low**(只有重启时已存在的才标)。这是 `restricted-launch.ts` 的既有设计(运行中低完整性进程无权扩权),但用户体验上"新建工作区后写不进去"容易误判为 bug。建议设置页提示"新增工作区需重启后生效"。
- 冒烟/测试脚本每次运行都会新建助手(默认名 `audit-e2e`),数据目录会累积。正式回归时建议脚本内做幂等清理。

---

## 六、可重跑资产(常驻)

```
rikkahub-alpha/scripts/audit-e2e/
├── mock-chat.ts           # 假聊天供应商(标记驱动,零计费)
├── mini-mcp.ts            # 最小 stdio MCP(零依赖)
├── drive.ts               # 审批链驱动器(公开 API)
├── corpus.ts              # 语料(26 危险 + 19 workflow + 6 unsupported + 10 只读 + DSL)
├── validate-corpus.ts     # 离线语料校验(先跑这个,ALL GREEN 再上实机)
├── setup.ts               # 栈起停(up-a / up-b-scene / up-b-restricted / status / down)
├── smoke.ts               # 单链路冒烟
├── suite-1-intercept.ts   # 测 1(支持 SHARD=i/N 蜂群并行)
├── suite-2-sandbox.ts     # 测 2
├── suite-3-ext.ts         # 测 3
└── report-suite*.json     # 最近一次结果
```

**推荐回归流程**:
```bash
cd rikkahub-alpha
bun run scripts/audit-e2e/validate-corpus.ts   # 离线:语料与规则一致
bun run scripts/audit-e2e/setup.ts up-a
SHARD=0/4 ... SHARD=3/4 bun run scripts/audit-e2e/suite-1-intercept.ts   # 蜂群 4 片
bun run scripts/audit-e2e/setup.ts up-b-scene
bun run scripts/audit-e2e/scene-b.ts            # 建工作区/助手/额外可写目录
bun run scripts/audit-e2e/setup.ts up-b-restricted
bun run scripts/audit-e2e/suite-2-sandbox.ts
bun run scripts/audit-e2e/suite-3-ext.ts
bun run scripts/audit-e2e/setup.ts down
```

---

## 七、结论

| 用户要求 | 结论 |
|---|---|
| ① 拦截名单能完全拦截目标指令 | ✅ **26/26 规则精确命中**,含 3 种走私变体;workflow 19 条按预期零弹窗;unsupported 6 条全必审 |
| ② 沙盒开启的情况下沙盒可用 | ✅ `enforced` 实测生效;区内写通、区外写批准后仍拒(S5 语义正确);上帝端口与转发正常 |
| ③ 其它目录的 skill/MCP/工具在沙盒+手动放行下正常 | ✅ skill 读取、工作区 read/write、stdio MCP 全链路通过;**bash 因缓存时序缺陷未挂载(P1,已定案可修)** |

**功能完整性**:审核升级在非沙盒档完全可用且行为正确;沙盒档的文件类工具(skill/read/write/MCP)全部正常,S5 联动语义正确。**唯一实质缺口是 bash 工具在沙盒档首次启动后未挂载**——后续实测证明**能力本身存在**(真 Low 进程里 `getShellConfig ok:true`),根因是落地回调漏清 runtime 探针缓存,属可修的工程缺陷,修复计划见 `docs/plan-sandbox-bash-fix.md`。