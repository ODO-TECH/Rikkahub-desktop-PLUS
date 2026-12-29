# RDP 指令审核机制升级:开发计划与流程规范

## 0. 状态 / 范围

- **状态**:S1–S5 已全部落地并于 2026-12-21 合入 `rikkahub-alpha`（落地记录见 `docs/audit-upgrade-landed.md`、`docs/audit-e2e-report.md`、`docs/sandbox-bash-fix-landed.md`）；本计划保留为方案与验收依据。
- **范围**:只动 `rikkahub-alpha` 的 `pc-server/` 审批与沙盒层 + 最小设置面;不动聊天 UI 大结构、不动 Tauri 壳、不做 macOS。
- **底稿**:规则原文一律从 `audit-rules-raw/` 查表粘贴,**不重新 grep 各家源码**;横向结论见 `agent-audit-rules.md` §3–§10。

## 1. 结论 + 红线

**结论**:RDP 已有三档审批 + 13 条危险正则 + 两段式判定 + Win/Linux 沙盒,升级是"加深",按五个分期做:

1. **S1 真分词 + 三态判定**(l3hub 思路,纯 TS 重写)——所有后续分期的地基。
2. **S2 规则扩充 + fast-allow**(codex/minimax/l3hub 数据表合并)——效率与灵活度的主战场。
3. **S3 MCP 审批不可削弱**(kivio 机制)——堵服务器自报字段的真实漏洞。
4. **S4 用户规则 DSL + 审批作用域**(claude code 体系精髓 + codex 防固化 + zcode user-once)。
5. **S5 沙盒×审核联动**(codex 思路:边界实测决定审批宽严,失败关闭)。

**红线**:

- **R1 危险命中不可被档位绕过**:DANGEROUS/硬断规则在 `full_access` 下仍强制审批(l3hub §3.3 原则),只给一次性豁免按钮,不给"永久放行危险命令"。
- **R2 解析不了 ≠ 干净**:分词/结构判定返回 `unsupported` 时必须走审批,禁止伪造 `notMatched` 放行(zcode 三态)。
- **R3 服务器说了不算**:MCP 工具自报的 `needsApproval`/`annotations` 一律不得降低审批要求(kivio `tool_runtime.rs:512` 原则)。
- **R4 免弹窗表 ≠ 安全表**:fast-allow 白名单只收"分词+参数黑名单复核后仍只读"的命令;kill/nohup/go build/裸 env 永不入表(opencode 教训)。
- **R5 启发式文案诚实**:审批卡与设置说明写明"命令启发式拦截,非系统沙箱";沙盒网络隔离给不出硬保证就不做(见 §6)。
- **R6 工作触发不误伤**:仓库拉取/依赖安装/构建测试类命令在 balanced 档默认不弹窗(用户明确要求,见 S2 工作模式规则)。
- **R7 只读五工具恒免审的现状保留**(read/read_files/grep/find/ls),升级不给它们加审批。

## 2. 现状证据(全部已逐行核实)

