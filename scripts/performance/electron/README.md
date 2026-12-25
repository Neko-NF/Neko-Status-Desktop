# Windows Electron 测量

只有向 `rewrite-v2` 推送 [plan.json](plan.json) 的变更才触发[工作流](../../../.github/workflows/electron-measure.yml)。复测时递增 `attempt`。`stage` 选 `Probe` 会先跑约 4 分钟的四会话预检，再做环境探测，另计构建和排队。选 `Environment` 可跳过旧版检出、依赖安装和应用构建，仅探测本机命令解析。

## 双版本预检

同一台一次性 Windows x64 主机依次运行 [8334925 隔离构建](../baseline/README.md) 与当前 Electron ZIP。每版先测默认未分享，再测仅分享设备状态。各轮均使用新目录、合成密钥与本机服务。沿用[原测量流程](../series/README.md)的窗口操作、后台确认、进程归属和清空检查。前台与托盘各测 6 秒，中间等待 24 秒。**这只能验证流程，无法判定 10 秒发送节奏、故障恢复或节省比例。**

下载 `electron-probe` 后，在空目录中仅放入 `series.jsonl`，从仓库根执行 `node scripts/performance/electron/summary.mjs <目录>`。退出码 0 表示四轮均满足原有逐轮条件，1 表示缺轮或未通过，2 表示格式或读写错误。检查 `summary.json` 的 `failure`、`warnings` 与 `metadata.json` 中的版本、摘要、窗口尺寸。双版本结果不替代五组完整测量。

## 三组长测

`stage` 选 `Long` 会并行申请两台一次性 Windows x64 主机。每台串行运行原版隔离构建 `Baseline`、新版留窗 `Web` 和新版释放 `Electron`。后两组来自同一提交，[逐文件检查](../series/verify-pair.mjs)要求两个 ASAR 只在 `main.cjs` 的 `hide()` 段有差异。释放版隐藏 20 秒后销毁窗口。两版均不启用调试管道。机器间的数字分开解释。

| 产物 | 观测内容 |
|---|---|
| `electron-Full` | 18 会话，三个轮次轮换首个程序，每版依次运行默认与分享组。首轮包含 5 分钟空闲、15 分钟托盘，分享组另测 10 分钟实时、共 30 次开合和 3 次断线恢复。后两轮复测首次打开与唤回。 |
| `electron-Soak` | 3 会话，每版仅分享设备状态，收起后预留 24 秒，再连续观察 60 分钟。 |

两组任务各约 3 小时，均按秒采样，沿用原[逐会话判定](../series/summary.mjs)及[覆盖要求](../series/metrics.mjs)。没有关闭旧版硬件查询或补发报告。旧版分享启动包含首次报告，新版从未配对界面启动。授权、硬件探测和退出流程也有差异。

只把 `series.jsonl` 放在空目录，用 `node scripts/performance/electron/long.mjs <目录> Full` 或末尾换成 `Soak` 重算。退出码与预检相同。检查 `summary.json` 中的 `qualified` 与各 `pairs` 条目。逐轮检查成功后，仍要核对同一组每段报告数和确认数的双向差异均不超过一次。两种新版还核对授权次数。对照时同时检查后台所有可归属样本中留窗版有渲染进程、释放版无渲染进程。失败组留存原因及原始读数，另两组的有效观测无法抵消失败。两项任务互不取消，测量后独立收集环境诊断。

## 独立探测 Windows PowerShell

[第二轮](https://github.com/Neko-NF/Neko-Status-Desktop/actions/runs/51786287537)仍在 `windows-latest` 上执行。[原始归档](../../../docs/rewrite/evidence/performance/series/windows-probe-e8e6114.zip)含 4 个合格预检会话和 9 组独立探测。首个隔离子进程进入脚本前约 0.19 秒，查找 Get-CimInstance 命令用时 23.021 秒。复用同一目录为 18.000 秒，用一次性账户的正常目录为 18.072 秒。改为显式导入 CimCmdlets 用时 19.366 秒。单查网卡命令也需 21.573 秒。多数时间消耗在进程 CPU 上，没有执行硬件查询。不能把超时简单归因于临时目录、模块搜索路径或等待设备响应。

[第三轮](https://github.com/Neko-NF/Neko-Status-Desktop/actions/runs/51787950882)仅用 `Environment` 在 `windows-2022` 上检查同一脚本，不安装客户端、不改系统设置。[9 组记录](../../../docs/rewrite/evidence/performance/series/windows-environment-925b67e.zip)中初次查询用时 18.123 秒，重复查询 11.272 秒，显式导入 11.285 秒，均超过旧版的 8 秒上限。第四轮在 `windows-latest` 保留旧版原有超时与调度。一旦实际任务节奏不同，旧版数据只用于分析偏差。不要跨主机相减工作集。

在全新的 GitHub 托管 Windows x64 工作机上，单独入口为 `pwsh -NoProfile -NonInteractive -File scripts/performance/electron/Environment.ps1`。只用 Node 22 和系统组件。它在被测应用全部结束后执行。首轮 [51783490310](https://github.com/Neko-NF/Neko-Status-Desktop/actions/runs/51783490310) 五次对照都在 `Get-Command Get-CimInstance` 返回前超时，指定系统模块目录或关闭标准输入均未解决。第二轮仅对独立探测延长超时，首次 45 秒，其余每次 25 秒。旧版仍为 8 秒。

[启动器](../hosted/Driver.ps1)先清空环境，再给 Electron 传入白名单及一次性账户的系统目录映射。旧版 [folder](../baseline/policy.cjs) 在业务模块加载前改用隔离目录。探测重用这两步，另对白名单做一次筛选。Windows PowerShell 使用绝对系统路径和 `-NoProfile -NonInteractive`。不调用硬件查询，不访问网络或命令历史。

| `environment.json` 的样本 | 条件 |
|---|---|
| `isolated` / `repeat` | 旧版隔离目录和环境。第二次复用相同目录，观察重复启动。 |
| `systemCwd` | 新隔离目录，工作目录换成 Windows 的 System32。 |
| `profile` / `localData` | 分别只恢复一次性账户的用户主目录映射或本地应用数据目录。 |
| `runner` / `runnerSystem` | 恢复五项账户目录映射，工作目录分别为隔离根、System32。保留临时文件隔离。 |
| `explicit` | 隔离环境，按系统清单路径显式导入 CimCmdlets 和 NetAdapter，再查找对应命令。 |
| `adapter` | 隔离环境，直接查找网卡命令，跳过前两个命令。 |

`elapsedMs` 包含进程启动和退出，`firstOutputMs` 是 Node 收到首批输出的时间。`marks` 的 `atMs` 从 PowerShell 脚本开始算，`cpuMs` 是该进程累计 CPU 时间。相邻标记做差可定位耗时。超时时 `last` 仅表示最后看到的标记。不同进程可能共享系统缓存，命令解析结果无法单独证明历史电池查询的耗时原因。
