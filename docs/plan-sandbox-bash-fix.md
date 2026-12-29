# 沙盒档 bash 不可用(P1)修复:开发计划与流程规范

## 0. 状态 / 范围

- **状态**:S1–S4 已完成并于 2026-12-21 随 reimuII 合入 `rikkahub-alpha`（落地记录见 `docs/sandbox-bash-fix-landed.md`）。
- **范围**:只动 `reimuII` 的 `pc-server/workspace/` shell 探测链 + 最小文案;不动审核规则、不动沙盒机制、不动 UI 大结构。
- **依据**:`docs/audit-e2e-report.md` P1 节 + 本计划 §2 的三份探针实测。

---

## 1. 结论 + 红线

### 结论(推翻初判)

**沙盒档下 bash 完全可用**。实测证明:在真·低完整性进程 + 真实 dataDir 下,`getShellConfig()` **成功返回内置 bash**(`ok:true`)。

真正的缺陷是**两级缓存不同步**:

```
内置 bash 后台落地成功
  → shell.ts:180 只调 resetShellConfigCache()   ← 清了 shell.ts 的 verifiedConfigCache
  → ✗ 没调 runtime.refreshShellAvailability()   ← runtime.ts 的 shellProbe 仍是 {available:false}
  → mountedWorkspaceToolNames() 读 shellAvailability() → 永远走兜底分支
  → bash 工具不挂载,直到用户手动点"重探"
```

沙盒档只是**放大**了这个既有缺陷:低完整性下系统 Git Bash(Medium 目录)全部 `runs:false`,必然走到"内置 bash 后台落地"这条路径;而普通档系统 bash 一次就命中,永不触发该路径,所以缺陷一直没暴露。

### 红线

- **R1 不改沙盒机制**:低完整性方案本身正确(区外写实测被拒),不动 `low-integrity.ts` / `restricted-launch.ts` 的权限模型。
- **R2 不降级 shell 语义**:`shell.ts` 头注的"bash 语义神圣,绝不做 PowerShell 兜底"是既有拍板,本次不推翻。修复后沙盒档用的仍是真 bash。
- **R3 缓存失效必须双向**:任何清 shell 缓存的路径都要同步清 runtime 探针,反之亦然。这是本次的核心不变量。
- **R4 探测失败不得静默永久化**:失败缓存必须有自愈路径(落地回调 / TTL / 显式重探三选一以上)。
- **R5 文案诚实**:探测失败的提示要区分"正在后台准备"与"本机确实没有可用 bash",不能一律说"稍等就好"。

---

## 2. 现状证据(全部实测,非推断)

### 2.1 三份探针(资产已落 `scripts/audit-e2e/`)

| 探针 | 结论 |
|---|---|
| `probe-low-shells.ts` | Low 子进程 + dataDir 已标 Low:**msys2 bash exit=0 写文件成功**、powershell exit=0、cmd exit=1(参数引用问题,与本议题无关) |
| `probe-bash-echo.ts` | Medium 父 spawn Low 子:纯 `echo`(写 stdout)exit=1,`echo > 文件` exit=0 → **跨完整性句柄不可写**,但这不代表后端真实情况 |
| `probe-inbackend-shell.ts` | **决定性**:把探针自身以低完整性重启,在真 Low 进程里调 `getShellConfig()`:<br>· dataDir=probe-backend(无内置 bash)→ `ok:false`,内置 `runs:true` 但系统 Git `runs:false`<br>· **dataDir=data-b(有内置 bash)→ `ok:true`,返回内置 bash 路径** |

### 2.2 代码位置

| 事实 | 位置 |
|---|---|
| 落地成功回调只清 shell 缓存 | `workspace/tools/shell.ts:179-181` |
| runtime 探针是进程级缓存,失败也缓存 | `workspace/runtime.ts:87-101`(`shellProbe`) |
| 清两级缓存的正确函数已存在 | `workspace/runtime.ts:105-108`(`refreshShellAvailability`) |
| 工具挂载读 runtime 探针 | `workspace/runtime.ts:207-212`(`mountedWorkspaceToolNames`) |
| 谁调 refresh:只有 HTTP 重探端点与 shellPath 设置 | `api/handlers/workspaces.ts:72`、`api/handlers/settings.ts:26` |
| 内置 bash 同步快路径(落地后即可命中) | `workspace/tools/embedded-bash.ts:47-51` |
| 前端提示组件(文案在此) | `web-ui/app/components/workspace/workspace-shell-notice.tsx:12-18` |
| 状态载荷 | `api/handlers/workspaces.ts:17-20`(`shellStatusPayload`) |