| 事实 | 位置 |
|---|---|
| 三档 `confirm_each/balanced/full_access`;只读 5 工具恒免审 | `pc-server/workspace/approval.ts:25-41` |
| 13 条 `DANGEROUS_PATTERNS` 三元组 (id, RegExp, reason) + `findDangerousCommandRule` | `workspace/approval.ts:151-186` |
| 终局判定:balanced 下 bash 只查 13 正则,写工具查越界 | `workspace/approval.ts:119-144` |
| 执行兜底:`full_access` 与 `userApproved` 均放行危险命令 | `workspace/runtime.ts:481-491` |
| 五态审批机 + reasonCode 白名单(含 `ruleId` 字段,已预留) | `foundation/types/parts.ts:19-38` |
| MCP 审批 = 助手 override > **服务器自报 `tool.needsApproval`** | `tools/approval.ts:193-201`、`tools/mcp.ts:279` |
| MCP 同步:已有工具保留旧偏好,**新工具直接采信服务器自报值** | `tools/mcp.ts:288-305` |
| 全仓无 `readOnlyHint`/`annotations` 消费、无 always-allow 持久化 | grep 确证(基线 §1.6) |
| bash 语义神圣:Windows 只找 Git Bash,绝不 PowerShell 兜底 | `workspace/tools/shell.ts:1-16` |
| bash 工具本体无命令安全检查,全靠 approval 层 + 执行守卫 | `workspace/tools/bash.ts`(基线 §2.3) |
| 沙盒档位 off/restricted/full;探针实测 enforced 才算边界 | `workspace/sandbox.ts:27,97-102,320-322` |
| 网络全平台 `not_configured`,应用不装出站策略 | `sandbox.ts:48,303` |
| Win 低完整性免提权 + Job 资源限制;Linux landlock+seccomp 启动器 | `low-integrity.ts`、`windows-job.ts`、`sandbox/linux/launcher.c:197-256` |
| `dev-workflow.md §7` 已有 MCP 审批目标提案(只看档位+会话级总是允许),标注"未实现" | `docs/dev-workflow.md:59` |
| 接线断点:`subagent_dispatch` 生产无 runner;run_code 未注册 | 基线 §4.3/§5.4(本计划不修,见非目标) |

## 3. 采纳 / 拒绝表

| 来源机制 | 采纳 | 拒绝/改造 | 理由 |
|---|---|---|---|
| l3hub 真分词器(切 `; \| &&` 换行、赋值前缀跳过、拒命令替换/重定向) | ✅ 思路全收,TS 重写 | ❌ Kotlin 实现、PRoot/seccomp、安卓三态 UI | 桌面 Git Bash 语义一致,分词方案平台无关 |
| l3hub 参数级黑名单(find -delete/-exec、rg --pre、sort -o、git 全局参数) | ✅ verbatim 搬 | — | 白名单复核的关键,防"只读命令写形态" |
| l3hub DANGEROUS 不走分词直接匹配原文 + AUTO 档拦不住 | ✅ 双保险原则(R1) | — | 纵深防御,正则与分词互为兜底 |
| l3hub glob:/regex: 拦截 DSL | ✅ 语法收进 S4 | ❌ 每工作区数据库列(Room 迁移那套) | RDP 用 settings JSON,不升库 |
| kivio MCP 自报不削弱审批 | ✅ R3 | ❌ 其子串 denylist(8 串太弱) | RDP 已有 13 正则,只补机制不抄弱表 |
| kivio always-allow 内存态(对话×工具、重启失效) | ✅ S4 作用域设计 | — | 比持久化安全;RDP 现在根本没有"总是允许",新增即按此设计 |
| claude code allow/deny/ask 三类 + deny>ask>allow 优先级 | ✅ S4 规则体系骨架 | ❌ tree-sitter AST 全量(二期再议) | 精髓是优先级与规则来源分层,不是解析器 |
| claude code 命令替换阻断(12 正则,二手来源) | ✅ 思路:替换/进程替换出现即禁 fast-allow | ⚠️ 正则按二手标注复核后再抄 | 素材无 cli.js,落地前用本地分析文档核对 |
| codex `BANNED_PREFIX_SUGGESTIONS` 88 条 | ✅ S4:禁止固化解释器/git/sudo 为 allow | — | 比命令黑名单更值钱的机制 |
| codex execpolicy allow/prompt/forbidden | ✅ forbidden 语义(连问都不给)并入 deny | ❌ Starlark DSL 引擎 | 用 glob/regex 两型足够,不引解析器依赖 |
| codex 沙盒×审批联动(边界实测→宽严) | ✅ S5 核心思路 | ❌ seatbelt profile、Windows 原生沙盒重写 | RDP 已有低完整性+Job,联动即可 |
| codex/minimax 只读白名单(25/127 词) | ✅ 取交集核 ~45 词(agent-audit-rules §4.2) | ❌ opencode 57 前缀表 | 含 kill/go build,免弹窗表非安全表(R4) |
| minimax rm 走私检测(busybox/env/`\rm`) | ✅ verbatim 搬 | — | L3Hub 正则表恰好漏这类绕过 |
| minimax 15 步流水线 | ✅ 简化为 7 步(§5 模型) | ❌ 慢命令 deny/secret-read 等 RDP 无对应面的步骤 | 保效率,不搬无落点的步骤 |
| zcode matcher 三态 + user-once | ✅ R2 + S4 | — | 13 条 safety.bash.* ruleId 表并入 S2 |
| zcode git/rsync/robocopy/find-delete 规则 | ✅ S2 扩充 | ⚠️ 无 AST 时用正则近似,标注局限 | dry-run 豁免第一版不做,宁可多问 |
| omp CRITICAL_RM 超级正则(引号/转义/保护目标表) | ⚠️ 二期候选 | 一期不搬 | 复杂度高,先上 l3hub+minimax 组合,验收后再评估 |
| pi 钩子 block 协议 | ❌ | — | RDP 无 hook 面,不为此新建 |

