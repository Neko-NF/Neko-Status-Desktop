# 托管 Windows 长测记录

`series.jsonl` 每行一个对象，启动前清空**进程的继承环境**，不清空已有结果目录。只保留本表列出的枚举、整数、提交号和系统版本。下面用 `|` 表示可选值。

|kind|字段|语义|
|---|---|---|
|host|schema 3, mode Probe / Full / Soak, revision 40 位小写提交, logical, ramMiB, build, pwsh, periodMs 1000|同一文件来自一台临时主机。二进制摘要、显示与环境另放 metadata.json。|
|start|variant Baseline / Web / Electron / Tauri / Native, group default / common, round|新进程、新目录、新回环服务。|
|tick|[原始 tick](../hosted/Driver.ps1) 与 job 字段|稳态才有非空 phaseStartMs。以 atMs 对齐单调时钟。|
|action|phase launch / pair / hide / reopen / recover / exit, ms, visibleMs, atMs|首次符合可操作条件的时间与首次可见时间分别报告。无可见时间用 -1。|
|phase|name idle / active / tray / resident, startMs, durationMs, atMs, counts, confirmedMs|在每个稳态段末写入。counts 是段内服务端计数差。confirmedMs 是确认被采集器首次观测到的毫秒偏移数组。前两项可见，后两项隐藏。|
|end|success, failure, atMs, ownerExit, forwards, counts|包含整个会话计数。failure 为 null 或固定的 ASCII 类别，ownerExit 可为 null。|

counts 固定包含 reports、confirmed、images、exits、metricProbes、authorizations、metadata、unexpected。均为非负整数。授权检查未通过时不应计为一次状态 POST。网络中断时分别记录连接失败事件与最终的确认。所有配置从空白开始，仅明确选择的共同负载进入分享。

|模式|轮次|稳态与操作|
|---|---|---|
|Probe|两组各一轮|default 为 idle、tray，common 为 active、tray。每段 6 秒，一次收起和唤回。只验证流程。|
|Full|两组各三轮|首轮 default 空闲 300 秒、托盘 900 秒，common 空闲 300 秒、实时 600 秒、托盘 900 秒。后两轮只测短场景。每轮一次收起唤回，共同负载首轮合计 30 次，另断开并恢复 3 次。|
|Soak|仅 common 一轮|收起后连续驻留 3,600 秒，一次唤回。独立临时主机，不能和 Full 的绝对值相减。|

`node scripts/performance/series/summary.mjs <结果目录>` 读取原始记录并生成 `summary.json` 与 `summary.md`。比较要求同一文件、同一阶段、可核验的进程归属、窗口状态、有效样本和运行时长。程序目录、屏幕尺寸、显示比例、工具版本等匿名元数据另存，排除路径、环境变量、用户、进程标识、命令行与请求内容。

## 记录顺序和判定

第三版新增 job，可为 null，表示无法获取计时。成功时含 at100ns（单调时间）、total100ns（含退出进程的用户态与内核态时间总和）、created、active、matched。后者仅在本次作业内成员与独立归属的进程集合相等时为真，进程号不写入文件。集合不匹配、采样失败均剔除该点与相邻两段 CPU 时间，禁止改用瞬时数据补空缺。CPU 百分比按累计时间差除以相邻采样时间差和逻辑处理器数。PerfProc 瞬时结果保留作独立对照。退出时连续两次核对两套观测都已归零。第二版及以前的短探针仍按原口径解释。

第二版探针在共同负载的每个稳态采样点单独读取回环服务计数，以约 1 秒精度记录确认分布，不取请求内容。统计最长间隔含首尾。长段确认数须达到预期的 90%，请求数不得超过预期加一，最长间隔不得超过 25 秒。每轮首次隐藏至重开前至少出现一条新确认。原版明确关闭时应有且只有一条退出事件。新端定向会话结束消息不应发送用户退出事件。旧版格式仅用于短探针诊断，不支持完整长段结论。

- 外层轮次递增，每轮轮换候选顺序。每个候选先 default 再 common，Soak 只有 common。为便于探针诊断，解析器只要求每个预期的 variant、group、round 组合出现一次，不强制物理排序。失败会话提前结束，计划中的其他独立会话可以继续。
- 稳态 tick.phase 等于 name，非稳态名称使用 launch、pair、settle、hide、grace、reopen、exit、drain、outage、recover、cycle。动作在完成时记录。launch 与每次 reopen 的 visibleMs 为首次可见，ms 为可交互，均需非负。其余动作 visibleMs 可为 -1，ms 始终要求非负。
- 成功顺序为 launch，只有 common 且非 Baseline 需要一次 pair，然后为模式规定的可见阶段，hide，托盘稳态（短轮只有等待时间），reopen。Full common 第一轮再重复 29 组 hide、reopen，随后 3 次 recover。最后 exit 并确认清空。默认未分享，禁止报告。共同负载至少收到一次确认且整个会话禁止图片、意外请求。人为掉线将导致少量未确认。阶段短于 10 秒时不要求有新的确认。长期段列出按 10 秒间隔预期和实际确认数，短缺提示核查。
- 未完成或不符合稳态质量的记录需保留统计、非零退出。单纯性能目标未达不标作采集失败。Full 对应相同条件比较 Baseline 与优化后 Electron 的托盘与主界面专用工作集降幅（目标 40% 和 20%），冷启与首个释放后重开的可交互回退不超过 10%。Probe 只验流程，Soak 看增长和 60 分钟驻留，无首启/重开挑战。
