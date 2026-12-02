# RikkaHub Desktop PLUS 0.2.3

本目录是独立 Alpha 源码，原 `rikkahub-desktop-plus/` 未作为修改目标。重构前的源码（包括原有未提交修改）和退役的 pi 集成均另有 ZIP 备份。Alpha 使用独立数据目录，不要求迁移原有个人数据。

## 使用

解压便携测试包后双击 **`Demo.cmd`**。它通过 Tauri 桌面壳运行本地模拟模型，不需要 API key。Windows 需已安装 WebView2 Runtime；也可运行 `Demo-browser.cmd` 使用系统浏览器。

演示入口：

- 发送 `tool` 或“测试工具”：调用时间工具。
- 发送 `subagent` 或“子任务”：创建受限的子任务并合并结果。
- 发送 `superagent` 或“任务图”：执行包含前后依赖的两项任务。
- 发送 `askapproval` 或“提问审批”：展示问答卡，回答后继续。
- Agent 会话切到 Chat 后，从下一轮开始持续禁用 Agent 和工作区工具，直到切回 Agent；不依赖工作区的 Skill/MCP 仍可使用。新建的纯 Chat 会话固定为 chatbot，不显示 Agent 切换。

模拟回复是确定性的测试数据，不能用于判断真实模型的推理水平。需要真实模型时，运行根目录 **`RikkaHub.exe`**，在设置中配置供应商和模型。真实模式使用 `alpha-data/`，演示模式使用 `demo-data/`，彼此独立。便携包无需 Bun、Node、pi 源码或 Python。

## 对话与界面

对话标签固定为纯 Chat：新建会话不显示档位开关，也不绑定工作区，可使用不依赖工作区的 Skill/MCP；要使用工作区请在对应工作区标签里新建会话。工作区标签里的新建对话默认 Agent，输入区保留 Agent/纯对话档位（初始即可选择），旁边的下拉菜单提供纯 Chat 选项；工作区里的 Agent 会话（含新建草稿）切到 Chat 后持续禁用 Agent 与工作区工具，直到切回；新建的纯 Chat 会话没有 Agent 开关。侧栏图标反映会话类型。生成期间修改档位不会改变当前运行，排队消息各自保存档位。既有会话兼容为 Agent 类型，保留历史和附件。

工具调用与 subagent 的实时输出、思考、工具进度集中在右侧「运行详情」，分为「工具调用」和「子任务」两个标签。主 Agent 可通过原生 `app_control` 管理设置、安装并启用 Skill、配置 MCP，能力在下一次模型请求前刷新。

Agent 设置从实验区移出，精简为完成验证、网络重试、可选定时调度与折叠的审计入口。已有 IM / AgentBot 入口沿用同一生成通道。

网络重试等待间隔可在 Agent 设置中调整为 1–30 秒，第二次重试翻倍。桌面 kernel 默认从原先的 250ms/500ms 改为 1s/2s；短 `Retry-After` 不会压低设置值，服务端建议等待最多按 30 秒计，超过 60 秒直接失败。配额、欠费类 429 不重试。

Mermaid 预览随前端打包本地脚本，聊天代码块、工作台和文件预览均可在无外网时渲染。本地资源缺失才回退 CDN。实现移植自 PR #2，感谢 GoldenswordYJF。

「百万鬼夜行」双模型编排默认关闭：在「设置 → 模型 → 场景模型 → 百万鬼夜行」配置规划模型与执行模型并开启后，从工作区 Agent 输入区的模型菜单选择该档位。规划模型先做只读调研并生成计划，执行模型收到计划后继续完成；默认会话首次成功规划一次，也可改为每回合规划。选择普通模型会回到单模型执行；纯对话隐藏该档位并使用保留的普通模型，切回 Agent 恢复原选择。规划仅开放只读文件与时间工具，失败、空计划或超限时直接执行，取消会阻止后续执行；两段 Run 共享根预算，运行详情可查看规划 Run。真实模式默认关闭；便携 Demo 首次启动会预配并选中本地模拟档位。实现与验收记录见 `docs/plan-orchestrator.md` 与 `docs/verify-orchestrator.md`。

## 受限沙盒

设置 → 通用 → 应用提供受限沙盒开关，保存后需完全停止并重新启动后端（容器需重启容器）才生效。Windows 与 Linux 使用不同实现：