## 4. 判定模型(统一后的七步流水线)

新模块 `pc-server/workspace/command-audit.ts`(纯函数,无 IO),入口 `auditCommand(command, ctx) → AuditVerdict`:

```
AuditVerdict = {
  kind: "allow" | "ask" | "deny";
  ruleId?: string;            // 落审批卡,复用 parts.ts 已有字段
  reasonCode: ToolApprovalReasonCode;   // 复用现有枚举,新增见下
  segments: Segment[];        // 分词结果,供审批卡展示"哪一段危险"
  parse: "ok" | "unsupported";
}
```

七步(顺序即优先级,minimax 骨架简化):

1. **用户 deny 规则**(S4 后生效)→ deny,forbidden 语义。
2. **用户 ask 规则** → ask(即使 full_access,R1)。
3. **DANGEROUS 原文正则**(现有 13 条 + S2 扩充,**不走分词直接匹配**,l3hub 双保险)→ ask + ruleId;full_access 也拦(R1,改 `runtime.ts:481` 的放行条件)。
4. **真分词**:切 `; | && || 换行`,跳过 `VAR=x` 赋值前缀(l3hub §2.8);遇 `$(`、反引号、`<(`、`>(`、未知重定向形态 → `parse:"unsupported"` → ask(R2)。每段取 argv,包装器剥离(`sudo/env/busybox/command/\rm` 递归一层,超限 unsupported)。
5. **段级判定**:任一段命中参数黑名单/危险 argv → ask;全部段 ∈ fast-allow 白名单且过参数复核 → allow(R4)。
6. **写目标门**(现有 `outside_workspace_write` 逻辑保留)→ ask。
7. **preset 兜底**:confirm_each → ask;balanced → 写类 allow(经 1-6);full_access → allow(但 1-3 已拦截的除外)。

reasonCode 枚举新增两个:`command_parse_unsupported`、`user_rule`(其余复用)。`observeWorkspaceApproval` 观察点同步带上 segments 摘要(去路径化,沿用 reasonSummary 约定)。

**fast-allow 白名单**(S2,交集核 ~45 词,全表见 agent-audit-rules §4.2):ls/cat/head/tail/wc/grep 族/rg/find/tree/file/stat/du/df/pwd/echo/printf/basename/dirname/realpath/readlink/sort/uniq/cut/tr/jq/which/type/date/whoami/hostname/uname/nl/less/more/diff + git 只读子命令 16 个。**复核黑名单**:find `-delete/-exec/-execdir/-ok`、rg `--pre/--hostname-bin`、sort `-o`、git 全局 `--output/--exec-path/--paginate`、sed 一律不入表。

