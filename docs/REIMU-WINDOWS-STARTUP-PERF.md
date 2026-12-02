# Windows 沙盒启动性能修复

日期：2026-11-28。修改限于 reimu 开发副本，版本继续使用 0.2.1。

## 实测结果

使用同一台 Windows 机器、Bun 1.4.2 编译后的 exe，以 `--no-open`、独立临时数据目录、随机本地端口测试。每项三轮，每轮创建新进程；计时从创建启动进程到 `/api/health` 的 `ready: true`。未清空 Windows 文件缓存，不代表重启电脑后的首次磁盘加载，也不包含浏览器/Tauri 绘制。

| 场景 | 修改前中位数 | 修改后中位数 |
| --- | ---: | ---: |
| 新数据配置、关闭沙盒 | 321.0 ms | 310.6 ms |
| 新数据配置、开启沙盒 | 5668.2 ms | 347.1 ms |
| 同一受限配置连续使用三次（含首次初始化） | 6250.4 ms | 339.4 ms |

开启沙盒的新配置启动缩短约 94%，约为原来的 1/16；新版三轮分别为 331.8、347.1、354.6 ms。真实用户的大数据迁移、MCP 启动和磁盘/安全软件情况仍可能增加用时。

## 原因和修改

原路径先同步启动 `icacls` 设置或查询目录标签，再创建 Low 后端。普通模式约 0.3 秒就绪，但受限模式在后端创建前停顿数秒。

独立探针对照：首次 `icacls` 查询约 3231 ms，首次设置约 3350 ms，第二次调用约 12–13 ms。FFI 加载不足 1 ms，令牌复制和 Job 配置也不是这段数秒停顿的主要来源。本机从 Bun 新进程首次调用 `CreateProcessAsUserW` 也会停顿约 3.2 秒；Python 同一原生 API 的对照为 7–14 ms。这些结果定位到 Windows 下新进程首次创建子进程的路径，未把具体 Windows/运行时内部等待原因归因于未验证的杀毒软件或算法复杂度。

两项修复共同移除关键路径上的等待：

1. 使用 `GetNamedSecurityInfoW` / `SetNamedSecurityInfoW` 和 `LABEL_SECURITY_INFORMATION` 直接操作完整性标签。首次查询/设置约 3 ms；保持 `(OI)(CI)` 继承及 no-write-up，仅修改标签。每次仍从内核查询实际标签，读不到时返回 unknown；不依赖缓存断言沙盒状态。已有文件/子目录的继承、DACL 和文件内容保留已验证，也能识别外部 icacls 随后改写的标签。
2. 把已有的首次子进程预热移到 Low 创建之前。工作线程先发送开始消息，再创建固定的 `System32/cmd.exe /d /c exit`；主线程等待这次消息交接后继续，不等待后台的慢调用结束。原调用位于 Low 创建之后，覆盖不到准备进程。工作线程失败时有有界回退；不会跳过令牌或 Job 安装。Tauri 外层生命周期 Job 的核验仍先于预热和 Low 创建。

单改标签 API 时仍观测到 Low 创建的数秒停顿，因此没有把局部 API 的加速当作整个启动修复。

回归过程中另外发现：立即关闭沙盒再请求重启时，异步保存的 state.json 可能还保留旧开关。运行期间的重启判断改为读取内存中的当前设置；启动前仍读取磁盘设置。Linux 源码测试原先在该场景失败，修改后通过。

## 验证

- Windows 类型检查、编译通过。
- 标签、单实例锁、浏览器职责、资源策略和目录声明的定向测试：51 项通过、4 项平台跳过。
- 真实 Low + Job：区内及标注前已有文件可写，区外及后代越界写入被拒，4096 进程上限有效；独立小配额测试仍拒绝超额进程。
- Windows exe：开启后重新启动、重复启动报错、HTTP 重启、立即关闭沙盒后的重启提示、强关管理进程、再次打开六项通过。
- 真实默认浏览器回执：页面执行成功，浏览器由 Medium 进程打开，后端保持 Low。
- Linux 普通用户源码启动检查七项通过。

CPU、内存默认不限，Windows 默认 4096 进程，Linux/Docker 默认 8192 任务，均未收紧。

## 产物和复跑

`dist/rikkahub-pc.exe` 及 Tauri 的 `web-ui/src-tauri/binaries/rikkahub-pc-x86_64-pc-windows-msvc.exe` 已重新编译。现有前端静态资产继续使用。`reimu-artifacts` 中的 Linux/Docker 二进制包仍对应 2026-11-25 的验收，本次 Windows 性能修复没有重新打包它们。

```powershell
python scripts/benchmark-windows-startup.py --samples 3 --output startup.json --max-restricted-ms 3000
python scripts/test-windows-sandbox-startup.py
python scripts/test-windows-browser-startup.py
```

基准的性能阈值是本机回归用参数，不是面向所有硬件的启动时间承诺。脚本仅创建自己的临时配置和生命周期 Job，不使用真实会话数据。
