# Windows 托管环境同机短测

[Compare.ps1](../../scripts/performance/hosted/Compare.ps1) 在一台新建的 GitHub 托管 Windows x64 runner 上依次运行三个候选。它比较新配置、默认关闭分享时的窗口生命周期与进程树开销。两候选预跑可以省去 `-Native`。结果只适用于本次虚拟机和这些二进制文件。长时间驻留、真实分享、等价交互和实体机器的测试仍按 [Windows 测量计划](performance-windows.md)执行。

## 调用

使用 PowerShell 7.4+ x64 和 Node 22+。先在同一提交构建 Windows MSVC release 的 Tauri 和 Native，以及完整的 Electron Windows x64 解压版。下例中的路径相对仓库根目录。若二进制来自其他构建目录，改用对应路径。结果目录须为空或尚未创建。

```powershell
./scripts/performance/hosted/Test-Hosted.ps1
node --test scripts/performance/hosted/report.test.mjs
if ($LASTEXITCODE) { exit $LASTEXITCODE }

$comparison = @{
  Tauri = 'native/desktop/tauri/target/release/NekoNextTauri.exe'
  Native = 'native/desktop/target/release/NekoNextNative.exe'
  Electron = 'dist/electron-next/win-unpacked/NekoNextElectron.exe'
  Results = 'dist/hosted-measurements'
}
./scripts/performance/hosted/Compare.ps1 @comparison
```

两候选预跑时删去 `Native` 这一行。完整三候选约需 9 分钟，双候选约 6 分钟，另预留 WebView2 初始化、清理和构建时间。每轮新建临时配置。三候选以 Tauri、Native、Electron 为第一轮顺序，之后每轮轮换首位。双候选顺序为 Tauri 在先、Electron 在先、Tauri 在先。两种试验单独报告。

只保留结果目录中的 `ticks.jsonl`、`summary.json`、`summary.md`。前者含匿名主机参数、提交、二进制和 Electron 应用包摘要、阶段、时间、进程树总计、缺测与退出码。后两者由 [report.mjs](../../scripts/performance/hosted/report.mjs) 在本机生成。缺少完整三轮、生命周期失败或有效覆盖不足时返回非零，已有记录可用于查因。程序拒绝覆盖已有结果。离线重算可把原始文件单独复制到新目录，再执行 `node scripts/performance/hosted/report.mjs <该目录>`。

## 测量过程

1. [驱动脚本](../../scripts/performance/hosted/Driver.ps1) 给候选新建临时工作目录、`NEKO_NEXT_HOME` 和运行时缓存。首次启动指本次进程与配置首次启动。文件哈希检查和上轮运行都可能预热系统缓存。工具不清理系统缓存。
2. [窗口观察器](../../scripts/performance/hosted/Desktop.cs) 每隔约 10 毫秒检查本轮主进程拥有、标题为 `Neko Next`、可见且未最小化的顶层窗口。首显和唤回从创建进程前开始计时，计时独立于计数器采集。窗口已显示不保证交互已就绪。可见后等 4 秒，再取 7 秒数据。
3. 仅向已复核归属的主窗口投递 `WM_CLOSE`。最小化不算进入托盘。等 24 秒覆盖当前 20 秒释放期，再取 7 秒托盘数据。用相同程序和临时配置启动第二进程，核对原进程重新显示及第二进程正常退出。再次等 4 秒并取 7 秒数据。
4. 退出仿照[窗口冒烟测试](../../scripts/native/window-smoke.ps1)，只向本轮 Rust 应用专用的 `NekoNextTauri.SystemEvents` 或 `NekoNextNative.SystemEvents` 窗口发送 `WM_ENDSESSION`，Electron 发给本轮主窗口。消息参数表示确认结束。未发送系统关机请求，未广播输入，未使用用户桌面、屏幕图像、前台内容或剪贴板。退出耗时指主进程响应定向消息的用时。确认清空耗时另计，包括两次连续无相关进程的观测间隔。
5. 转发和主进程退出码均须为 0。15 秒内要连续两次观测到无归属进程、无归属歧义且无缺行。若失败，停止后续轮次，清理本轮创建的进程树与临时目录。不会按进程名结束其他 WebView2 实例。

## 采集和判断

[投影脚本](../../scripts/performance/hosted/Projection.ps1) 复用 [ProcessCounters.ps1](../../scripts/performance/ProcessCounters.ps1) 的 PerfProc 原始计数器和 [ProcessTree.ps1](../../scripts/performance/ProcessTree.ps1) 的归属逻辑。每 500 毫秒采一次，耗时超过周期则跳过错过的采样。第二版每段稳态计划 15 次，含 0 和 7 秒两个端点。过渡期另留归属缺口、退出残留和观测到的专用工作集峰值，短命进程和尖峰可能落在间隔内。

