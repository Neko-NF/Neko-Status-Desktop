# Windows 同机对照与驻留复测

本页针对 [原版 8334925](baseline.md) 和新候选。脚本在 [scripts/performance](../../scripts/performance)，仅在实验室使用，不进客户端安装包，不写诊断注册表。没有 Windows 交互桌面时，以下场景的实际数字、改善比例、波动和达标状态都为**未测**。交叉编译、Wine、测试夹具数据均不可代替。

## 哪些成本需要追踪

|8334925 中的所有者|源码与观察|复测重点|
|---|---|---|
|Electron 主进程|`main.js:285,1218–1298` 有多条开机、1.5 秒和 30 秒自启，另有启动后 10 秒设备元数据、15 秒与半小时更新、延迟 3 秒后每 5 秒一次指标。`system-utils.js:746` 串接 500 毫秒 CPU 差值、网络探测和最长 8 秒 PowerShell。`ipc/system.ipc.js:69` 还能单独触发。|定时回调可能重入。数每次系统探测、状态请求和 PowerShell 子进程。区分 `/api/v1/auth/ping` 和探测失败后的空上报 POST，不能把它们算作成功上报。|
|主窗、启动更新、开发面板、按屏选择器、GPU 及辅助进程|`app-shell.js:193,245,337,649` 可隐藏主窗并保留 renderer。主进程与 `dashboard.page.js:912` 分别存 8,640 点，5 秒周期仅覆盖 12 小时。历史 IPC 复制整个数组。DND 30 秒、公告约 60 秒、流 5 秒、动态页 2/10/30 秒轮询另计。|比较隐藏、释放、重新创建，检查后台 UI 是否仍重绘或拉取数据。复用图表、历史上界、事件解绑与主线程是否重复推送分别定位。|
|服务与队列|`status-service.js:153–245` 递归安排上报，但 500 毫秒延迟重启与看门狗另有计时。诊断日志上限 1,000 条，离线包 20 个、20 MiB、14 天。退出箱最多 100 条，限时刷新 1.5 秒。|暂停后不复活，弱网不重复，退出回执能跨重启。禁用诊断后不积压。|
|Rust 代理|`activity-agent-controller.js:838,985–1053,1494` 独立启动，按当前用户管道传 64 KiB 以内 JSON，命令超时 5 秒。`native/presence-agent/src/main.rs:182–266` 的管道、发布、接收、采样线程独立，100 毫秒托盘循环。未暂停时 500 毫秒采样与发布开关分离。检测器为 10 秒滑窗，原版 mpsc 无界，发布端一个 pending，10 秒心跳。接收端保留 128 个事件 ID。|代理能独立自启、驻留并反向拉起主程序。只接收时不应采集本机活动。旧任务退出后才能释放互斥锁。管道的用户 DACL 与 DPAPI 活动令牌不能扩权为设备密钥或登录凭据。|
|新宿主|Tauri 2 加 WebView2 可能产生独立浏览器、渲染、GPU、网络和崩溃进程。纯 Rust UI 也可能有辅助进程。|核对实际发布包、WebView2 配置目录、系统字体、输入与读屏。完整交互、计时与数据流相等时才比较。|

Wine 10 下原版代理测试 54 通过，1 失败，1 项原有真实通知测试未执行。失败 `winhttp.rs:652` 是 `result.is_err()`，后续小于 1 秒断言尚未执行。原版同步 WinHTTP 读与另一线程每 25 毫秒检查取消并关闭句柄并行。全套 2.04 秒接近夹具的 2 秒服务端等待上限，可能等到 EOF 才返回成功。这是待验证的解释。用 Windows MSVC 在同一 SHA 及候选分别执行 `cargo test --locked --manifest-path native/presence-agent/Cargo.toml blocked_sse_read_is_cancelled_without_waiting_for_receive_timeout -- --nocapture`，保持取消错误与小于 1 秒两个要求。

## 实验准备