- Windows 保留低完整性文件保护。Tauri 先创建具名生命周期 Job，后端核验已被加入后才派生 Low 子进程；裸 exe 由原启动进程持续管理，私有 Job 回收整棵受限进程树，内部重启也交回原管理进程。
- Linux 随包附带 `rikkahub-sandbox` 原生启动器：在 exec 新的 Bun 实例前关闭无关继承 FD、丢弃 capabilities、设置 `no_new_privs`、安装 Landlock 与 seccomp。要求 Landlock ABI 3 或更新；显式受限模式不支持时退出 125，不降级为无保护运行。
- Docker 保留只读根、显式 rw/ro 挂载、非 root、cap_drop、no-new-privileges 与可配置资源上限；容器内禁止自动打开桌面浏览器。
- 内存与 CPU 默认不限；进程/任务上限 Windows 4096、Linux/Docker 8192，可通过 `RIKKAHUB_SANDBOX_*` 调整。Linux 的内存、CPU 与非零任务上限需要已委派的 cgroup v2，无法执行时拒绝启动。
- `/api/app/sandbox` 与设置页分别显示文件、系统调用和资源状态。授权是整个后端的目录并集；读取、网络与其他同 UID 进程不在完整隔离范围内。细节与实测限制见 `docs/REIMU-VALIDATION.md` 等 Reimu 记录。

## 内核与轻量化

```mermaid
flowchart TD
  UI[统一会话 / IM / 定时投递] --> Host[桌面生成适配]
  Host --> Core[agent-kernel：循环、预算、取消、持久化]
  Core --> Protocol[单轮模型协议适配]
  Core --> Tools[宿主工具与审批]
  Core --> Child[受限 subagent]
  Core --> DAG[简化 Superagent 任务图]
  Child --> Core
  DAG --> Core
```

`agent-kernel/` 没有第三方运行时依赖，只使用 Bun 的 SQLite、fetch 和流。桌面端在 `pc-server/kernel-engine/` 适配现有供应商、工具、审批、消息流和完成验证。保留的 OAuth 协议选段在 `vendor/pi-auth/`，无需拉取完整 pi；构建脚本、CI 与 Dockerfile 已移除 pi 克隆步骤。桌面完整应用仍有原有的 PDF、界面、SSH 等依赖，轻量内核不等同于整个客户端只有一个小文件。

Windows 便携包继续提供 ZIP 和更小的 7z；Linux x64 提供独立的 tar.gz（服务端二进制与前端静态资源，通过浏览器访问），不构建 AppImage 或 Linux 桌面壳。Docker 提供容器部署形态。

字体使用完整字形的 WOFF2，保留原字体选项及已有设置。维护字体时可运行 `scripts/compact-fonts.py`；日常构建不需要字体转换依赖。打包从干净暂存目录生成，排除个人数据、日志和开发依赖，避免历次构建资源累积。

核心能力包括模型与工具循环、只读工具有限并行、写操作互斥、流中取消、受限网络重试、共享请求和 token 预算、上下文压缩、大输出分页、输入排队、工具等待、SQLite 恢复标记与工具结果核对。桌面端审批使用已有持久消息与问答流程；进程中断会标记运行中任务，不能承诺在任意工具中途重启后无损自动续跑。

桌面默认并发上限为 2 个模型请求、2 个工具；subagent 深度为 1。根任务与子任务共享预算，默认最多 48 步、96 次请求、250000 token。未知或 MCP 工具按独占操作处理。不同会话和子任务共享模型槽与工具调度器，本进程内写操作互斥，审批等待不占执行槽。这不等同于跨进程文件事务锁。

Superagent 是小型任务图协调器：最多 6 项任务、2 个 worker，依赖项接收前置结果，内核提供工单状态、有限重规划和交付状态。桌面将任务结果显示为工具卡；不包含完整 DSH 的外部连接器、多仓库自治或长期无人值守运营体系。

## 构建与检查

Windows 推荐 Bun 1.4.5；在此目录执行 `powershell -ExecutionPolicy Bypass -File scripts/build-alpha.ps1`。源码包包含锁文件、内核、选段 OAuth 源码和现有 bash bundle。重建 bash bundle 时需要 Git for Windows。不需要克隆 pi 或 DSH。

分别验证：

```powershell
cd agent-kernel
bun install --ignore-scripts
bun test
bun run typecheck
cd ../pc-server
bun install --frozen-lockfile
bun run typecheck
bun test
cd ../web-ui
bun install --frozen-lockfile
bun run typecheck
bun run build
```

`scripts/package-alpha.py` 创建独立源码 ZIP、便携测试包和 SHA256 清单，排除 node_modules、junction、测试数据、浏览器 profile、个人数据与构建缓存。

## 调试与已知范围

演示模式默认调试 HTTP 端口为 17556，`GET /debug/tree` 提供应用树；`GET /debug/ui-tree` 在启用 `RIKKAHUB_ALPHA_CDP_PORT` 时返回真实浏览器的可访问性树。桌面演示启动器将 CDP 端口设为 17567，仅供本地调试。自动检查与截图只保存在维护者本地，不随源码发布。

