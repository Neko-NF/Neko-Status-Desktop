# Windows 双版本预检

只有向 `rewrite-v2` 推送 [plan.json](plan.json) 的变更才触发[工作流](../../../.github/workflows/electron-measure.yml)。仅支持 `Probe`。复测时递增 `attempt`。测量约 4 分钟，另计构建和排队。

同一台一次性 Windows x64 主机依次运行 [8334925 隔离构建](../baseline/README.md) 与当前 Electron ZIP。每版先测默认未分享，再测仅分享设备状态。各轮均使用新目录、合成密钥与本机服务。沿用[原测量流程](../series/README.md)的窗口操作、后台确认、进程归属和清空检查。前台与托盘各测 6 秒，中间等待 24 秒。**这只能验证流程，无法判定 10 秒发送节奏、故障恢复或节省比例。**

下载 `electron-probe` 后，在空目录中仅放入 `series.jsonl`，从仓库根执行 `node scripts/performance/electron/summary.mjs <目录>`。退出码 0 表示四轮均满足原有逐轮条件，1 表示缺轮或未通过，2 表示格式或读写错误。检查 `summary.json` 的 `failure`、`warnings` 与 `metadata.json` 中的版本、摘要、窗口尺寸。双版本结果不替代五组完整测量。

最后由独立 Node 子进程复用隔离环境，按旧版相同的 Windows PowerShell 参数和 8 秒超时探测命令解析。只执行 `Get-Command`，不读取电池或网卡。查看 `environment.json` 中五次记录。

- `systemModules` 指定系统自带的 Windows PowerShell 模块目录，关闭时不传 `PSModulePath`。`closeInput` 控制是否立即结束标准输入。首尾两次均保持旧版调用方式。
- `last` 表示最后完成的步骤，从 `none`、`enter`、`encoding` 到 `cim`、`wmi`、`adapter`。结合 `status` 与 `elapsedMs` 判断超时发生在哪一步附近。

此探测与应用计时分开，结果不改变任何客户端配置或逐轮判定。若五次都很快，仍需检查实际硬件查询和 Electron 下的子进程环境。单次对照不能证明历史超时原因。