- 进程身份由进程号与启动计数联合识别。已有归属的子进程可越过父进程退出继续计入。只在内存查询当前会话的候选进程及 Tauri 轮次的 WebView2 元数据。子进程按树追踪，脱离父进程的 WebView2 必须精确匹配本轮 `webview` 或 `webview\\EBWebView` 配置目录。只匹配程序名的共享进程单列，不计入总数。路径、命令行、进程号、实例名、凭据和子进程输出均不写入结果。
- 可见阶段要求 Electron 有渲染进程，Tauri 还需 WebView2 主进程和该阶段的独立配置证据。未读到的 WebView2 元数据提示可能漏算。无主进程、缺计数行、归属歧义或缺预期渲染进程的样本不用于稳态中位数。若没有独立配置证据、样本少于 85%、相邻有效采样间隔超过三个周期或 CPU 时间覆盖不足 75%，该段不参与三轮比较。
- 专用工作集、专用字节、线程、句柄、进程数先按归属求和，再取阶段中位数。内存单位为 MiB。CPU 为相邻原始累计 CPU 时间增量占全机逻辑处理器时间的百分比，按实际有效间隔加权。每段首个差值、进程家族变动、异常差值、跨缺测及大于两个周期的差值不计。第二版有效时间与完整 7 秒比较，第一版仅有 14 个样本与 6.5 秒可差分区间，另报整窗覆盖。进程身份记录独立于 CPU 差分基线，缺测时保留已知子进程。相邻有效采样间隔单独核算，即使中间缺行也会暴露长缺口。三轮都合格才计算各阶段中位数。虚拟机争用、运行时首次启动、系统调度和采集器本身均有影响。
- 若失败，先看 `failure`、`ownerExit`、`forwardExit` 和 `warnings`。预检要求 GitHub 托管 Windows 环境、40 位提交标识、没有已运行的 Neko 进程、可读的 PerfProc 和本机会话 CIM。产品名分别为 `Neko Next Tauri`、`Neko Next Native` 和 `Neko Next`。Electron 还核对 `resources/app.asar` 与 `resources/koffi/win32_x64/koffi.node`。文件属性和摘要用于标识构建，编译器与 release 配置需由构建步骤保证。

## 数据边界与验证

工具无网络客户端，不打开端口，不尝试配对、发送状态或调用更新。应用在新建空白配置下运行，子进程仅继承选定的系统环境变量。浏览器附加关闭后台联网与外部解析的参数，并把代理指向本机丢弃端口。没有修改系统代理、防火墙或其他系统设置。这些措施不提供操作系统级断网证明。旧版有独立代理、自启和网络路径，未纳入这条默认关闭分享的短测。

本地验证使用 Linux 上的 PowerShell 7.4.19 和 Node 24.22.3。31 项 PowerShell 合成检查覆盖两份 C# 编译、WebView2 路径、归属、进程号复用、CPU 差值、空快照和脱敏。7 组 Node 测试覆盖顺序、统计、退出和异常输入。另以私有模拟进程、窗口和计数器走完 9 轮驱动流程。未在本地启动任何 Windows 候选，未产生 Windows 性能结论。实际 Windows 行为以对应托管任务的独立记录为准。部署端未结问题检查未完成。

## 第二版采样与启动复核

[首轮](https://github.com/Neko-NF/Neko-Status-Desktop/actions/runs/51651837131)只完成 Tauri 的第一轮，三个稳态各 14/14。Electron 未显示窗口。不能据此横比。对首轮记录做的合成缺行实验，把真实间隔变为 1,512 毫秒，第一版只报告 511 毫秒，第二版正确拒绝。另检验用户目录冲突、角色迟到、孤立进程、进程号复用、阶段边界与缺行。第二版 PowerShell 39 + 67 项、Node 27 项通过。未知进程不会因下一次采样失败而消失。仍无法精确捕捉短于两次采样间隔的进程。

[独立启动预检](https://github.com/Neko-NF/Neko-Status-Desktop/actions/runs/51655443677)发现保留一次性系统账户目录映射、为 Chromium 显式指定独立目录的组合可以脱离调试器启动并退出。重测时 Chromium 的 `--user-data-dir` 和应用的 `NEKO_NEXT_HOME` 从进程创建起均限于本轮新目录。Electron 只在 GitHub 托管 Windows 虚拟机上继承该临时账户原有的系统目录。失败条件下的额外预检只用于定位，不补算性能结果。

## 三个候选的短测结果

[第二版实测](https://github.com/Neko-NF/Neko-Status-Desktop/actions/runs/51656408563)运行在 Windows 10.0.26100.0，4 个逻辑处理器，16,379 MiB。提交 `4488e0d`。[三轮明细](evidence/windows-short/summary.md)和[匿名原始点](evidence/windows-short/ticks.jsonl.gz)可离线复算。九次关闭、转发和退出均成功，27 个稳态段均有 15 个有效点。部分过渡段存在归属间隙，个别 Tauri 过渡点未读取到 WebView 元数据。

|方案|首显专用工作集 MiB|收起后 MiB|重开后 MiB|首显 ms|重开首显 ms|
|---|---:|---:|---:|---:|---:|
|Electron 优化版|66.81|44.56|63.16|274|211|
|Tauri|66.40|3.53|66.42|362|309|
|原生 Rust|10.45|3.08|10.57|60|26|

三轮中位数。原生 Rust 在这一轮空白配置下相对优化后 Electron 的首次可见、隐藏稳定段专用工作集分别低 84.4% 和 93.1%。这里没有原版，没有配对。每段仅 7 秒，启动与重开按窗口可见计时，无法回答主操作何时可用。有关长期目标看[五方案脚本](../../scripts/performance/series/README.md)。
