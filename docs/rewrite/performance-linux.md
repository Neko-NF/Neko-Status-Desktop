# Linux 上的隔离对照实验

这里记录可重复的 Linux 实验。最终资源目标、Windows 托盘、独立活动代理、WebView2、真实桌面和安装验收见 [Windows 同机方案](performance-windows.md)。Linux 无法测出 Windows 专用工作集或 Private Bytes。所有 Linux 数值只用于定位问题，不能据此判定 Windows 目标达标。

## 已核对的原版结果

[每轮原始 CSV 和元数据](evidence/performance/linux/)来自 `83349259253ccdaaab290e7cbca887b918c30f71`，版本 `1.5.0-beta.3`。运行 Electron 40.8.0、electron-builder 25.1.8 的 x64 发行目录。逻辑大小 342.43 MiB，包含原配 Windows 代理资源，Linux 未启动该代理。独立重打包后主程序与 `resources/app.asar` 的 SHA-256 分别与实测包一致。短测三轮共 9 次关闭和恢复，初始窗口均为 1280 × 840。计时单位为毫秒。

|轮次|运行秒数|进程启动至可见|三次唤回可见中位数|唤回范围|服务成功响应 / 上报请求|图像|就绪后组 CPU 中位数|
|---|---:|---:|---:|---:|---:|---:|---:|
|1|24.855|1,868.68|266.42|244.99–313.08|3 / 3|0|113.35%|
|2|24.646|1,670.87|304.54|279.88–346.39|3 / 3|0|111.62%|
|3|24.644|1,479.73|245.43|230.02–247.66|3 / 3|0|108.69%|
|轮间中位数|24.646|1,670.87|266.42|—|—|—|111.62%|

每轮 19 行，有效组 CPU 差分 18 次。应用可见时间来自 X11 映射，原版启动及恢复至可操作时间**未测**。每轮 6 次 `/api/v1/auth/ping` 只能证明指标探测路径在工作。原版完整采样成功率**未知**。原版每轮 5 次额外元数据请求独立计数。新包在同机验证前不填性能改善比例。

### 主界面可见且未共享

原版排除 35 秒预热后，独立稳态 300.000 秒，61 次快照。全轮 337.069 秒。稳态收到 60 次指标探测，未收到状态或图像上报。窗口持续可见。CPU 数值受 Xvfb 图形栈和同机负载影响，仅适合同配置重测。

|指标|有效样本|中位数|P95|峰值|
|---|---:|---:|---:|---:|
|私有驻留 MiB|61|259.90|271.56|274.45|
|PSS MiB|61|442.05|453.73|456.70|
|进程树 CPU，单核 %|60|101.39|103.20|107.64|
|进程数|61|7|7|7|
|线程数|61|88|88|88|
|文件描述符|61|231|231|231|
|组 CPU，单核 %|60|228.24|329.35|351.47|
|扫描耗时 ms|61|24.10|62.47|292.51|

## 可复现实验

实测机为 AMD EPYC 9V74 虚拟机，x86-64，5 个可见逻辑处理器，cgroup v2 配额每 100 ms 可用 400 ms CPU，内存上限 16 GiB。Debian 13，内核 6.18.64，Python 3.12，Node 24，Xvfb 1600 × 1000 × 24、96 dpi。测试与其他开发共享机器，环境负载见各行 `groupCpuPct` 和 `groupThrottledMs`。本实验未禁用 GPU、调整应用采样周期、强制回收内存、打开 DevTools 或替换应用采集实现。Xvfb 下的渲染、字体与真实显示器不同。

依赖 Linux 普通用户命名空间、util-linux 的 `unshare` 与 `setpriv`、iproute2、Xvfb、xauth、xdpyinfo、libX11、libXtst、Bash、Python 3.12+ 和 Node 22+。使用仅含合成数据的实验机。脚本从仓库根目录执行。目录 `$work` 由当前命令临时创建，无需接入外网、真实账户或已有桌面。

