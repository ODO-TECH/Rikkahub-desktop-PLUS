# Linux / Docker 同类启动问题检查

日期：2026-11-25。针对 Windows 上浏览器继承沙盒、后台进程遗留和重启失效的同类路径，在 Debian 普通用户和实际 Docker amd64 容器中复现、修改并验证。源码与构建位于 reimu 副本。

## 发现和修复

| 路径 | 旧行为与证据 | 修复 |
| --- | --- | --- |
| Linux 默认自动打开 | `xdg-open` 由受限后端启动，实测 HOME 为 data/home，NoNewPrivs=1、Seccomp=2，浏览器将继承不适合桌面主进程的环境 | 原普通用户管理进程负责打开本地页面，保留原 HOME 与桌面环境；受限后端只报告启动地址。 |
| Linux 内部重启 | 端点返回已重启，但没有受限后端恢复；旧进程直接派生替代进程，启动报告 FD 已被消费且原生监控随旧后端退出 | 使用约定退出码交回原管理进程，由它重走原生启动器；新后端得到新的密封报告与当前授权集合。 |
| Linux 父进程强退 | 强杀外层 Bun 后，Landlock 后端仍在后台运行并可能占锁 | 原生启动器监视父进程死亡、转发退出信号，超时兜底结束后端；采用 subreaper 回收脱离进程组的工具后代。 |
| Linux 设置保存 | 界面存在开关与目录项，但 API 仍保留 Windows-only 检查，Linux 返回 400 | 原生 Linux 同样支持开关与已存在目录声明；关闭已生效沙盒时明确要求完全退出原启动进程再启动。 |
| Docker 浏览器 | 默认入口自带 `--no-open`，没有触发此问题；但覆盖入口去掉参数时仍会尝试调用桌面打开程序 | 增加容器判断，即使桌面环境变量存在且省略参数，也不打开浏览器。 |

桌面打开采用参数数组传递经过验证的 HTTP 回环 URL，不经 shell 拼接。Linux 无 DISPLAY/WAYLAND_DISPLAY 时只打印本地地址。内存、CPU 默认均不限，原有高任务上限没有收紧。

## 实测范围

- Debian WSL2：`6.18.40.1-microsoft-standard-WSL2`，Landlock ABI 7，普通用户 uid 65534，在 Linux 文件系统上运行。
- Linux 源码入口七项检查：普通桌面打开程序的真实进程环境、无桌面、受限内部重启、设置保存/关闭提示、SIGTERM、SIGHUP、外层 SIGKILL 后再打开，均通过。
- 原生启动器父进程被 SIGTERM/SIGKILL 结束后，后台服务及 `setsid` 脱离进程组的测试子进程均被清理。
- 既有 Landlock 文件内容写入、截断、链接、FD、seccomp、Bun JIT、Git、Node/npm 行为检查通过；委派 cgroup 的小任务配额拒绝超额派生，清理通过。
- 后端完整回归：2,764 项通过、49 项跳过；类型检查通过。
- Docker amd64 实际镜像：在只读根、非 root、cap_drop ALL、禁止提权、默认 seccomp 和 8192 任务上限下运行。内存/CPU 没有硬配额。
- Docker 覆盖入口省略 `--no-open`：即使指定 DISPLAY 和测试 xdg-open，未调用浏览器；数据卷可写、只读卷/根目录拒写。
- Docker 内部重启返回 400 并继续服务；正常停止后无任务和锁残留，重新启动成功；强制停止后无容器任务遗留，重启恢复陈旧锁。

独立 Linux x64 tar.gz 与 Docker amd64 镜像按本次源码重新构建，包内入口重复执行检查。没有修改正式 0.2.1 发布目录。

## 验证边界

本 Debian 环境没有完整原生 Linux 图形桌面。本次使用测试桌面打开程序检查实际 HOME、NoNewPrivs、Seccomp 和调用来源，未宣称真实 Linux Chromium/Firefox 桌面兼容矩阵已通过。无桌面服务和真实 Docker 行为已实测；Docker arm64 没有执行。

既有 Landlock 元数据限制和 WSL Windows 盘挂载限制继续适用。这里验证的是启动进程生命周期和桌面打开职责，不扩大读取、网络或工作区隔离承诺。

## 复跑

```bash
bash scripts/build-sandbox-linux.sh
# 普通用户运行；支持 --exe /absolute/path/rikkahub-pc 检查解压后的产物
python3 scripts/test-linux-startup.py
python3 scripts/test-linux-launcher-lifecycle.py "$PWD/dist/rikkahub-sandbox"
python3 scripts/test-linux-sandbox.py "$PWD/dist/rikkahub-sandbox"

# 在 Docker 宿主运行，只创建临时 reimu-qa-* 容器和数据卷
python3 scripts/test-docker-startup.py --image rikkahub-reimu:0.2.1
```