1. 使用独立 Windows 10/11 x64 测试用户或还原点可控的 VM。只允许回环网络，屏幕、账号和文件均为合成数据。用户数据路径覆盖无法隔离代理的 HKCU、DPAPI、管道和单实例锁。关闭开发工具，保持硬件加速、显示设备、电源模式和其他负载相同。每个版本从相同干净快照开始。不要清空工作集。
2. 用 `git worktree add --detach ../neko-baseline 8334925` 固定对照。在 Windows 的对应工作树用 Node 22、Rust stable MSVC、`npm ci`、`npm run build:zip` 生成原版。解压到仅含发行文件的独立目录。新版按各发布流程构建并记录真实提交和运行时版本。`baseline` 是原版，`web` 是新界面未进一步优化的 Electron，`electron` 是优化版，`tauri` 是 Tauri + WebView2，`native` 是 Rust UI。缺少可运行的等价阶段时标为缺测，不能把同一个包改标签算两次。
3. 保留一个相同的采样器目录。采样需 PowerShell 7.4+ x64，分析需 Node 22+，无需安装第三方库。先执行下方离线测试。`example.json` 只给测试员描述条件，不替你改变应用配置。复制到实验目录后调整 `application`、`installDir` 和独立代理的 `agent` 绝对路径。若走 WebView2，指定实际 `--user-data-dir` 的完整独占目录 `webViewDataDir`，核对末尾是否有 `EBWebView`。运行时版本填 Electron、WebView2 或 UI 工具包的数字版本。`rig`、`fixture` 分别是同机和同组数据编号，勿填真实设备标识。`width/height` 记录相同逻辑窗口尺寸，`scale` 为 Windows 缩放百分比。
4. 每次只开一个被测版本。测试输出置于安装目录和数据目录之外，保留 `*.jsonl`、`*.observations.json`、`*.latency.json` 与无路径的汇总。输出按版本、提交、组、功能、场景、轮次命名，禁止覆盖。重复缩放或包装方式用另一输出目录。不要保存真实配置、请求体、标题、屏幕、令牌、命令行、PID、完整路径或用户目录。`example.json` 的路径仅作本地输入。

```powershell
pwsh -NoProfile -File scripts/performance/Test-Performance.ps1
node --test scripts/performance/report.test.mjs
Copy-Item scripts/performance/example.json C:\Lab\baseline.json
node tests/next/server.mjs 9393
```

在另一个 PowerShell 窗口执行。下例只给原版生成全新合成配置，使用仓库测试服务公开的假密钥。原版使用 `serverMode=local`，新版本按其隔离入口配对，勿复用旧目录。各轮使用独立的全新目录或从同一合成快照恢复。

```powershell
$env:NEKO_USER_DATA_DIR = Join-Path 'C:\Lab' ('fixture-' + [guid]::NewGuid().ToString('N'))
$null = New-Item -ItemType Directory -Path $env:NEKO_USER_DATA_DIR
@{
  serverMode='local'
  serverUrlLocal='http://127.0.0.1:9393'
  serverUrlProd='http://127.0.0.1:9393'
  serverConfigured=$true
  authPromptDismissed=$true
  deviceKey='neko-test-only'
  enableAutoServiceStart=$true
  reportInterval=10
  enableAutoStart=$false
  enableActivityFeature=$false
  enableActivityAutoStart=$false
  enableScreenshot=$false
  diagnosticsImprovementEnabled=$false
  autoCheckUpdate=$false
  autoDownload=$false
  closeAction='minimize'
} | ConvertTo-Json | Set-Content (Join-Path $env:NEKO_USER_DATA_DIR 'neko-config.json') -Encoding utf8NoBOM
$exe = 'C:\Lab\baseline\NekoStatus.exe'
Start-Process -FilePath $exe
```

在应用里确认上报、关闭动作和显示尺寸。按场景收回托盘或打开目标界面，再从项目根开始采样。稳态默认在预热 30 秒后开始。采样器只观察，不启动、结束应用或改变 Windows 设置。`-CountPort` 只向 `127.0.0.1` 上的 `/counts` 读取四个有界整数，禁用代理、重定向和 Cookie。模拟服务的 `offline` 和 `online` 命令只改变上报响应，不会使系统断网。

```powershell
$bench = @{
  Spec='C:\Lab\baseline.json'
  Results='C:\Lab\results'
  CountPort=9393
  Scenario='tray'
  Round=1
}
& .\scripts\performance\Measure-Neko.ps1 @bench
node scripts/performance/report.mjs C:\Lab\results > C:\Lab\report.json
node scripts/performance/report.mjs C:\Lab\results --markdown > C:\Lab\report.md
```

## 场景与时序

