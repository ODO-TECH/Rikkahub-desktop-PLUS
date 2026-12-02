> 本文写于独立副本 `rikkahub-reimu`。相关功能已于 2026-11-28（0.2.2 发布后）合入 `rikkahub-alpha`；文中的副本路径与独立应用标识属于当时的验收环境，不代表 alpha 的发布配置。

# Reimu 沙盒开发验收

本轮基于 0.2.1 创建独立源码副本，日期 2026-11-24。验证针对轻量文件写入保护和资源控制，不代表完成全部攻击面审计。具体机制和范围见 REIMU 副本根目录的 `REIMU.md`（本文写于 `rikkahub-reimu/`，该文件未随功能合入 alpha）。

后续修复记录：[Windows 沙盒开启后的启动生命周期与设置迁移](REIMU-SANDBOX-STARTUP-FIX.md)。该修复已更新当前 Windows `dist` 和源码。

2026-11-25 补充：[系统默认浏览器 chrome.exe 启动异常](REIMU-BROWSER-STARTUP-FIX.md)。已对无 `--no-open` 参数的默认 Windows exe 启动进行真实浏览器回执测试，通过；浏览器由 Medium 管理进程打开，后端继续保持 Low。

同日补充：[Linux / Docker 同类启动问题检查](REIMU-LINUX-DOCKER-STARTUP-AUDIT.md)。Linux 浏览器职责、受限重启、父进程与 detached 后代回收、设置保存已修复并实测；Docker 默认入口和覆盖入口、正常/强制停止及重启通过。资源默认值不变，Linux tar.gz 和 Docker amd64 本地镜像已按修复源码重建。

2026-11-28 补充：[Windows 沙盒启动性能](REIMU-WINDOWS-STARTUP-PERF.md)。原生标签读写和提前预热把本机新配置受限启动中位数从 5.67 秒降到 0.35 秒；Windows 类型检查、51 项定向测试、六项启动回归、真实 Low/Job 和默认浏览器通过。Linux 源码七项启动检查通过。本次更新 Windows exe、Tauri sidecar 和源码，Linux/Docker 二进制归档仍对应 11 月 25 日验收。

同日后续：[原生 Linux 启动性能](REIMU-LINUX-STARTUP-PERF.md)。可选工具异步诊断与启动文件通知缩短启动等待，Linux x64 tar.gz 已重建；最终 Linux 后端 2766 项通过、51 项跳过。Docker 镜像继续使用 11 月 25 日的构建，未进行启动性能优化。

## 源码与产物隔离

- 原始源码：`../rikkahub-alpha/`；开发源码：`rikkahub-reimu/`。复制时校验 1,397 个文件的 SHA-256，不复制运行数据、依赖和历史构建产物。
- 构建、验证完成后再次对照复制基线检查原始源码，原始文件未被改动。
- 桌面应用标识、安装器配置目录：`com.rikkahub.reimu`；Rust 构建缓存：`C:\rikkahub-reimu-build`。
- Linux/Windows 打包默认输出 `../reimu-artifacts/`；Docker 使用 `rikkahub-reimu:0.2.1` 和独立容器名称。版本保留 0.2.1 基线，不代表新版本已经公开发布。

## 默认资源策略

内存、CPU 默认均无硬上限；Windows 默认 4,096 个活动进程，Linux/Docker 默认 8,192 个任务（包括线程）。显式配置可以提高、降低或关闭这些上限。平台或父 Job/cgroup 本身的限制继续有效。

Linux 普通用户没有 cgroup 委派时，默认进程树资源上限显示 unavailable，文件保护仍生效；显式要求资源配额但无法执行时退出 125。没有用 RLIMIT_AS/NPROC 冒充进程树限制。

## 检查结果