```bash
lab=scripts/performance/linux
work="$(mktemp -d)"
python3 -B -m unittest discover -s "$lab" -p 'test_*.py'
python3 -B "$lab/prepare.py" "$work/original" \
  --agent dist/baseline/win-unpacked/resources/NekoPresenceAgent.exe
original="$work/original/dist/linux-unpacked/neko-status-desktop"
python3 -B "$lab/bench.py" baseline "$original" "$work/preflight" \
  --revision 8334925 --runtime 40.8.0 --scenario probe
bash "$lab/series.sh" common baseline "$original" "$work/results" \
  --revision 8334925 --runtime 40.8.0
bash "$lab/series.sh" default baseline "$original" "$work/results" \
  --revision 8334925 --runtime 40.8.0
python3 -B "$lab/summary.py" "$work/results" --require-series
```

`prepare.py` 从本地 Git 导出固定提交的代码、资产与清单，要求已有与原版锁文件一致的生产依赖和本地 Electron 工具。依赖已变更时用 `--modules` 指向原版 `npm ci` 留存的 `node_modules`。`--agent` 使用 [原版 Windows 构建](baseline.md) 中的同名资源，本轮文件 SHA-256 为 `4d764234599285b851c6c11afed4989fb514764064e105a05a0e9e8858fbc3b3`。Linux 无法产生 Windows 实际运行或安装数字。打包阶段禁用发布、使用本地 Electron 目录并隔离网络。

每个场景启动新 PID、用户、网络、UTS、IPC 和挂载命名空间。仅给环回接口启用网络，配置完后收回能力。独立临时 HOME、XDG 与专用 `:88` Xvfb 使用临时 Xauthority，没有系统托盘管理器或会话总线。显示号已占用、隔离失败或无法读取进程内存即停止。主机文件系统未做完整隔离，只运行可信发布包。脚本不读取真实桌面、窗口标题、剪贴板或用户配置，不截图。环回 [测试服务](../../tests/next/server.mjs) 只返回计数，临时数据随该轮结束清理。出站网络被阻断会影响原版更新与外部可达性检测。

### 两组对照

- `common` 在启动显示后统一调整到 1280 × 840。`idle` 未配对。其余场景使用环回服务、不含当前应用信息或音乐的状态、10 秒上报周期、关闭截图和活动共享。原版临时配置选隐身、自动启用状态服务、关闭自动检查更新。新宿主须由真实 UI 配对并确认范围。启动前状态不同，首次上报时间不可跨版本比较。对比应用采样参数和实际计数后再解释差值。
- `default` 保留各版首次启动、初始尺寸和离线未配对体验。原版将关闭动作由询问设为收起，确保能完成相同操作。此组不授权上报，额外的更新检查受网络隔离影响。
- `baseline` 代表原版。`web` 为新前端 Electron，`electron` 为优化后的 Electron，`native` 为 Rust 原生 UI。每个候选需使用独立干净发行目录，不能将编译缓存放入其中。不得重复给同一个包换标签。Tauri 的 Windows WebView2 成本另行测量。

### 独立场景

|参数|动作及样本|
|---|---|
|`probe`|可见 12 秒、隐藏 12 秒、唤回 3 秒。仅检查链路，统计脚本忽略此轮。|
|`short`|进程冷启、就绪后 5 秒、三次开合、观察 10 秒，独立执行三轮。系统文件缓存未清空，启动前会读取文件摘要。|
|`idle`|界面可见，未共享，5 分钟，61 个稳态点。|
|`active`|界面可见，持续刷新并上报，10 分钟，121 个稳态点。未拍屏验证每次重绘。|
|`tray`|发送标准关闭请求，检查窗口已隐藏。15 分钟，181 个稳态点。|
|`cycles`|连续 30 次收起和唤回。每轮隐藏至少 350 ms，恢复后至少停留 500 ms，等待第二实例退出。|
|`reconnect`|首个确认后，模拟服务让上报与验证请求断开 18 秒，至少有一次失败且无确认。恢复后以约 250 ms 间隔观察首个确认，再观察 12 秒。共三轮。检查首个确认时计数只增加 1，无法据此证明整个历史无语义重复。|
|`resident`|收起并持续上报 60 分钟，721 个稳态点。|

