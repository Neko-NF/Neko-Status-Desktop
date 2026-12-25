# Tauri 在 Linux 上的 WebKitGTK 预验证

**仅完成隔离预检，每项一轮。** 未运行这条路线的正式长测。不能用这些数字推断 Windows WebView2 的专用工作集、Private Bytes 或正式达标情况。部署端未结问题检查未完成。

[原始数据](../../scripts/performance/webkit/preflight/)取自 2026-12-24 UTC，基线提交 `befb70d` 上当时未提交的工作区。实际测量的是单独冻结的 release + bench 二进制，SHA-256 为 `b8effa5542af3b93990db654db5473f6a04629583b150812b5b3cf3e985ff03c`。文件 9,108,280 字节，不含系统 GTK、WebKit 与测试用挂载工具。Tauri 2.13.1、WebKitGTK 2.52.6、Debian 13 x86-64，4 核 cgroup 配额，16 GiB 上限，其他工作并行。冷启动从创建进程计起，未清空文件缓存。

|共同负载|秒数 / 快照数|冷显 / 可操作 ms|成功响应 / 上报|有效 / 不完整采样|私有驻留 / PSS 中位数 MiB|
|---|---|---|---|---|---|
|探测|34.538 / 19|283.92 / 975.91|3 / 3|6 / 1|134.027 / 189.774|
|短测|25.847 / 19|387.10 / 1143.59|2 / 2|5 / 1|134.414 / 190.188|
|断线恢复|43.796 / 56|215.52 / 832.72|3 / 3|8 / 1|133.438 / 189.149|

各轮图像请求均为零，退出事件均已观察。探测隐藏的 12 秒内有效采样增加 3 次，确认增加 1 次。隐藏时间短于 20 秒释放宽限期，不能说明释放后的长期占用。短测三次唤回可见中位数 129.67 ms，可操作中位数 163.96 ms，范围 121.19–178.57 ms。断线 18.383 秒，计入验证和上报的失败尝试共 2 次，恢复 6.181 秒首次多 1 次确认，随后 12 秒再多 1 次。确认数不证明整段没有语义重复。重连轮组 CPU 中位数 205.385% 反映并行负载，短采样差分有噪声。

## 哪些成本计入应用

[适配器](../../scripts/performance/webkit/measure.py)沿用 [Linux 驱动](performance-linux.md) 的 Run、Family、XTest、环回服务、事件计数、窗口尺寸、周期和时长。外层沿用 [Tauri 冒烟](../../scripts/tauri-lab/smoke.py) 的 Bubblewrap 和独立 tmpfs，原脚本内的 :88 使用全新的文件系统套接字与网络命名空间。PID 1 核实只剩环回接口、主机名与能力撤销。只用合成身份、临时 HOME/XDG、无会话总线的 Xvfb。没有关闭沙箱。外层隔离器在受测 PID 空间外，仅属实验设施。

- [分类](../../scripts/performance/webkit/engine.py)按可执行文件身份确认实际宿主。PID 空间内除驱动、Xvfb、固定夹具外全部计入，改父进程或无法分类也不扣除。94 个快照均看到主进程、WebKit 渲染、WebKit 网络和 GTK 挂载包装器 bwrap 各一个。没有另见 GPU、D-Bus 代理、独立沙箱或其他 X11 常驻子进程。短命进程可能落在快照之间，无法据此断言引擎内部隔离方式。
- 短测按每个时刻先减去主进程再取中位，若只看主进程会漏掉 **89.668 MiB** 私有驻留。其中包装器中位 0.145 MiB 已计入总量。驱动、Xvfb、Node 夹具单列，短测各自私有中位 15.582、23.324、17.926 MiB，未计入应用。额外读取它们的 rollup 计入扫描时间，短测中位 10.37 ms。不同指标的中位数不可相加。
- 复用 web.json 的 11 步真实配对与确认。按冒烟测试逐字符等待 60 ms，非等待动作后额外 200 ms。五位端口时脚本固定等待约 5.88 秒，原版 2.08 秒，首个配对回执不可横比。按虚拟屏幕软件绘制设置关闭 DMA-BUF 渲染和合成模式，未修改采样与上报周期。原版 Electron 图形栈不同，独立报告，避免混算。

## 复核与复跑

仓库根运行。复核已存样本无需启动任何应用。

```bash
lab=scripts/performance/webkit
python3 -B -m unittest discover -s "$lab" -p 'test_*.py'
python3 -B "$lab/report.py" --preflight "$lab/preflight"
```

复跑需要 [Linux 实验依赖](performance-linux.md) 和 Bubblewrap。有系统 WebKitGTK 的机器可省略 `--runner`，与当前包装器结果分开保存。程序独占发行目录，结果另选目录，均放在 /tmp 外。下列变量对应本次实验机的临时副本。更换构建时一并更换 revision、runtime 和结果目录。

```bash
source .codex-dev-logs/env
export LD_LIBRARY_PATH=/workspace/scratch/neko-tauri-target/tools/local/usr/lib/x86_64-linux-gnu:$LD_LIBRARY_PATH
lab=scripts/performance/webkit
work=/workspace/scratch/tauri-performance
program="$work/bin-b8effa5/NekoNextTauri"
flags=(--runner /workspace/scratch/gtk/run --revision befb70d --runtime 2.13.1+WebKit2.52.6)
for step in probe short reconnect; do
  python3 -B "$lab/measure.py" "$program" "$work/new-probe" "${flags[@]}" --scenario "$step" || break
done
python3 -B "$lab/report.py" --preflight "$work/new-probe"
```

正式连续运行命令如下。默认五秒采样，短测和重连各三轮，其余时长及启动顺序与原 Linux 脚本一致。独立的正式目录不混入先导结果。

```bash
bash "$lab/series.sh" common "$program" "$work/formal" "${flags[@]}" &&
bash "$lab/series.sh" default "$program" "$work/formal" "${flags[@]}" &&
python3 -B "$lab/report.py" "$work/formal" --require-series
```
