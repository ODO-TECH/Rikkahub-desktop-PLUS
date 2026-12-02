<div align="center">
  <img src="docs/icon.png" alt="RikkaHub Desktop PLUS" width="96" />

  <h1>RikkaHub Desktop PLUS</h1>

  <p>本地优先的多模型客户端 · 对话、工作区、工具与记忆在同一个应用里</p>

  <p>
    <a href="LICENSE"><img alt="Version" src="https://img.shields.io/badge/version-0.2.3-2f81f7"></a>
    <a href="LICENSE"><img alt="License" src="https://img.shields.io/badge/license-AGPL--3.0%20%7C%20Commercial-2f81f7"></a>
    <img alt="Platform" src="https://img.shields.io/badge/platform-Windows%20%7C%20Linux%20%7C%20Docker-3fb950">
    <img alt="Runtime" src="https://img.shields.io/badge/runtime-Bun%201.4.5-f472b6">
    <img alt="Shell" src="https://img.shields.io/badge/shell-Tauri%20%2B%20Rust-24c8db">
    <img alt="Storage" src="https://img.shields.io/badge/storage-SQLite%20%2B%20FTS5%20%2B%20vector-ffa657">
  </p>
</div>

## RDP 是什么

**RDP（RikkaHub Desktop PLUS）是一个本地优先的多模型客户端。** 同一个应用同时提供三种形态：Windows 桌面应用、Linux x64 服务端、Docker 容器。界面是 React Router 单页应用，后端是 Bun，Windows 上再套一层 Tauri + Rust 原生壳。

它把四件事放进同一个工作流里：

- **对话。** 消息树结构，分支、编辑、重新生成都是常规操作；支持图片、视频、音频与文档，长文档逐页解析。
- **工作区。** 会话可以绑定一个真实文件夹、SSH 远程目录，或纯粹不绑定。绑定之后，模型就能在这个范围内读文件、改文件、跑命令。
- **工具。** 网页搜索与抓取、MCP 服务器、技能（SKILL.md）、子任务、内置终端、语音合成与识别、图片与视频生成，都是应用内可配的能力。
- **记忆。** 会话、消息、记忆、索引全部存在本机 SQLite；召回到的旧记忆按会话冻结，既能保持长期上下文，也不打断前缀缓存。

没有账号体系：配置、密钥、对话、记忆、工具产物都留在你自己机器上的 `pc-data/`。模型能写到哪里，由审批档位、路径边界与系统沙盒三层共同约束，不靠模型自觉。

