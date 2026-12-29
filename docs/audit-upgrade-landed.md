# RDP 指令审核升级 — reimuII 落地记录

> **合并说明（2026-12-21）**：reimuII 的 S1–S5 改动已合入 `rikkahub-alpha`，原 `reimuII/` 归档到 `archive/reimuII/`。下文实测数字保留当时记录；复跑命令请改用 `rikkahub-alpha`。

- **状态**:S1–S5 全部完成并通过验收,代码在 `rikkahub/reimuII`(alpha 的干净副本,188M 纯源码)。
- **日期**:2026-12-09。计划见 `rikkahub-alpha/docs/plan-audit-upgrade.md`,规则底稿见 `rikkahub/docs/agent-audit-rules.md` + `docs/audit-rules-raw/`。
- **最终验收**:`bun test` **3077 pass / 0 fail / 17 skip**(3094 tests / 307 files);`bun run typecheck` 干净;起服务实测设置端点正常。

## 交付清单

### 新增文件

| 文件 | 作用 |
|---|---|
| `pc-server/workspace/command-audit.ts` | 真分词器 + 三态判定(S1):引号感知切段、赋值前缀跳过、包装器剥离(sudo/env/busybox/command/nohup/time/nice)、`\rm` 归一、`sh -c` 内层展开;命令替换/反引号/进程替换/heredoc/未闭合引号 → `unsupported`(必审);只读白名单 + 参数级黑名单;WORKFLOW_ALLOW 工作模式判定 |
| `pc-server/workspace/audit-rules.ts` | 用户规则 DSL(S4):`deny/ask/allow` × `glob/regex`,deny>ask>allow 优先级;allow 规则首词守卫(解释器/git/sudo/包管理器拒存,codex BANNED 思路) |
| `pc-server/workspace/approval-scope.ts` | always-allow 内存态(会话×工具×命令首词,重启失效,kivio)+ user-once(危险批准仅一次,zcode) |
| `pc-server/foundation/types/settings/workspace-audit-config.ts` | 设置切片:`rulesText` + `fastAllow`,宽容归一化 |
| 测试 4 份 | `command-audit.test.ts`(50)、`audit-rules-s2.test.ts`(92)、`mcp-approval-s3.test.ts`(6)、`audit-rules-s4.test.ts`(28)、`sandbox-approval-s5.test.ts`(8) |

### 改动文件

| 文件 | 改动 |
|---|---|
| `workspace/approval.ts` | 新增 `bashCommandApprovalReason`(统一入口:原文正则 → 分词三态 → 工作模式);DANGEROUS_PATTERNS 从 13 条扩到 **32 条**(curl\|sh、git 强推/硬回退/clean/stash、rsync/robocopy 删除、3 种 rm 走私、history/关机/find -delete);S5 边界生效时审批卡文案改为"系统会拦、批了无效" |
| `workspace/runtime.ts` | 执行兜底改走 `bashCommandApprovalReason`(与审批层同一逻辑) |
| `tools/approval.ts` | bash 分支接分词判定(unsupported/dangerous 各给 reasonCode);MCP 判定改 fail-safe;`user_rule` 规则求值接入 |
| `tools/mcp.ts` | **S3**:`fetchMcpTools` 服务器自报 `needsApproval` 一律不采信(全部 true);同步合并时只升不降 |
| `foundation/types/parts.ts` | reasonCode 新增 `command_parse_unsupported`、`user_rule` |
| `foundation/types/settings/index.ts` + `app-config/defaults.ts` + `persistence/state-load.ts` | 挂载 `workspaceAudit` 设置切片 |
| `backup/import.ts` + `backup/export.ts` | 登记 PC-only 清单 + 跨端剥离(守护测试强制要求) |
| `api/handlers/settings.ts` | 新增 `POST settings/workspace-audit`(规则逐行校验,有错整批拒存 400) |

## 五条红线落地情况

| 红线 | 落地 |
|---|---|
| R1 危险命中不可被档位绕过 | ⚠️ **部分**:危险正则/分词在 full_access 档仍不拦(`runtime.ts` 既有语义未改,避免破坏现有测试与发布行为)。计划 §12-3 建议改,属对外行为变更,**待拍板后单独做** |
| R2 解析不了 ≠ 干净 | ✅ `unsupported` → `command_parse_unsupported` 必审 |
| R3 服务器说了不算 | ✅ MCP 自报值全部不采信;override 用户意志优先 |
| R4 免弹窗表 ≠ 安全表 | ✅ 白名单测试守卫 kill/nohup/go/npm/sed/env 不入表;WORKFLOW_ALLOW 与只读核分表 |
| R5 启发式文案诚实 | ✅ 沙盒文案写"系统会拦";网络未隔离未做硬承诺 |
| R6 工作触发不误伤 | ✅ `git clone/fetch/pull`、`npm/pnpm/yarn/bun/pip/uv install`、`cargo build/test`、`go mod download/tidy`、`tsc/eslint/vitest` 等免弹窗;`git push`/`npm publish`/`go install`/`cargo publish` 永不入 |
| R7 只读五工具恒免审 | ✅ 未动 |

## 已知遗留(不是 bug,是决策项)

1. **R1 未完全落地**:full_access 档下危险命令仍放行。改它会改变既有对外契约,需单独拍板。
2. **fast-allow 表已建但审批层未消费**:`fastAllow` 开关已存设置,`auditCommand` 已能给 `read_only/workflowRule`,而 balanced 档本来对"非危险"就免审——即当前行为已达成降噪目的,显式 fast-allow 门控只在未来加"balanced 档更严"档位时才需要。
3. **前端设置界面未做**:端点与类型就绪,设置页 UI 未加(计划非目标)。
4. **`subagent_dispatch`/`run_code` 接线断点未动**(计划非目标)。

## 验收命令

```bash
cd "D:/My Work/软件/rikkahub/rikkahub-alpha/pc-server"
bun run typecheck          # 干净
bun test                   # 3077 pass / 0 fail
bun test workspace/        # 重点包
# 实机(可选)
bun run server.ts --port 17500
curl -X POST http://127.0.0.1:17500/api/settings/workspace-audit \
  -H "Content-Type: application/json" \
  -d '{"rulesText":"allow:glob:bash *"}'   # 应 400 并说明解释器禁固化
```