| 项目 | 结果与实际验证范围 |
| --- | --- |
| 前端 | 591 项通过；TypeScript、oxlint、生产构建通过。Vite 保留已有 sourcemap/分包体积提示，未阻断构建。 |
| Linux 后端 | 最终在缺少 Windows 生成资产的源码环境中，2,766 项通过、51 项平台或外部条件跳过；类型检查通过。Windows 专用 bash 测试在 Linux 上不再提前加载未生成的 Windows 资产。 |
| Windows 相关测试 | 沙盒、标签、目录声明、边界契约与资源策略的定向单测通过；Rust 3 项通过。 |
| Windows Low + Job | 在临时目录使用真实 Low 令牌与资源 Job：区内可写，区外和子进程越界写入被拒；默认无内存/CPU 配额，活动进程上限 4,096。 |
| Windows 小配额验收 | 独立测试进程配置 2 个活动进程、512 MiB 提交内存；第三个进程创建被拒，查询返回实际限额。该小配额仅用于测试。 |
| Windows 生命周期顺序 | 子进程先等待，父进程延迟加入具名 Job 后才放行；Low 后代核验继承外层 Job。Tauri 创建/配置/绑定失败会报错。 |
| Windows 编译后端 | 编译为 exe，临时数据目录启动并访问真实沙盒接口、静态前端；Low 与默认资源限额生效，之后通过正常关闭接口退出。 |
| Windows 启动回归 | 最新 exe 的开启后重启、重复启动报错、HTTP 重启、强关管理进程、再次打开五项通过。重复实例冷启动实测约 13.7 秒后正确返回退出码 3；测试等待上限由 12 秒调到 30 秒，仍检查错误标记和原服务不受影响。 |
| Linux 原生启动器 | 静态 PIE x86_64 C 启动器，`-Wall -Wextra -Werror` 编译通过，不使用 setuid。 |
| Linux 文件操作 | 普通用户、Linux 文件系统：区内写入成功；区外创建、覆盖、截断、删除、重命名、硬链接与符号链接越界写入被拒。区外读取继续可用。 |
| Linux 进程与开发工具 | 无关继承的可写 FD 被关闭；启动报告密封、不可改写；子进程继承规则；ptrace/unshare 被过滤；32 个线程、Bun JIT、bash、Git、Node/npm 正常运行。 |
| Linux cgroup | 临时委派的 cgroup 中以普通用户运行：24 个任务上限在 23 个子进程后拒绝继续派生；1 GiB 内存、4 核 CPU 配置成功并报告。退出清理子组。小配额仅用于验收。 |
| Linux 缺少资源权限 | 无委派时明确显示资源不可用；显式资源要求且父组不可用时拒绝运行。 |
| Linux 完整包 | 生成唯一 Linux 格式 `linux_x64.tar.gz`，解压后普通用户实际运行；原生启动器、Landlock/seccomp、后端与静态前端均通过。 |
| Linux 启动生命周期 | 源码和最终包的桌面打开职责、无桌面、受限内部重启、设置保存/关闭提示、SIGTERM/SIGHUP/SIGKILL 后再启动七项通过；原生监控同时回收 `setsid` 脱离进程组的后代。桌面打开使用测试程序检查真实进程环境，未运行真实 Linux 图形浏览器。 |
| Docker | 实际构建 amd64 镜像并运行：非 root、只读根、cap_drop ALL、no-new-privileges、默认 seccomp；数据卷可写，只读卷和根目录拒写；任务上限 8,192，内存/CPU 未设置硬限额。测试容器正常停止并移除。 |
| Docker 启动生命周期 | 覆盖入口且省略 `--no-open` 也不调用桌面浏览器；内部重启返回 400 并保留服务，Docker 正常停止、强制停止及再次启动均通过，测试容器和数据卷已清理。 |

## 已知边界与兼容性

- 当前 WSL：`6.18.40.1-microsoft-standard-WSL2`，Landlock ABI 7。Linux 文件系统验证通过。Windows `/mnt/d` 挂载上，普通用户直接写入成功，但进入 Landlock 后区内写入自检失败；启动器以 125 拒绝启动。因此当前受限模式的数据和可写工作区需放在 Debian/Linux 文件系统中。
- 原生 Linux 至少需要启用 Landlock ABI 3。未加入 mount/user namespace，部分文件元数据修改仍不受 Landlock 保护；不宣称严格的完整只读挂载语义。
- 读取、网络、其他同 UID 进程、远程 SSH，以及外部可代执行的特权服务没有完整隔离。授权集合是整个后端共享的所有工作区与例外目录。
- 本轮没有执行 Docker arm64、旧内核兼容矩阵或完整沙盒逃逸审计；这些不属于本地已通过项目。

## 可复跑入口

`pc-server`: `bun test`、`bun run typecheck`、`bun run scripts/smoke-windows-sandbox.ts`（最后一项仅 Windows）。

`web-ui`: `bun run test:unit`、`bun run typecheck`、`bun x oxlint app`、`bun run build`。

Linux 普通用户：`bash scripts/build-sandbox-linux.sh` 后运行 `python3 scripts/test-linux-sandbox.py "$PWD/dist/rikkahub-sandbox"`。
