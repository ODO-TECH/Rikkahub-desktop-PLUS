# Windows 默认浏览器启动异常修复

核对日期：2026-11-25。用户运行 reimu 的 `dist/rikkahub-pc.exe` 后，截图显示 `chrome.exe` 应用程序异常，异常码 `0x80000003`。

## 证据与原因

本次启动记录中，Low 后端已经拿到实例锁、绑定 17455 并完成 bootstrap，因此这张截图对应的是浏览器启动失败。

系统 HTTP 默认浏览器为 Helium，执行文件是 `C:\Program Files\imput\Helium\Application\chrome.exe`，版本 148.0.7778.215。使用隔离的临时浏览器配置目录进行对照：

| 启动上下文 | 实际结果 |
| --- | --- |
| 普通 Medium 进程 | 浏览器正常启动，DevTools 就绪 |
| 当前 Low 令牌与沙盒 Job | 浏览器没有就绪，退出码 2147483651，即 `0x80000003` |

原代码在受限后端启动完成后执行 `cmd /c start <本地地址>`。由它创建的浏览器继承 Low 完整性和受限进程环境，不能承担普通浏览器主进程的职责。这会触发 Chromium 启动异常；无需修改浏览器自身沙盒或关闭后端保护。

上一轮修复覆盖了 `--no-open` 和 Tauri 入口，但没有覆盖裸 exe 自动打开系统浏览器的默认路径；本次补充了这个真实入口的回归。

## 修改

- Windows 受限后端只报告就绪地址，交给原 Medium 生命周期管理进程打开浏览器。
- 管理进程使用 Windows `ShellExecuteW` 打开系统 HTTP 默认浏览器，浏览器不加入 Low 后端的私有资源/生命周期 Job，也不继承后端重定向的 HOME。
- 管理进程只接受经过验证的 HTTP 回环 URL，不接受外部站点、凭据、文件 URL 或命令字符串；不经 cmd 拼接命令。
- 默认自动打开一次；内部重启保留原浏览器窗口，前端继续通过既有刷新流程连接。
- `--no-open`、开发模式、Tauri `--ui-shell` 入口继续保持不打开外部浏览器。
- 如果系统浏览器无法打开，窗口显示可手动访问的地址，后端保持服务。

内存/CPU 默认不限、Windows 活动进程默认 4096 的策略不变。没有更改系统浏览器关联、真实浏览器配置或用户的会话数据。

## 验证

- `bun test foundation/browser-launch.test.ts workspace/windows-supervisor.test.ts`：7 项通过，覆盖默认浏览器归属、禁止自动打开的参数、回环 URL 与非法启动记录。
- `python scripts/test-windows-browser-startup.py`：对编译后的 exe 无参数启动，真实默认浏览器自动打开隔离测试页面并执行 HTTP 回执；普通管理进程为 Medium，后端为 Low，文件保护与 4096 上限仍生效。
- `python scripts/test-windows-sandbox-startup.py`：设置开启后的再次启动、错误传播、内部重启、强退回收、再次打开均通过。
- TypeScript、编译及相关端口/界面交接契约检查通过。

修复后的 Windows exe 位于当前 `dist/rikkahub-pc.exe`。源码副本仍是 reimu，基于 0.2.1；Linux/Docker 的旧构建产物未因本 Windows 修复重新发布。
