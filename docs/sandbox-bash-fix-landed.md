# 沙盒档 bash 修复 — 落地记录

> **合并说明（2026-12-21）**：本修复已随 reimuII 合入 `rikkahub-alpha`，原 `reimuII/` 归档到 `archive/reimuII/`。下文路径保留当时记录；复跑请改用 `rikkahub-alpha`。

- **日期**:2026-12-10
- **计划**:`docs/plan-sandbox-bash-fix.md`
- **结果**:**S1–S4 全部完成**;单测 **3088 pass / 0 fail**;实机双档验收通过(restricted 下 bash 自动可用并正常执行)

---

## 一、根因(已被三份探针实测确认)

不是 MSYS2 在低完整性下不可用(初判错误),而是**两级缓存不同步**:

```
内嵌 bash 后台落地成功
 → shell.ts 只调 resetShellConfigCache()          (清第一级:verifiedConfigCache)
 → ✗ 未通知 runtime.shellAvailability 的 shellProbe (第二级仍 {available:false})
 → mountedWorkspaceToolNames() 永远走兜底分支
 → bash 工具不挂载,直到用户手动点"重探"
```

沙盒档只是放大器:低完整性下系统 Git Bash 全部 `runs:false`,必然走"内置 bash 后台落地"路径;普通档系统 bash 一次命中,永不触发缺陷。

---

## 二、改动清单

| 期 | 文件 | 改动 |
|---|---|---|
| **S1** | `pc-server/workspace/tools/shell.ts` | 新增 `onShellConfigInvalidated(listener)` 注册口 + `broadcastInvalidated()`;`resetShellConfigCache()` 内广播。用**注册回调**而非反向 require,保持依赖方向 runtime → shell 单向 |
| **S1** | `pc-server/workspace/runtime.ts` | 模块加载时注册监听 → 回调内清 `shellProbe`。落地成功即自动恢复工具面 |
| **S2** | `pc-server/workspace/runtime.ts` | `shellProbe` 加 `at` 时间戳;失败态 `SHELL_PROBE_FAILURE_TTL_MS = 30_000` 过期自动重探;成功态不设 TTL |
| **S3** | `pc-server/workspace/tools/embedded-bash.ts` | 新增 `embeddedBashLandingInProgress()`(读落地锁) |
| **S3** | `pc-server/api/handlers/workspaces.ts` | `shellStatusPayload()` 增 `embeddedReady` / `embeddedLanding` 两字段(纯增,旧前端忽略) |
| **S3** | `web-ui/app/components/workspace/workspace-shell-notice.tsx` | 按三态渲染不同文案:正在准备 / 已就绪但失败 / 未落地 |
| **S3** | `web-ui/app/locales/{en-US,zh-CN}/page.json` | 新增 `desc_preparing` / `desc_ready_but_failed`,改写 `desc` 与 `recheck_fail`(不再一律"稍等") |
| **S4** | `scripts/audit-e2e/suite-2-sandbox.ts` | 新增 ①b 两条断言:内置 bash 自动可用 + bash 已挂载 |
| **S4** | `scripts/audit-e2e/suite-3-ext.ts` | ③ 去掉 SKIP,改为硬验证(mounted && wrote) |
| **流程** | `docs/dev-workflow.md` | 新增 §7.1「shell 探测与缓存」五条纪律 |

### 新增测试

| 文件 | 用例数 | 覆盖 |
|---|---|---|
| `workspace/shell-cache-invalidation.test.ts` | 7 | S1 广播/反注册/异常隔离;S2 TTL 常量与成功态不失效 |
| `workspace/shell-landing-refresh.test.ts` | 4 | **S1 核心**:reset 后探针必被清空(对象身份变化);工具面自洽;连续 reset 不卡死 |

---

## 三、验收结果

### 单元测试

```
bun test              3088 pass / 0 fail / 17 skip   (较上轮 3077 多 11 = 新增用例)
bun run typecheck     干净
web-ui typecheck      干净
```

### 实机验证(关键路径)

**场景 1:清空内置 bash,Medium 启动 → 验证 TTL 自愈**

| 时刻 | shell-status |
|---|---|
| 立即 | `available: false`(启动时缓存了失败) |
| +35s | **`available: true`**,`mountedTools` 含 `bash`,`embeddedReady: true` |

**场景 2:restricted 档(核心目标)**

```
/api/app/sandbox        → tier=restricted, measured=enforced, boundaryActive=true
/workspaces/shell-status → available=true, mountedTools=[read, read_files, bash, edit, write]
bash 执行实测:
  echo hi  → text="hi\n", exitCode=0
  pwd      → "/d/.../.audit-e2e/ext-ws", exitCode=0
```

**e2e 套件**

| 套件 | 修复前 | 修复后 |
|---|---|---|
| 测 2(沙盒) | 7/7 | **9/9**(+2 条 bash 断言) |
| 测 3(扩展工具) | 7/7(含 1 SKIP) | **7/7 全实测**(③ 从 SKIP 变真跑通) |

---

## 四、过程中发现的次要问题(已记录,未改)

### e2e 脚本的 mock 存活问题

测 3 首次跑出现所有 bash 调用 `Unknown tool: bash`,实为 **mock provider 进程已死**(`Unable to connect`),模型根本没被调用,所以会话里没有 tool part,断言误判为"工具未挂载"。

**改进建议**(未实施):`drive.ts` 的 `runScript` 在超时/空 part 时应先探 mock `/health`,把"provider 不可达"与"工具未挂载"区分开,避免再次误导诊断。

### 受限档的进程管理

`setup.ts up-b-restricted` 用 `Bun.spawn` 起父管理器进程,脚本退出后父进程仍持有子进程;`down` 按端口杀只杀到子进程,父管理器需单独按 PID 清理。本次手工清理(data-b 的 lock 残留 + 孤儿 bun 25436)。

---

## 五、验证命令速查

```bash
cd rikkahub-alpha/pc-server
bun test workspace/shell-cache-invalidation.test.ts
bun test workspace/shell-landing-refresh.test.ts
bun test                        # 全量
bun run typecheck

cd ../web-ui && bun run typecheck

# 实机
cd .. && bun run scripts/audit-e2e/setup.ts up-b-scene
# 清空内置 bash 模拟首次落地(可选)
rm -rf .audit-e2e/data-b/runtime-bin
bun run scripts/audit-e2e/setup.ts up-b-restricted
curl -s http://127.0.0.1:17502/api/workspaces/shell-status
bun run scripts/audit-e2e/suite-2-sandbox.ts
bun run scripts/audit-e2e/suite-3-ext.ts
bun run scripts/audit-e2e/setup.ts down
```