|`-Scenario`|稳定时长|操作与证据|
|---|---:|---|
|`cold`|45 秒，免预热|所有旧进程已退出，冷启动前开始采样。复原 VM 或重启后第一次启动，分别记录启动至同等操作可用的时间。无系统冷态时注明仅为进程冷启。|
|`idle`|5 分钟|主要交互界面可见，静置。保持背景任务正常，无额外交互或手工刷新。|
|`refresh`|10 分钟|实时趋势或同等主视图持续更新，切换相同组数据并核对漏帧。|
|`tray`|15 分钟|收回托盘，保持常规上报和采样。观察是否存在隐藏渲染、反复建窗或“省电停发”。|
|`reopen`|5 分钟|隐藏、确认隐藏、恢复、确认可操作，共 30 次。核对焦点、选区、滚动、采样不中断及事件不重复。|
|`weak`|5 分钟|`network=flaky`，第 60 秒向测试服务输入 `offline`，第 120 秒输入 `online`。从恢复至首个实际确认计时，核对重试、去重与失败次数。|
|`soak`|60 分钟以上|持续驻留。复查各进程角色稳态首尾各 20% 的中位数差。若持续增长，分组开关可疑功能，检查句柄、线程与历史长度，再单独用 Windows Performance Recorder 做授权的本地追踪。|
|`heavy`|3 分钟或以上|只用保留的高开销能力。隔离桌面合成图像、隐私预览或活动提醒按相同次数触发。`-PeriodMs 250` 可提高峰值分辨率，对照必须同周期，计入额外读数开销。|
|`exit`|30 秒，免预热|等首个样本后触发“全部退出”。核对末样本进程数、退出事件及通知。不把获准独立运行的代理场景与彻底退出混测。|

短场景每组至少 3 轮，交错次序，例如 A/B、B/A、A/B。`-DurationSeconds` 可延长，不足标准时长自动标为短测。每次真实测量记录实际 Windows 缩放，100%、125%、150%、200% 分开汇总。安装版和解压版也分开。持续运行的同一条记录不能切成三轮。

### 交互计时

`Measure-Interaction.ps1` 在正在录制的 `cold` 或 `reopen` 运行中另开终端执行。观测同一核心动作的可操作控件，拒绝将进程出现、可见窗句柄、更新启动窗或首帧当成可交互。Windows PowerShell 5.1 可加载系统 UI Automation。先核实实际读屏名称和产品启动参数。下例以原版导航的“设置”为探针，不点击控件。使用与被测实例相同的隔离环境变量。冷启时不要提前执行上一节的 `Start-Process`。

```powershell
$exe = 'C:\Lab\baseline\NekoStatus.exe'
$run = 'C:\Lab\results\baseline-8334925-common-off-cold-1.jsonl'
& .\scripts\performance\Measure-Interaction.ps1 -Run $run -Application $exe -ReadyName '设置' -Activate { Start-Process -FilePath $exe }
```

下例借原版 `second-instance` 路径验证恢复。新宿主若无相同语义，使用同一托盘激活探针重测全部候选。第二实例与托盘菜单的时延不混比。仅在关闭行为明确为“最小化到托盘”的合成配置执行。

```powershell
$run = 'C:\Lab\results\baseline-8334925-common-off-reopen-1.jsonl'
$actions = @{
  Run=$run
  Application=$exe
  ReadyName='设置'
  Hide={
    $p = Get-Process -Name NekoStatus | Where-Object { $_.Path -eq $exe -and $_.MainWindowHandle -ne 0 }
    if (@($p).Count -ne 1 -or !$p.CloseMainWindow()) { throw 'Expected one main window' }
  }
  IsHidden={
    $all = @(Get-Process -Name NekoStatus | Where-Object { $_.Path -eq $exe })
    return ($all.Count -gt 0 -and @($all | Where-Object { $_.MainWindowHandle -ne 0 }).Count -eq 0)
  }
  Activate={ Start-Process -FilePath $exe }
}
& .\scripts\performance\Measure-Interaction.ps1 @actions
```

`-Probe` 接受返回单一布尔值的宿主验证脚本块，可替代 `-Application/-ReadyName`。计时包含启动或恢复动作，默认每 25 毫秒检查一次。UIA 探针会引入可及性和轮询开销。保持方法与周期一致，另跑无探针资源测量。探针阻塞需在实验机处理。无合适探针时保持未测，不要用其他数字填补。

### 采样成功率与计数

`/counts` 的 `confirmed/reports` 仅表示服务端成功响应数与收到的上报请求数。它不包含连 TCP 都未能建立的请求，也不能证明客户端收到回执。检查并发在边界内完成，计数器重置或确认多于请求时视为未知。`images` 是收到的截图数，`exits` 是收到的退出事件数。另从被测客户端的隔离测试探针取得同一稳定区间的实际采样尝试与成功次数，保存为同名 `.observations.json`，如 `baseline-8334925-common-off-tray-1.observations.json`。

```json
{"attempted":180,"succeeded":179,"duplicates":null,"recoveryMs":null}
```