OpenAI 兼容文本/工具流已用于端到端检查；Claude 签名思考与 Gemini functionCall 签名及工具结果回放经过本地协议测试。Responses 和 OAuth 复用宿主适配，但没有真实账号的端到端验证。Gemini Interactions 在此 Alpha 明确不支持；可关闭该开关使用普通 Gemini 协议。多模态载荷会保留，尚未进行所有供应商的真实多模态验收。

本版未打包可选的油库里语音 SDK。Tauri 桌面壳只作为 Windows x64 发布目标；Linux tar.gz 和 Docker 均通过本地构建与启动检查。历史文档中的 pi 性能数据不代表本版测量。真实模型效率与成本还需要在配置后的供应商上持续评估。

## 0.2.0 修复与验收

修复持续思考被固定 120 秒计时器截断的问题：响应头等待与流空闲分开计时，持续输出不会因为总时长达到 120 秒而失败。新增共享并发控制、下一轮档位快照和纯 Chat 类型。调试端口新增 `GET/PATCH /debug/settings`、`/debug/api/*` 和 `POST /debug/ui`；控制台可编辑完整设置，凭据脱敏写回保留原值。

本轮使用临时供应商 LongCat-2.5 完成并发、subagent、任务图和真实文件读写检查；详细测试数据、125.71 秒墙钟回归与完整限制由维护者本地留存。本地测试数据及临时 key 不进入归档。

## 0.2.1 前端与平台构建验收

前端类型检查通过，591 项单元测试全部通过，生产构建成功。Windows Tauri 前端继续使用同一份 React Router SPA。Linux x64 tar.gz 和 Docker 镜像由 Debian 13 / WSL 2 构建，并各自完成运行检查；Linux 发布物仅为 tar.gz。

## 0.2.2 修复与构建验收

429 限流重试等待间隔接入桌面 kernel（1–30 秒，取设置值与 `Retry-After` 的较长值，配额/计费类 429 不重试）；Mermaid 预览改为同源加载，离线可用。两项修复移植自社区 PR #2。

Windows（Bun 1.4.5）：前端 594 项单测、后端相关回归 859 项、内核 44 项通过；便携包、NSIS 安装包与源码包构建成功，便携版启动健康检查 200。Linux x64 tar.gz 与 Docker amd64 镜像由 Debian 13 / WSL 2 构建，解压启动与容器健康检查均通过。安装包未在本机实际安装。

## 0.2.2 与后续整合

0.2.2 已发布：可配置的 429 重试等待、Mermaid 本地打包、子进程登记与停机清理、历史一致性回归、Bun 1.4.5。发布之后 `rikkahub-alpha` 又合入了两套此前在独立副本中验收过的功能：Suika 的「百万鬼夜行」双模型编排，以及 Reimu 的跨平台受限沙盒（Windows 低完整性、Linux 原生启动器、资源策略与设置页）。两套功能默认关闭；0.2.2 发布包不包含它们，随 **0.2.3** 发布。整合后重新执行：pc-server 类型检查与全量测试 2878 通过 / 14 跳过 / 0 失败；web-ui 类型检查、595 项单测与生产构建通过；Tauri `cargo check`、Windows 沙盒冒烟、Linux 原生启动器编译与 Linux x64 打包通过。

Suika 与 Reimu 两棵预览副本的使命到此结束，功能已并入本目录，不再同步。Cirno 副本仍在用于便携包极限瘦身实验，与本目录并行维护。

## 0.2.3 发布验收

「百万鬼夜行」双模型编排（规划 + 执行）、PaddleOCR / MinerU 文档解析引擎、设置面 UI 补全、跨平台受限沙盒（Windows 低完整性、Linux 原生启动器）随本版发布；前两项与沙盒默认关闭。

Windows（Bun 1.4.5、cargo 1.99.1）：便携版解压后 `--alpha-demo` 启动，`/api/health` 200 且 version 0.2.3，Mermaid 同源资源 200；Tauri 壳与 NSIS 安装包构建成功。Linux x64 tar.gz 与 Docker amd64 镜像由 Debian 13 / WSL 2 构建：解压启动 `/api/health` 200、version 0.2.3；容器以 uid 1000、只读根运行，HEALTHCHECK 处于 healthy。安装包未在本机实际安装。

**已知缺口**：`bun build --compile` 在含中文的源码路径下会以 `failed to copy bun executable into temporary file: ENOENT` 失败，需把 bun 可执行文件放在纯 ASCII 路径（如 `D:\rkbuild\bun\bun.exe`）后再编译。
