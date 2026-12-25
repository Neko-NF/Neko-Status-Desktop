# Windows 主控件就绪与基础授权

这个探针供一次性 GitHub 托管 Windows x64 实验使用。调用方负责构建校验、启动、环回服务、资源采样、收起、再次启动、正常退出及隔离目录清理。探针只接受刚启动的原始 `Process` 对象和该候选的绝对程序路径，不提供按进程名搜索、任意控件操作或输入任意密钥的接口。

## 接入

在启动计时之前，先用 PowerShell 7.4 或更新版本加载并编译一次。在不同的计时阶段传入新建且正在运行的 `Stopwatch`。以下代码在同级 `hosted` 目录的驱动内调用。

```powershell
. "$PSScriptRoot/../interaction/Probe.ps1"
Initialize-NekoInteraction

# $info 已按该轮的隔离规则配置。原版 common 模式用 Active。
$watch = [Diagnostics.Stopwatch]::StartNew()
$owner = [Neko.Hosted.Desktop]::Launch($info)
$task = Start-NekoInteraction -Owner $owner -Program $program -Variant $variant -Mode Ready -Watch $watch
# 如需进程树计数，此处可在主线程采样，勿等采样结束才启动探针。
$initial = Wait-NekoInteraction -Task $task
if (!$initial.Ok) { throw ("Probe failed at " + $initial.Stage) }

# 仅新候选的共同负载走此流程。环回服务由驱动在本轮创建。
$watch = [Diagnostics.Stopwatch]::StartNew()
$task = Start-NekoInteraction -Owner $owner -Program $program -Variant $variant -Mode Pair -Watch $watch -Origin $origin
$paired = Wait-NekoInteraction -Task $task
if (!$paired.Ok) { throw ("Pair failed at " + $paired.Stage) }

# 驱动先确认旧窗口已收起，随后启动转发者。始终探测原宿主。
$watch = [Diagnostics.Stopwatch]::StartNew()
$forward = [Neko.Hosted.Desktop]::Launch($info)
$task = Start-NekoInteraction -Owner $owner -Program $program -Variant $variant -Mode Active -Watch $watch
$restored = Wait-NekoInteraction -Task $task
if (!$restored.Ok -or !$forward.WaitForExit(8000) -or $forward.ExitCode -ne 0) {
    throw 'Reopen failed.'
}
```

各段为驱动接入示例。最外层用 `try/finally` 保证原宿主与转发者在失败时也被回收。探针内部的 40 秒期限只限制可继续的查询和操作。单次 UIA 调用若挂起，`Wait-NekoInteraction` 最多等待 45 秒，调用方必须中止该轮并清理自有进程。若同时采样，采样循环也必须设独立上限。

| 候选 | 文件 | ProductName | 默认就绪 | 活跃就绪 |
|---|---|---|---|---|
| Baseline | NekoStatus.exe | NekoStatus | 已停止、开始上报 | 运行中、停止上报 |
| Web、Electron | NekoNextElectron.exe | Neko Next | 只在本机、连接服务 | 正在分享、暂停分享 |
| Native | NekoNextNative.exe | Neko Next Native | 只在本机、连接服务 | 正在分享、暂停分享 |
| Tauri | NekoNextTauri.exe | Neko Next Tauri | 只在本机、连接服务 | 正在分享、暂停分享 |

每轮由驱动先校验发布产物与构建版本。Web 和 Electron 需要传各自目录内的完整路径，探针核对实际运行映像与路径一致。两者的内部差异由驱动记录的 ASAR 哈希证明。工作目录与 `NEKO_NEXT_HOME` 相同且为全新的 `neko-hosted-*` 目录。三种 Chromium 桌面发行版须指定唯一的 `--user-data-dir=<目录>\runtime`。原版另需 `NEKO_BASELINE_HOSTED=1`、合法的 `NEKO_BASELINE_ORIGIN` 与对应的 `NEKO_BASELINE_MODE`。Rust 候选用隔离的系统目录变量，Tauri 另需 `WEBVIEW2_USER_DATA_FOLDER=<目录>\webview`。所有候选都用独立的 TEMP 子目录并重定向和排空两条输出流。

## 测量口径

- 每个候选测三次新配置启动，轮换运行顺序，逐轮保存观测。三十次重开都必须先确认收起，再用原宿主等待主控件。每次用独立任务，上一任务结束后才发起下一次。原版在两种模式下都只观察，服务由隔离入口控制。
- `Ready` 与 `Active` 只读取状态，不点击主按钮。要求窗口可见、未最小化，状态文字符合预期，主按钮可见、启用且提供 Invoke。原版启动页面的静态“停止上报”占位不能单独通过。两次有效观测至少相隔 25 毫秒。
- `VisibleMs` 为第一次观测到合格窗口的时间。`ReadyMs` 为连续合格观测中的第一次。两者均相对于传入的计时器。`ElapsedMs` 包含第二次确认或失败等待。只有 `Ok=true` 的 `ReadyMs` 可用于耗时统计，缺测字段返回 -1，不能填零。阶段码 `Stage` 只由固定词表组成，不写出异常或控件内容。
- `Pair` 只接受主驱动生成的 `http://127.0.0.1:端口`，端口范围为 1024 至 65535。仅在“记住”未选中或不可保存时通过标准 ValuePattern 写入合成地址和固定测试密钥。只回读地址。验证后必须出现同一目的地与 10 秒间隔，初始三项均关闭且“确认并开始”禁用。仅切换设备状态，复核标题和截图均关闭后提交。该段耗时包括配对与确认，不能用作启动耗时。成功后驱动应独立核对服务计数、无图片和无意外请求。
- 探针只从自有线程的窗口获取 UIA 根。跨进程控件还要核对同一窗口的真实子窗口、进程创建时间和可执行映像。无法确认归属、写入能力或授权状态时该轮失败。禁止改用全局输入、强制聚焦、读取密码或注入脚本来补测。
- UIA 可能唤醒 Chromium 或 AccessKit 的辅助功能提供程序。冷启代表全新临时配置启动，包含探针的调度和查询开销。将使用 UIA 的延迟与纯窗口显示时延、未启用 UIA 的资源记录分别报告。

## 验证

`pwsh -NoProfile -File scripts/performance/interaction/Test-Probe.ps1` 在非 Windows 环境只跑内存中的合成状态机与启动策略检查。在托管 Windows x64 runner 上还会编译真实 UIA 适配器。真实控件可用性与配对成功必须在发行程序及本轮环回服务上另行验证。