以上仅示例。不要把“稳定秒数 ÷ 配置周期”当作实际采样次数。没有相应计数就不填，不采集原始应用数据。弱网场景另填实际重复事件条数与恢复毫秒数。外部独立计时可以使用同名 `.latency.json`，字段为 `method`（`probe`、`uia`、`manual`）、`pollMs`、`cycleMs` 和 `milliseconds` 数组。手工计时、动作未完成、不同探针或轮数不足都不判达标。

## 如何读结果

- `common` 只比较相同录制脚本、硬件、OS、发布形式、窗口、缩放、数据量、时长、网络、间隔和功能开关。`default` 分别记录每版真实默认，从同等初始状态执行同一任务，配置差异保留在 `settings`。默认体验的变化同时包含工程与功能取舍。`increment` 对同一候选做 `feature=off` 与单项 `activity/snapshot/preview/lease/diagnostics/other` 比较。确保只有该选项变化。新增能力的开销单列。
- 资源从同一次 [Win32_PerfRawData_PerfProc_Process](https://learn.microsoft.com/windows/win32/cimwin32prov/win32-perfrawdata-perfproc-process) 枚举取得，使用同一行的原始值，避免依赖同名进程的排列顺序。先按 PID 和原始启动 tick 区分实例，再按精确路径或进程树归属，拒绝早于现有父进程的旧子进程。仅在内存中读取当前会话内指定程序、代理和 WebView2 的路径与命令行。已知子进程可在父进程退出后保留身份。无父链时 WebView2 需要精确独占配置目录。同名弱证据、外部浏览器子进程和无法核实路径的候选在 `shared` 单列，其余无关 Edge 不计。
- 同一时刻先求全树专用工作集、Private Bytes 各自总和，再按 MiB 分别报告。不要相加，也不加含共享页的普通工作集。CPU 取相同进程实例两次 [100 纳秒累计量的差值](https://learn.microsoft.com/en-us/windows/win32/perfctrs/calculating-counter-values)，除以时钟差和逻辑处理器数。任一实例没有前值时整树 CPU 该点留空。短于采样周期的子进程和瞬态峰值可能漏采，退出瞬间和系统共享服务的 CPU 无法精确归属。对异常结果另开更短周期的等条件实验，核对 `readMs`、缺测与系统追踪。
- `runs` 保留稳定时长、有效样本数、错失读数、每项中位数、最近秩 P95、峰值、线程、句柄、安装逻辑字节数与按角色统计。角色统计只含该角色实际存在的时刻，不能相加代替同时刻总量。`groups` 对每轮中位数再取中位数、范围，`comparisons` 同时相对原始和优化后 Electron 算 `(候选 − 对照) ÷ 对照`。首轮目标仍为托盘专用工作集 −40%、主界面 −20%、冷启与恢复时延最多 +10%。共用负载下，实际频率少于对照且超过一个边界任务的偏差时标记 `lower-actual-cadence`。任何缺测、无法归属或验证不全都阻止自动判定达标。即使数字通过，仍须核对任务确实完成、版本功能一致及轮间波动。
- 截止本分支首次交付，Linux 已用微软校验过的 PowerShell 7.4.19、Node 24 运行合成进程树、时间、JSONL 往返和统计测试。旧 PDH 实现曾通过 MinGW x64 静态布局检查，在托管主机上遇到无效实例，且未能注册 Process V2，已换用 PerfProc 原始行。应用协议模拟器曾以成功和业务拒绝各一次核验计数，PowerShell 读到 2 请求、1 确认、0 截图、0 退出。Windows 原生计数器、真实可操作性、安装升级、休眠、多屏、托盘及全部同机相对指标仍待隔离 Windows 实测。

## 可离线复查的原始数据

[第三轮探针](evidence/performance/series/probe3.json.gz)保留 [运行 51663047326](https://github.com/Neko-NF/Neko-Status-Desktop/actions/runs/51663047326) 的十个短会话、环境和当时的 JSON、Markdown 汇总。与[摘要](evidence/performance/series/SHA256SUMS)核对后，使用[离线脚本](../../scripts/performance/windows-evidence/README.md)校验并提取到独立目录。程序分别保存原始文件、现行统计与计时拆分。十个短会话可用来复查采集流程，不能回答相对原版的改善幅度。

```sh
(cd docs/rewrite/evidence/performance/series && sha256sum -c SHA256SUMS)
node scripts/performance/windows-evidence/archive.mjs verify docs/rewrite/evidence/performance/series/probe3.json.gz
```