当前版本 **0.2.3**。Windows 便携版与安装包、Linux x64 tar.gz、Docker amd64 镜像与源码包见 [Releases](https://github.com/ODO-TECH/Rikkahub-desktop-PLUS/releases)。

## 当前状态

- 0.2.2 已发布：可配置的 429 重试等待间隔、Mermaid 离线渲染（移植自社区 PR #2）。
- 0.2.2 之后整合了两套**默认关闭**的能力：「百万鬼夜行」双模型编排（规划 + 执行）与跨平台受限沙盒（Windows 低完整性、Linux 原生启动器）。这两套功能随 0.2.3 发布，0.2.2 的发布包不包含它们。
- pi 引擎已于 2026-11-22 退役：对话与工具编排改由仓库内的 `agent-kernel/` 提供，不再需要克隆 pi。

## 能力速览

- **对话。** 消息树组织，分支、编辑、重新生成都是常规操作；钉住、导出 Markdown / 长图、消息队列与撤回、思考与工具步骤整体折叠、Mermaid 与表格渲染、文档逐页解析。
- **工作区。** 托管目录、现有文件夹、纯对话、SSH 远程四种来源；右侧工作台按「本次改动 / 工作区 / 附件 / 产出」组织文件，可预览可编辑，磁盘版本变更时由你选择重载或覆盖。
- **模型。** 21 个供应商预设（16 家 API 供应商 + 5 家订阅制账号），外加任意 OpenAI / Anthropic / Google 兼容端点；9 个场景模型槽（聊天、提示词优化、快速、翻译、压缩、OCR、嵌入、重排、记忆），图像生成模型在媒体工作台单独配置；订阅账号支持 OAuth，含设备码回退。
- **Agent 内核。** `agent-kernel/` 负责模型与工具循环、预算、取消、并发与恢复标记；桌面默认 2 个并发请求，根任务与子任务共享 48 步 / 96 次请求 / 25 万 token 的预算，subagent 深度为 1。运行参数在「设置 › Agent」里调整。
- **工具与扩展。** MCP 三种传输（Streamable HTTP、stdio 子进程、内置 fetch），实现 OAuth 2.1；Skills 可在应用内编辑或从 GitHub 导入；世界书与模式注入；`run_code` 硬沙盒默认开启；工作区工具契约（行号与续读位、重读去重、搜索覆盖率、可续读输出、MCP 描述截断）默认全关，可在「设置 › Agent › 工作区工具」逐项打开。
- **记忆。** 词法与向量混合召回，可选重排，召回结果按会话冻结以保护前缀缓存；写入策略下沉到助手级，去重与自动整理可配；仿生记忆（失真 / 遗忘实验）默认关闭。
- **上下文压缩。** 非破坏式，只追加切点与摘要，原文一条不删、时间线照常可翻；计费口径按图片 tile 与工具声明计算，用量按实测校准，发送前还有硬闸与应急截断；手动压缩保留比例 20–100（默认 40），自动压缩默认关闭。
- **语音与媒体。** 14 类 TTS、5 类 ASR（没有 realtime 端点的供应商只提供分段听写）；图片与视频生成是独立工作台，支持参考图、批量下载与一键插回对话。
- **检索。** 19 个内置搜索服务加自定义脚本，支持深度档位、多 Key 故障转移与配额检查。
- **外部接入。** QQ 与微信扫码配对后，可在手机上驱动桌面或 NAS 上的助手。
- **界面。** 9 套主题、设置页全文可搜索并深链定位、统计与日志（默认脱敏）、窗口快捷键。

## 安全与权限

模型能写到哪里，由三层机制共同决定。

1. **审批档位。** 逐条确认、默认（工作区内写入放行、危险命令仍询问）、完全访问；只读工具在任何档位都不弹窗。审批分两阶段：先给不带参数的下限判断，参数到位后再定结论，状态单调不回退。
2. **路径边界。** `resolve` + `realpath` 前缀比较并带分隔符，目标不存在时回溯到最深的已存在父目录，符号链接逃逸直接拒绝。读上限 512 KB，写上限 2 MB。
3. **系统边界。** Windows 用低完整性令牌（无需提权、无 UAC 弹窗），Linux 用 Landlock + seccomp 原生启动器，容器里边界就是挂载表。只读根、非 root、capability 全清、`no-new-privileges`。边界是否真的生效由启动探针实测后如实上报，显示为「已生效 / 未生效 / 无法判定」。

Web 暴露面：默认只监听回环；要局域网或反向代理访问必须显式 `--host 0.0.0.0` 并设置访问密码。访问令牌是 HMAC-SHA256 无状态签名，有效期 30 天；登录失败走全局限流与恒定延时，比较全程 timing-safe；跨源请求走 Origin 白名单而不是 `Access-Control-Allow-Origin`。

## 平台支持

| 平台 / 形态 | 状态 | 说明 |
| --- | --- | --- |
| Windows 10 / 11 x64 便携版 | 主要目标 | `RikkaHub.exe`（Tauri）加后端 exe，解压即用，数据落 `alpha-data/` |
| Windows NSIS 安装包 | 默认构建产物 | 需要 MSVC 与 Rust 工具链 |
| Linux x64 | 提供 tar.gz | Bun 服务端加前端静态资源，浏览器访问，不提供 Linux 桌面壳 |
| Docker（amd64 / arm64） | 支持 | `debian:bookworm-slim`，非 root、只读根、访问密码必填 |
| macOS | 不发布 | 没有可用设备构建与签名 |
| Android | 使用上游 RikkaHub | 数据与安卓端双向兼容 |

## 快速开始

### 便携版

从 [Releases](https://github.com/ODO-TECH/Rikkahub-desktop-PLUS/releases) 下载 `RikkaHub-<ver>-windows-x64.zip`（或更小的 `.7z`）解压后运行 `RikkaHub.exe`，在设置里配置供应商与模型。Linux 下载 `Rikkahub_<ver>_linux_x64.tar.gz` 解压后启动服务端，按打印的地址用浏览器访问。

### 源码运行

```bash
# 终端 A：后端 → http://localhost:17455
cd pc-server && bun install && bun run server.ts

# 终端 B：前端 → http://localhost:5173（/api 代理到 17455）
cd web-ui && bun install && bun run dev
```

需要 Bun **1.4.5**（与 CI、Dockerfile 同版本）。桌面壳另需系统 Edge WebView2 运行时，Windows 10 / 11 自带，缺失时会提示并打开官方下载页。

### 容器

```bash
cp .env.example .env      # 填入 RIKKAHUB_PASSWORD（必填）
docker compose up -d --build
docker compose logs -f
```

容器内端口固定 **11451**（`114514` 超出 TCP 合法范围），宿主机端口用 `RIKKAHUB_HTTP_PORT` 覆盖。镜像以 uid/gid 1000 非 root 运行、根文件系统只读，只有挂进去的 `pc-data` 与显式 `:rw` 目录可写。离线镜像可直接 `docker load -i RikkaHub-<ver>-docker-amd64.tar.gz`，本版镜像 tag 为 `rikkahub-desktop-plus:0.2.3`。完整参数、反向代理与排障见 [docs/DOCKER.md](docs/DOCKER.md)。

## 构建

```bash
powershell -ExecutionPolicy Bypass -File scripts/build-alpha.ps1   # dist + Tauri 壳 + NSIS 一次出齐
bash scripts/build-linux.sh                                       # 在 Linux x86_64 生成 tar.gz
cd web-ui && bun run build                                         # 仅重建前端
```

前端改动必须先 `bun run build`，17455 上的界面才会更新。版本号只有一个入口：`cd pc-server && bun run version:bump X.Y.Z`，它会同步更新检查源、Tauri 配置、Cargo、版本页与 manifest，CI 里的版本一致性检查会拦住手改。Tauri 流程、便携版目录布局与打包注意事项见 [docs/BUILD.md](docs/BUILD.md)。

## 数据与备份

运行时数据都在 `pc-data/`（可用 `RIKKAHUB_PC_DATA_DIR` 指向别处；便携包真实模式用 `alpha-data`、演示模式用 `demo-data`，由 exe 同级的 `shell.ini` 指定），该目录已被 `.gitignore` 排除：

| 路径 | 内容 |
| --- | --- |
| `state.json` | 全部设置：供应商与 API Key、WebDAV / S3 凭据、SSH 设备、外部接入、备份开关 |
| `rikka_hub.db`（含 `-wal` / `-shm`） | 会话、消息节点、FTS5 全文索引、工作区、记忆、记忆向量 |
| `agent-kernel.sqlite` | 内核运行记录 |
| `files/` `skills/` `fonts/` | 附件、技能、自定义字体 |
| `workspaces/` `memory/` `AGENTS.md` | 托管工作区、记忆快照、全局工作区指引 |
| `logs/` `tmp/` `exports/` `updates/` | 取证日志、暂存、导出目录、更新缓存 |
| `runtime-bin/` `certificates/` `wiki-cache/` | 内嵌 bash、TLS 根缓存、百科检索缓存 |

活库是 SQLite（WAL 模式），列表分页与排序下推到 SQL。备份导出为一个 zip，含 `settings.json`（安卓兼容）、`pc-backup.json`（PC 到 PC 的元数据）、会话库、`upload/`、`skills/` 与 `fonts/`；手机备份可在桌面还原，导入不会重置 PC 专属配置。

导出内容由 `backupScope` 的 12 项决定：对话、助手、记忆、模型、世界书、提示词注入、常用语、搜索服务、附件、技能、字体、全局指引。这组开关统一作用于本地、WebDAV、S3 与 Kelivo。另有 `backupAllData` 完整备份模式（默认开启时忽略这 12 项，想按细项挑选需先关掉它）。Kelivo 方向是双向的：导入支持 8 类数据，导出遵循 schema v3 的双 zip 结构（默认关闭）。安卓导出会剥离移动端不认识的内容，包括 AUDIO / VIDEO / DOCUMENT 模态、RERANK 模型、stdio MCP、SSH 设备表与 OAuth 凭据。

## 配置

命令行参数：

| 参数 | 说明 |
| --- | --- |
| `--port <n>` | 监听端口，优先于 `PORT` 与设置项 |
| `--host <addr>` | 监听地址，默认回环 |
| `--password <pw>` | 设置 Web 访问密码 |
| `--no-open` | 不自动打开浏览器（容器与桌面壳使用） |
| `--dev` | 开发模式 |

常用环境变量：

| 变量 | 说明 |
| --- | --- |
| `RIKKAHUB_HOST` / `PORT` | 监听地址 / 端口；桌面默认 17455，被占用时顺延，容器固定 11451 且不重试 |
| `RIKKAHUB_PC_DATA_DIR` | 数据目录 |
| `RIKKAHUB_PASSWORD` | Web 访问密码，compose 必填 |
| `RIKKAHUB_UID` / `RIKKAHUB_GID` | 容器运行身份，默认 1000，改动后需同步 `chown`（compose 专用） |
| `RIKKAHUB_SANDBOX` | 沙盒档位：`off` / `restricted` / `full` |
| `RIKKAHUB_CONTAINER` | 置 1 强制按容器形态运行（监听 0.0.0.0、锁定端口、禁用原地更新） |
| `RIKKAHUB_ANALYTICS` | `1` / `0` 强制开关匿名统计，镜像默认 0 |
| `HTTP_PROXY` / `HTTPS_PROXY` / `NO_PROXY` | 出站代理 |

完整列表见 [docs/BUILD.md](docs/BUILD.md) 与 [docs/DEBUG_REFERENCE.md](docs/DEBUG_REFERENCE.md)。

## 版本记录

| 版本 | 主要内容 |
| --- | --- |
| 0.2.0 | Agent 内核重构：改用自建 `agent-kernel/`；页面逻辑整理，AgentBot 选项实装；DeepSeek 全系 API、油库里 TTS、萌娘百科检索；上下文压缩机制优化与问题修复 |
| 0.2.1 | 前端与 Tauri 桌面端完成类型检查、591 项前端单测与生产构建；Linux x64 只发布 tar.gz；Docker 镜像完成构建与容器启动验证 |
| 0.2.2 | 429 重试等待间隔接入桌面 kernel（1–30 秒，等待取设置值与服务端 `Retry-After` 的较长值，配额 / 计费类不重试）；Mermaid 改为同源打包，离线可渲染。两项移植自社区 PR #2 |
| 0.2.3 | 「百万鬼夜行」双模型编排（规划 + 执行，默认关闭）；PaddleOCR / MinerU 文档解析引擎；设置面 UI 补全；跨平台受限沙盒（Windows 低完整性、Linux 原生启动器，默认关闭） |

更早的 0.0.x 与 0.1.x 变更见历史 Release 与 `docs/` 下的 `plan-*.md` 记录。

## 开发与测试

```bash
cd pc-server    && bun run typecheck && bun test
cd web-ui       && bun run typecheck && bun test
cd agent-kernel && bun test
```

| 项目 | 数值 |
| --- | --- |
| TypeScript 源文件 | 约 1100 个，约 10 万行（不含依赖与生成物） |
| 测试文件 | 369 个（后端 301、前端 60、内核 8） |
| 最近一次全量跑测 | 后端 2878 通过 / 14 跳过 / 0 失败，前端 595 通过，内核 44 通过 |

仓库带四条 CI 工作流：后端 typecheck、单测、冒烟与版本一致性；前端 typecheck、单测与构建；多架构镜像构建；Tauri `cargo check`。合入门槛是 typecheck 零错、单测通过、便携版实机冒烟通过；数据格式变更必须附带一次性迁移与回退路径。

## 许可

沿用 AGPL v3 的分段双许可：

- 个人、教育、研究与非商业用途，或用户数不超过 50 的组织：**GNU AGPL v3**，全文见 [LICENSE-AGPL-3.0.txt](LICENSE-AGPL-3.0.txt)。
- 商业用途或超过 50 人：按 [LICENSE](LICENSE) 中的联系方式取得商业授权。

`LICENSE` 是条款声明，`LICENSE-AGPL-3.0.txt` 是它引用的协议全文，两者互为补充。`LICENSE` 里的商业授权联系方式属于上游维护者，本项目作者不提供商业授权或相关承诺。

## 隐私与网络行为

- 没有账号体系，数据默认全部保存在本机 `pc-data/`，API 密钥只存在本地设置里；不上传对话内容、模型名、文件名或查询词。
- 编译版默认发送匿名启动统计：设备 UUID、本地日期、版本、操作系统与当日计数（消息数、活跃分钟、供应商失败数，搜索 / TTS / MCP / 图像生成的调用次数）。不含消息内容、IP、模型名、文件名或查询词；源码运行默认不上报，容器镜像默认关闭，可用 `RIKKAHUB_ANALYTICS=0` 彻底关闭。
- 编译版启动时会向本仓库的 GitHub Releases 静默检查一次更新，版本相同则不产生 API 调用。
- 日志在展示前统一脱敏。提 Issue 前请先脱敏，日志正文、截图和配置里可能包含 API Key、WebDAV / S3 凭据或 SSH 主机信息。

## 使用注意

- macOS 不发布产物，相关配置仅为上游遗留。
- SSH 不是沙箱：边界止于授权目录，远端是一台真实机器；远程目录不支持改名与端口转发。
- Windows 受限沙盒需要重启后端才生效，关闭时自动还原目录标签。
- 容器内没有 Node/npm（stdio MCP 的 `npx` 起不来）、没有系统 TTS 与剪贴板；容器内不自更新，升级走重新构建。

## 来源与致谢

RDP 基于开源社区的 [RikkaHub](https://github.com/rikkahub/rikkahub)（Android，[@re-ovo](https://github.com/re-ovo)）与 [RikkaHub Desktop](https://github.com/yuh-G/rikkahub-desktop) 的代码与设计起步，沿用其数据格式、配置前缀与 AGPL v3 许可，并在此之上独立演进。版本号自成体系，更新检查只查本仓库 Releases；数据目录可与上游版本共用同一份 `pc-data/`。

- [@re-ovo](https://github.com/re-ovo) 与 [RikkaHub](https://github.com/rikkahub/rikkahub)
- [yuh-G/rikkahub-desktop](https://github.com/yuh-G/rikkahub-desktop)
- [@Noah0932](https://github.com/Noah0932)、[@AstralFlare-owo](https://github.com/AstralFlare-owo)
- [earendil-works/pi](https://github.com/earendil-works/pi)（OAuth 协议选段的来源；pi 引擎已退役）
- [Chevey339/kelivo](https://github.com/Chevey339/kelivo)（备份互传对端格式）
- [@GoldenswordYJF](https://github.com/GoldenswordYJF)（PR #2：429 重试等待与 Mermaid 本地加载）

## English summary

**RikkaHub Desktop PLUS (RDP)** is a local-first, multi-model client that runs as a Windows desktop app, a Linux x64 server or a Docker container from one codebase. Conversations, workspaces, tools and memory live in the same application: a session can be bound to a real folder or an SSH directory, and the model can read, edit and run commands inside that boundary, search the web, call MCP servers, dispatch subtasks and generate images or video.

Everything stays on your machine. There is no account system; settings, API keys, conversations, memory and tool artifacts live in a local SQLite database and the `pc-data/` directory. What the model is allowed to write is decided by three layers — an approval tier, a path boundary and an OS-enforced sandbox whose effectiveness is measured by a startup probe rather than assumed. Keys never reach the browser, and exported data strips the parts Android does not understand.

Current release: 0.2.3, shipping a Windows portable zip and installer, a Linux x64 tarball, a Docker image and the source archive. Built with Bun 1.4.5, React Router and a Tauri + Rust shell on the system WebView2. Licensed under AGPL v3 for personal, educational, research or other non-commercial use, or organizations with at most 50 users; commercial use requires a separate license. It began as a fork of the open-source RikkaHub Desktop and now evolves independently.