**工作模式规则(R6,用户点名要改的)**:balanced 档下,以下首词/形态**默认免弹窗**且不受"写类需审"兜底影响——`git clone/fetch/pull`(拉仓库分析)、`npm/pnpm/bun/yarn install|ci`、`pip/uv install`(依赖)、`go mod download`、`cargo fetch`、`git status/log/diff/show`。实现为 fast-allow 表的第二分区 `WORKFLOW_ALLOW`,与只读核分开维护;`git push`、`npm publish`、`rm` 族**永不入此区**。full_access 本就放行,confirm_each 仍逐个问(用户显式选择最严档时尊重之)。

## 5. 分期 + 验收命令

> 测试纪律沿用 `dev-workflow.md §6` 与 windows-test-flakes 记忆:**判回归只看新增失败名**;纯函数单测不依赖环境,必须全绿。所有新测试放 `pc-server/workspace/*.test.ts` 同目录惯例。

### S1 真分词 + 三态(地基,先行)

- 文件:新增 `workspace/command-audit.ts`(分词器 + AuditVerdict + 七步骨架,白名单/DSL 留空实现);`workspace/approval.ts` 的 bash 分支改调 `auditCommand`;`runtime.ts:481` 兜底改走同一入口(三处判定收敛为一处逻辑,l3hub"判定位置收敛"原则)。
- 分词器要求:引号感知(单/双引号内不切分)、`; | && ||` 与换行切段、赋值前缀跳过、命令替换/进程替换/未知重定向 → unsupported。**不追求完整 bash 语法**,覆盖不了就 unsupported,绝不猜。
- 测试:`command-audit.test.ts` ≥40 用例:多空格 rm(`rm  -rf /` 必中)、引号内分号不切、`$(...)` → unsupported、`FOO=bar ls` → allow、`sudo rm` 剥壳后判、`a && b` 任一段危险整体 ask、空串/纯空白边界。
- 验收:`cd pc-server && bun test workspace/command-audit.test.ts workspace/approval*.test.ts`(现有审批测试不回归);全量 `bun test` 对照基线失败名单。
- **门槛:S1 不绿不进 S2。**

### S2 规则扩充 + fast-allow + 工作模式

- DANGEROUS_PATTERNS 增补 13 条(agent-audit-rules §9.1 verbatim TS 版:curl_pipe_sh/git_push_force/git_reset_hard/git_clean_force/git_stash_clear/rsync_delete/robocopy_mir/history_clear/三条 rm 走私/shutdown/chmod_root 合并);Kotlin `${'$'}` 转义落地写 `\$HOME`。
- fast-allow 只读核 + WORKFLOW_ALLOW 分区(§4);参数黑名单复核表。
- zcode ruleId 命名并入:`safety.bash.*` 前缀统一新旧规则 id(旧 13 条 id 保留别名映射,审批卡与导出兼容)。
- 测试:每条新正则 ≥3 用例(命中/近似不命中/绕过变体);fast-allow 每词 ≥1 正例 + 参数黑名单反例(`find . -delete` 必 ask);WORKFLOW_ALLOW:`git clone <url>` allow、`git push` 仍 ask、`npm install && rm -rf /` 整体 ask(分段判定)。
- 验收:`bun test workspace/`;**效率验收**:balanced 档跑一组 20 条日常命令(拉仓库/装依赖/grep/构建),统计弹窗数,目标 ≤2(只有真危险/越界才弹)。
- 门槛:误放行用例(白名单词带写参数)零容忍。

### S3 MCP 审批不可削弱(kivio)

