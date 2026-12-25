# Windows 同机测量证据

此工具离线处理已完成的 GitHub 托管合成测量。Probe 固定在 `40059ac` 的第三次探针，Full 和 Soak 只接受运行 `51665214788` 对应的 `39cc6ea` 构建提交和已审核的 26 个采集脚本摘要。Full 与 Soak 分别归档，不能把两台主机的数据合成同机对照。

在项目根目录使用 Linux 和 Node 24。将 `INPUT` 设为一个已核准、已停止写入的任务解包目录，`WORK` 为独立私有目录，`MODE` 取 `Probe`、`Full` 或 `Soak`，仅用于命名。以输出回执中的实际模式核对任务。每次使用新文件名和新解包目录。

```sh
tool=scripts/performance/windows-evidence
archive="$WORK/$MODE.json.gz"
node "$tool/archive.mjs" pack "$INPUT" "$archive"
node "$tool/archive.mjs" verify "$archive"
node "$tool/archive.mjs" extract "$archive" "$WORK/$MODE"
```

- 原始目录必须恰好包含 `series.jsonl`、`metadata.json`、`summary.json` 和 `summary.md` 四份普通文件。原始输入、脚本和清单由受信来源独立取得。回执列出归档和各成员 SHA-256，归档摘要请在独立的开发日志中保留。提交号和摘要匹配本身无法认证发送方。
- 每份归档是一个 gzip 流，解压所得 JSON 对象的四个固定键为上述文件名，值为原始 UTF-8 文本，保留 CRLF 和 LF。包内不附加源目录、临时路径或本次复核结果。元数据只允许固定的工具相对路径标签、已知处理器型号与受限版本、摘要、数量及画面参数。拒绝未知字段、未登记标签、路径替换、软硬链接和载荷夹带。复核时重新压缩比对字节，使用同一 Node 和 zlib 工具链。
- `extract` 验证后才写入新目录。原件置于 `raw/`。复用 [现行统计](../series/summary.mjs)，将复算的 JSON、Markdown、回执及计时拆分置于 `review/`。原报告必须与按原口径还原的 JSON 和 Markdown 逐字节吻合。校验失败时保留输入，在独立目录核对旧版格式差异。
- 退出码 2 表示无法验证输入或写入。退出码 1 表示保留了不合格的测量。退出码 0 仅说明流程和覆盖符合现有规则。是否可比较看 `comparable`，是否达到各项目标看复算报告中每个 `verdict`。Probe 仅验证流程，Soak 只观察驻留。
- `timings.json` 的 `launchReadyMs` 量到首页主控件首次就绪。共同任务中，原版启动时已经配置上报，新端另有独立 `pairReadyMs`。从启动算起的 `observedByMs` 取原版启动动作或新端配对动作的记录时间，是辅助功能核验完成的观测上界，不能当成用户操作速度或服务端首次回执。Full 共同首轮的 30 次完整、合格恢复按第 1、10、20、30 次长等待和其余 26 次短等待拆分。分组依据为计划轮次，不能据此证明窗口已经释放。

## 复核测试

仅将已完成的第三次探针传给测试。测试在权限 0700 的 `WORK` 下创建新子目录。涵盖归档往返、字节一致、隐私字段、旧汇总、计时分组和 18,005 行的解析边界。大样本解析检查不产生新的性能测量。

```sh
node scripts/performance/windows-evidence/check.mjs dist/ci/probe3 "$WORK"
```