---

## 3. 采纳 / 拒绝表

| 方案 | 采纳 | 理由 |
|---|---|---|
| **落地回调同步清 runtime 探针**(一行级修复) | ✅ 主修 | 直击根因,零风险,复用现成 `refreshShellAvailability` |
| **失败探针加自愈**(落地就绪 / 短 TTL 二选一) | ✅ 兜底 | 防"落地回调之外的路径"再次留下永久失败态(R4) |
| **探测结果带上"内置 bash 是否就绪"字段** | ✅ | 让文案能说实话(R5),前端不必猜 |
| 沙盒档降级 cmd/powershell | ❌ | 实测 bash 可用,降级是错误方向;且违反 R2 既有拍板 |
| 改沙盒机制(独立受限进程) | ❌ | 根因不在沙盒;工程量大且违反 R1 |
| 接受"只读+文件工具"定位 | ❌ | 能力本就存在,没必要自废 |
| 给 Low 进程接管 stdout 管道 | ❌ 本期 | 后端自身 spawn 的子进程管道由 Low 父创建,本就正常;跨完整性句柄问题只影响外部探针,不影响产品路径 |

---

## 4. 分期 + 验收

### S1 主修:落地回调同步两级缓存

**改动**:`workspace/tools/shell.ts:179-181`

```ts
void ensureEmbeddedBash()
  .then(() => {
    resetShellConfigCache();
    // 落地成功必须同时清 runtime 的 shellProbe——否则 mountedWorkspaceToolNames
    // 仍读到旧的 {available:false},bash 工具永不挂载(沙盒档必然走这条路径)。
    // 惰性 require 破循环依赖(runtime → shell → runtime),与上方 embedded-bash 同款。
    const { refreshShellAvailability } = require("../runtime") as typeof import("../runtime");
    refreshShellAvailability();
  })
  .catch(() => { /* 落地失败已上报;保持抛错兜底 */ });
```

**测试**(`workspace/shell-landing.test.ts`,新增):
- mock `ensureEmbeddedBash` resolve → 断言 `refreshShellAvailability` 被调用(用 spy 或注入式回调,避免真起进程);
- mock reject → 断言不清缓存、不抛到调用方;
- 回归:`mountedWorkspaceToolNames()` 在探针刷新后含 `bash`。

**验收**:`bun test workspace/` 全绿;**实机**:restricted 实例首次启动后**不点重探**,`GET /api/workspaces/shell-status` 应在内置 bash 落地后自动变 `available:true`。

### S2 兜底:失败探针自愈

**改动**:`workspace/runtime.ts:87-101`

给 `shellProbe` 的**失败态**加一个短 TTL(建议 30s,常量导出便于测试),成功态仍永久缓存(成功不会退化,除非用户改 shellPath,那条路径已显式 refresh)。

```ts
let shellProbe: { available: boolean; error?: string; at: number } | null = null;
const SHELL_PROBE_FAILURE_TTL_MS = 30_000;
// 失败态过期即重探:内置 bash 落地/用户装 Git 都不必等手动点重探。
if (shellProbe && !shellProbe.available && Date.now() - shellProbe.at > TTL) shellProbe = null;
```

**测试**:fake timer 推进 → 失败态过期重探、成功态不过期;`refreshShellAvailability` 仍立即清。

**验收**:`bun test workspace/`;实机:restricted 启动后静置 30s,不点任何按钮,shell-status 自动转好。

### S3 文案诚实化