- `tools/mcp.ts:279`:服务器自报 `needsApproval:false` **不再直接采信**——新工具默认 `needsApproval:true`(fail-safe,首次同步宁可多问);用户/助手显式设过的 override 优先且同步不覆盖(现有 prefs 合并保留,补"服务器值只能升不能降"断言)。
- `tools/approval.ts:193`:effective 判定改为 `override ?? max(serverFlag, defaultTrue)`;将来若消费 MCP 标准 `annotations.readOnlyHint`,**只可用于 UI 展示,不得进审批判定**(R3,注释写明 kivio 出处)。
- 测试:`mcp-approval.test.ts`:服务器报 false → 仍 pending;用户 override false → 放行(用户意志优先);同步后已设 true 的工具不被服务器 false 冲掉;新工具默认 true。
- 验收:`bun test tools/`;内置 MCP(fetch/萌娘百科)回归——它们走 `mcp-builtin.ts`,确认默认值变化不破坏装载播种(记忆:装载播种不可删)。
- 注意:此分期**改变既有 MCP 默认审批行为**(新工具从"服务器说了算"变"默认需批"),属对外契约变化,发布说明须列条目。

### S4 用户规则 DSL + 审批作用域(claude code 精髓)

- 规则存储:settings JSON 新增 `workspaceAuditRules`(全局)+ 工作区级覆盖;**不升数据库**(settings 保 JSON 的既有架构)。每行一条:`deny:glob:...` / `ask:regex:...` / `allow:glob:...`,语法对齐 l3hub(glob 整段+分段双查、`#` 注释、大小写不敏感)与 claude code 三类优先级 **deny > ask > allow**。
- **allow 规则防固化**(codex):BANNED_PREFIX 思路——allow 规则的目标首词 ∈ 解释器/bash/sh/python/node/git/sudo/包管理器集合时**拒绝保存**并提示;危险命中项(R1)永远不可被 allow 规则覆盖。
- **会话级"总是允许"**(kivio + dev-workflow §7 提案落地):内存态 Map,键 `<conversationId>:<来源>:<工具名>`,重启失效;bash 的 always-allow 键细化到 **ruleId 未命中 + 首词**粒度(批过 `git clone` 不等于批过一切 bash);**危险命中后的批准 = user-once**(zcode),不进 always-allow。
- 设置端点:`api/handlers/settings.ts` 增 CRUD + 语法校验(错误规则拒保存,l3hub 原则);前端最小面:工作区详情加规则文本域(卡内折叠区,不新建导航页)。
- 测试:优先级矩阵(deny 压 allow、ask 压 allow、危险正则压用户 allow)、BANNED 首词拒存、always-allow 重启失效(mock 内存)、user-once 不入库。
- 验收:`bun test`;设置导入导出回归(新字段进 backupScope 的 settings.json,旧备份无字段按空处理)。

### S5 沙盒×审核联动(codex 思路)

- 核心:**边界实测决定审批宽严**。`sandboxBoundaryActive()`(sandbox.ts:320)为 true 时,`outside_workspace_write` 从"必审"降为"提示+放行"(内核已挡住区外写,审批不再重复问);为 false 时维持必审。这就是 codex"沙盒在,审批松;沙盒不在,审批严"的桌面版。
- **失败关闭**(l3hub 原则):restricted 档声明了但探针实测 `measured !== "enforced"` → 不静默降级,审批层按"无边界"从严 + 设置页显示实测状态(现有探针语义保留,只把结果接进审批决策)。
- 网络隔离:**本期不做硬隔离**(R5)。Windows 低完整性不限制出站,给不出"断网"硬保证;只在审批卡对 `curl|wget` 外联形态保留现有正则拦截,设置说明写明"网络未隔离"。codex seatbelt/PRoot seccomp 均平台不符,拒绝移植(§3 表)。
- 测试:mock `sandboxBoundaryActive` 两态 × 区外写 → 宽严矩阵;探针失败 → 从严不降级。
- 验收:`bun test workspace/`;**实机**:Windows 受限档开关切换后,区外写审批行为变化符合矩阵(用户亲手验收,ADB/安装类红线不涉及)。

## 6. 硬保证 vs 只能降险