`common` 运行除 `probe` 之外所有场景。`default` 运行 `short`、`idle`、`tray`。四个固定时长场景各自先排除 35 秒预热，随后的采样点含首尾边界，默认周期 5 秒，与应用自身定时器分离。示例直接从已保存的结果复核或复测一个场景。

```bash
python3 -B "$lab/summary.py" docs/rewrite/evidence/performance/linux
python3 -B "$lab/bench.py" baseline "$original" "$work/extra" \
  --revision 8334925 --runtime 40.8.0 --scenario tray --round 2
```

`series.sh` 只启动一次顺序运行的本地进程，不注册服务或定时任务。中断时保留 CSV 和状态。新一轮改用新的输出目录，或显式指定新轮号。相同编号禁止覆盖。`summary.py` 可接收多个结果目录，默认汇总已完成的正式轮次。添 `--require-series` 核查每组完整性。缺少行、计数回退、收到图像、应用提前退出、程序或脚本摘要变化均需检查。输出程序摘要、每轮资源分布、组间中位数变化比例、计数差异和证据不足项，无自动通过结论。

### 候选宿主的观测与操作

候选使用同一发布优化级别，只额外开启实验用观测。测试进程传入 `NEKO_BENCH_FD` 可写管道和私有 `NEKO_NEXT_HOME`。仅写单字节事件，`S` 表示采样成功，`s` 表示预热或部分读数缺失，`V` 表示首次可交互或恢复，`H` 表示收起，`Q` 表示退出。只有新宿主能使用这些事件。忽略真实账户配置，不可通过管道更改状态。启动、隐藏、恢复超时或持续采样停止会失败。可见时用 Ctrl+Q 请求退出并记录观测，隐藏时结束独立进程树。退出时延、退出事件补投需另测。

上报场景通过 `--actions` 指定合成操作的 JSON 数组，使用真实 XTest 输入。每步为 `["click", x, y]`、`["key", "Control_L", "Return"]`、`["wait", 600]`、`["type", "origin"]` 或 `["type", "key"]` 等。坐标相对应用窗口左上角。文本只能输入本轮生成的环回地址或公开测试密钥。最后需点击实际确认控件。对每种界面版本分别保存坐标脚本和摘要，先运行 `probe`，禁止硬编码真实服务地址或凭据。

```bash
python3 -B "$lab/bench.py" native "$native" "$work/native-probe" \
  --revision "$revision" --runtime "$runtime" --actions "$steps" --scenario probe
bash "$lab/series.sh" common native "$native" "$work/native" \
  --revision "$revision" --runtime "$runtime" --actions "$steps"
python3 -B "$lab/summary.py" "$work/results" "$work/native" --require-series
```

### 指标口径

