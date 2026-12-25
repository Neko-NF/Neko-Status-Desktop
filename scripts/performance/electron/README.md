# Windows 双版本预检

只有向 `rewrite-v2` 推送 [plan.json](plan.json) 的变更才触发[工作流](../../../.github/workflows/electron-measure.yml)。复测时递增 `attempt`。`stage` 选 `Probe` 会先跑约 4 分钟的四会话预检，再做环境探测，另计构建和排队。选 `Environment` 可跳过旧版检出、依赖安装和应用构建，仅探测本机命令解析。

同一台一次性 Windows x64 主机依次运行 [8334925 隔离构建](../baseline/README.md) 与当前 Electron ZIP。每版先测默认未分享，再测仅分享设备状态。各轮均使用新目录、合成密钥与本机服务。沿用[原测量流程](../series/README.md)的窗口操作、后台确认、进程归属和清空检查。前台与托盘各测 6 秒，中间等待 24 秒。**这只能验证流程，无法判定 10 秒发送节奏、故障恢复或节省比例。**

下载 `electron-probe` 后，在空目录中仅放入 `series.jsonl`，从仓库根执行 `node scripts/performance/electron/summary.mjs <目录>`。退出码 0 表示四轮均满足原有逐轮条件，1 表示缺轮或未通过，2 表示格式或读写错误。检查 `summary.json` 的 `failure`、`warnings` 与 `metadata.json` 中的版本、摘要、窗口尺寸。双版本结果不替代五组完整测量。

## 独立探测 Windows PowerShell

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