| 层 | 能打包票 | 只能降险 |
|---|---|---|
| 分词+正则(S1/S2) | 纯函数单测全覆盖;unsupported 必问(R2)可保证 | 挡不住新造绕过(编码/别名/脚本文件);审批卡文案必须写"启发式,非沙箱"(R5) |
| MCP(R3) | 服务器自报值永不降低审批,代码断言+测试锁死 | 用户自己设 override false 是用户意志,不拦 |
| DSL(S4) | deny>ask>allow 优先级、BANNED 拒存可单测保证 | glob/regex 是文本匹配,引号/`$()` 内的命令可能漏(l3hub 同款局限,文案注明) |
| 沙盒(S5) | 探针实测 enforced 才给宽审批;失败关闭不静默 | Win 低完整性挡不住同完整性级写入;网络全平台未隔离,**不承诺断网** |

## 7. 流程规范(并入 dev-workflow.md §7 修订)

本计划落地后,`dev-workflow.md §7` 的"目标提案"段替换为以下生效规范:

1. **单一判定入口**:命令安全判定只允许 `command-audit.ts` 一处;approval 建卡、终局、执行兜底三处都调它,禁止再散落正则(现状三处共用 DANGEROUS_PATTERNS 的收敛版)。
2. **新增危险规则的流程**:先加测试(命中/绕过/近似不命中三例)→ 再加正则 → ruleId 用 `safety.bash.*` 命名 → 审批卡 reason 去路径化。**禁止无测试的规则入库**。
3. **白名单变更纪律**:fast-allow 只收只读核;任何"为方便"想加 kill/env/go 类词的 PR 一律拒(R4);WORKFLOW_ALLOW 分区单独评审,加入需给"无副作用或副作用可逆"论证。
4. **MCP 接入纪律**:第三方服务器自报审批字段只升不降(R3);内置 MCP 播种工具的 needsApproval 显式写死,不随服务器同步漂移。
5. **审批持久化纪律**:危险命中批准 = user-once;always-allow 仅内存态、对话×工具粒度;解释器前缀禁固化(codex BANNED)。
6. **沙盒联动纪律**:审批宽严必须读实测探针,不得读"声明档位";探针失败一律从严。
7. **测试与回归**:沿用 §6;判回归只看新增失败名;S1–S5 每期门槛不过不进下一期。
8. **发布说明**:S3(MCP 默认审批变化)与 S5(区外写宽严变化)属对外行为变更,发布说明必须列条目;其余为降噪增强。

## 8. 非目标

- 不修 `subagent_dispatch`/`run_code` 接线断点(另案拍板,见 agent-audit-rules §12-4);本计划的审批逻辑对 kernel 原生 subagent 路径同样生效(子内部工具调用走同一 approval 层)。
- 不做 tree-sitter/AST 解析(omp/cc 路线),二期再评估;一期 unsupported 兜底足够。
- 不做网络硬隔离、不做 macOS、不动聊天 UI 大结构、不升数据库 schema。
- 不搬 kivio 子串 denylist、opencode 免弹窗表、pi hook 协议(§3 拒绝表)。

## 9. 待定决策(每项带默认值,「按计划开发」即全量放行)

| # | 决策 | 默认值 |
|---|---|---|
| 1 | fast-allow 默认开关 | **默认开**(balanced 降噪);confirm_each 不受影响 |
| 2 | 规则 DSL 作用域 | **全局 + 工作区覆盖**两层,settings JSON 存储 |
| 3 | full_access 下危险命令 | **仍强制审批**(R1),一次性豁免按钮 |
| 4 | MCP 新工具默认 | **needsApproval:true**(fail-safe);内置播种工具显式写死 |
| 5 | WORKFLOW_ALLOW 是否含 `pip/uv install` | **含**(用户科研装包日常);`npm publish`/`git push` 永不含 |
| 6 | S5 区外写在边界实测 enforced 时 | **降为提示+放行**;探针失败维持必审 |