1. 进程树覆盖该 PID 命名空间内所有客户端进程，含另起进程组和被 PID 1 接管的子进程，剔除测试驱动、Xvfb 与夹具。按 main、renderer、GPU、zygote、utility 和其他进程分组。保留 zygote 参数但同时具有 `GpuWatchdog`、`VizCompositorTh` 两个线程的 Chromium 进程归 GPU。短生存进程可能漏采，变化中的进程以启动时钟再次校验。扫描耗时见 `scanMs`。
2. 每个采样时刻先汇总所有成员 `/proc/PID/smaps_rollup` 的 `Private_Clean + Private_Dirty`，另列 `Pss`。单位 KiB，除以 1024 得到 MiB。前者反映私有驻留页，后者按共享比例分摊。不得相加。`fds` 是各进程打开的文件描述符总数，与 Windows 句柄不同。
3. `cpuPct = 100 × Δ(utime + stime + cutime + cstime) ÷ CLK_TCK ÷ Δ单调时钟秒数`。一颗逻辑核满载为 100%，多线程可超过 100%，不除以核数。含已回收子进程时间，进程出入导致负差时留空。`groupCpuPct` 同样按单核计，由整个 cgroup 的 `usage_usec` 差计算，含应用、实验辅助程序及并行负载。`groupThrottledMs` 是相邻两次读取间该组累计限流时间差，短时读数有调度抖动。首个稳态点仅用于 CPU 差分起点。
4. 中位数取排序中点，偶数个取中间两项平均。P95 取排序后第 `ceil(0.95 × n)` 项，峰值取实测最大值。统计列明各自的有效样本数。多轮对每轮中位数再取中位数并报告范围。长期趋势为后 20% 样本的中位数减前 20% 样本的中位数，两端样本数向下取整。相对原版和优化版的变化率为 `100 × (候选 ÷ 对照 − 1)`。变化率仅描述样本，需同时检查 `caveats`、包配置和各轮负载。
5. 可见计时从创建进程前到首次检测到有效 X11 顶层窗口，每约 8 ms 查询一次。关闭使用 `WM_DELETE_WINDOW`，唤回通过第二实例。`V` 单独统计，精度受读取管道周期影响。未实际点击桌面托盘，也没有测出用户感知的首帧绘制完成时间。
6. `confirmed/reports` 为模拟服务成功响应数与收到的上报请求数，稳定场景取首尾计数差。它不包含尚未到达服务的失败，也无法证明客户端收到回执。旧版 `system-utils.js` 的 CPU 差值后会发起 `ping`，测试服务返回 404，原版 `api-service.js` 接受任意 HTTP 状态作为可达。Linux 缺少相应 Windows PowerShell 网卡计数器。不能用 `metricProbes` 代替成功采样数。新宿主采样率用 `samplesValid / (samplesValid + samplesIncomplete)`，分母为空时报告未知。

### 交接复测

原版 `8334925` 在创建窗口后 1.8 秒再次执行显示。如果在首次可操作时立刻收起，首条隐藏记录之后 5 秒窗口重新出现。测试器在预热阶段报错并停止，未把弹回的窗口当作后台。独立用真实 BrowserWindow 重演的时间点为 152 ms 首显、558 ms 收起、1,877 ms 自动再现。

据此从 `eb2b8f7` 的测量器修订一次启动步骤。所有版本都先在就绪后保持可见 3 秒，再收起一次。保持原有 35 秒预热以及每个样本对窗口映射的检查。未改变被测原版。首批短测和空闲保留为独立先导数据，正式组使用同一修订后脚本重新实测，不混用两轮摘要。首轮实时中断或托盘弹回的数据均未计入稳定段。

### 新版的同负载操作

使用 `npm run build:next:linux -- --bench --keep-window` 生成 `dist/bench-keep/linux-unpacked/neko-next`，省略 `--keep-window` 生成 `dist/bench-release/linux-unpacked/neko-next`。分别传入 `web`、`electron` 以及 `--actions scripts/performance/linux/web.json`。同一 [输入序列](../../scripts/performance/linux/web.json) 在 1280 × 840 窗口按 Ctrl + Enter，填写隔离服务地址与合成密钥，经过真实验证页，手动只勾选设备状态后开始。未绕过确认、读取用户输入或改动生产时钟。默认体验组不执行该序列。

两份发行目录来自 `2bfe589`。在独立隔离显示上先各试一次，保留窗口版通过上报、收窗、重新启动唤回和退出，释放窗口版通过断线、单次恢复与退出。预检不计入正式数据。

## 第一批可以逐行复查的正式组

|候选|版本|完整场景|原始读数|共同组一小时的确认响应|
|---|---|---:|---:|---:|
|[原版](evidence/performance/series/linux-baseline.zip)|`8334925`|16|1,744|357|
|[保留窗口的新版](evidence/performance/series/linux-web.zip)|`eedf5c1`|16|1,751|359|

这批为先导试验之后的独立发行构建。两者使用同一采集脚本。实际确认次数、启动时的授权步骤与原版探测任务存在差异。每包保留 16 对 CSV 和 JSON、当时的汇总及外部清单副本。原始列为 Linux 指标，隐藏窗口也未连接桌面托盘宿主。先核对[摘要](evidence/performance/series/SHA256SUMS)，再用[独立复算脚本](../../scripts/performance/archive/README.md)重算单候选汇总。可复算不代表符合性能目标。