**改动**:
- `shellStatusPayload` 增字段 `embeddedReady: boolean`(读 `embeddedBashAvailableSync() !== null`)与 `pendingEmbedded: boolean`(落地锁在跑);
- `workspace-shell-notice.tsx`:内置未就绪时说"正在准备内置终端(通常几秒)";已就绪但探测仍失败时说"内置终端已就绪但无法启动,请检查杀软/权限或指定自有 bash 路径"——**不再一律说"稍等"**;
- 沙盒档下额外一句:"受限沙盒使用内置终端(系统 Git Bash 在低完整性下不可用)"。

**测试**:payload 字段单测;前端仅文案,按既有 i18n 流程加 key(`tools/i18n`)。

**验收**:`bun test`;手工看两种状态的文案正确。

### S4 回归验收(复用 e2e 资产)

1. `bun run scripts/audit-e2e/validate-corpus.ts` → ALL GREEN
2. `setup.ts up-a` → `suite-1-intercept.ts`(SHARD 0..3 并行)→ 拦截名单仍全绿
3. `setup.ts up-b-scene` → `scene-b.ts` → `up-b-restricted`
4. **新增断言**(改 `suite-2-sandbox.ts`):restricted 启动后轮询 shell-status ≤60s 应变 `available:true`;`mountedTools` 含 `bash`
5. **恢复 `suite-3-ext.ts` 的 ③**(去掉 SKIP):bash 在 Low 工作区写文件应成功
6. `suite-2` / `suite-3` 全绿 → `setup.ts down` → `bun test` 全量

**通过标准**:测 2 由 7/7 变 **8/8**(新增 bash 可用断言);测 3 由 7/7(含 SKIP)变 **7/7 全实测**;全量单测无回归。

---

## 5. 硬保证 vs 只能降险

| 层 | 能打包票 | 只能降险 |
|---|---|---|
| S1 回调 | 单测锁死"落地成功必清两级缓存" | 若未来新增第三条缓存,仍需人工同步(R3 写进流程规范) |
| S2 TTL | 失败态必然在 30s 内重探 | 30s 内用户仍可能看到旧状态(可接受,文案已说明) |
| 沙盒下 bash | 实测 `getShellConfig ok:true` + 工具挂载 | 杀软删 exe、用户手动撤 Low 标签等外部因素仍会失败(有 `existsSync`+非空校验兜底) |

---

## 6. 流程规范(并入 `docs/dev-workflow.md`)

新增一节 **「shell 探测与缓存」**:

1. **单一失效入口**:清 shell 可用性缓存一律走 `runtime.refreshShellAvailability()`(它内部已连带清 `shell.ts` 的 `verifiedConfigCache`)。**禁止**只调 `resetShellConfigCache()` 就认为可用性已刷新。
2. **新增缓存必须登记**:任何影响 `mountedWorkspaceToolNames()` 的新缓存,必须在本节登记其失效路径,并加一条"落地/变更后自动刷新"的测试。
3. **失败态不得永久缓存**:探测类缓存的失败结果必须带 TTL 或事件驱动的自愈,成功态可永久缓存。
4. **沙盒相关改动必须双档验收**:任何动 shell/工具面的改动,验收必须同时跑普通档与 restricted 档(e2e 资产已具备),不能只测普通档——本次缺陷正是只在 restricted 下暴露。
5. **文案不得给做不到的承诺**:探测失败提示必须区分"正在准备"与"确实不可用",与 S5 沙盒审批文案同一原则。

---

## 7. 非目标

- 不改沙盒权限模型、不引入新沙盒机制。
- 不做 cmd/powershell 降级(违反既有 bash 语义拍板)。
- 不动审核规则(S1–S5 已验收)。
- 不修 `subagent_dispatch`/`run_code` 接线断点(另案)。
- 不改 `probe-*` 脚本之外的 e2e 资产结构(只加断言)。

---

## 8. 待定决策(带默认值,「按计划开发」即全量放行)

| # | 决策 | 默认值 |
|---|---|---|
| 1 | 失败探针 TTL | **30s**(常量导出,便于测试与后续调) |
| 2 | 成功态是否也加 TTL | **否**(成功不退化;shellPath 变更已显式 refresh) |
| 3 | `shellStatusPayload` 新增字段是否算契约变更 | **算**,发布说明列条目(纯增字段,旧前端忽略) |
| 4 | 沙盒档是否在设置页显式提示"用内置终端" | **是**(S3 文案,一行说明) |
