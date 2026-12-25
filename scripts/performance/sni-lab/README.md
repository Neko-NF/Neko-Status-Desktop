# 同机托盘测量

只用 [SNI Lab 工作流](../../../.github/workflows/sni-lab.yml) 的独立 `rewrite-v2-lab` 试验分支。推送只在工作流本身或 [plan.txt](plan.txt) 发生变化时触发。若先创建了含全部文件的新分支而没有产生匹配的变更，后续可在该分支提交一次工作流说明修订。

默认 `probe` 用同一个临时 Linux 环境，按相反顺序各跑一次原生 Rust 和收窗释放的 Electron，分别验证设备状态分享和默认本机态。两端都使用带事件计数的发布构建。每轮检查托盘注册、菜单、前台采样、收窗 32 秒、第二实例唤回、可交互信号和退出。检查 Electron 从可见的渲染进程到隐藏 26 秒后的释放，再到唤回后重建。每轮预检的 29 个观察点只说明这条流程是否跑通。

本次 Electron 40.8.0 的渲染进程实际沿用了 `--type=zygote`。在[第二轮探针](https://github.com/Neko-NF/Neko-Status-Desktop/actions/runs/51690237282)中，渲染进程有 `Chrome_ChildIOT` 和 `Compositor`，GPU 进程有 `GpuWatchdog` 和 `VizCompositorTh`，普通工具进程只有第一个标志。先按原有双标志识别 GPU，仅对同时具有两个渲染线程标志且没有 GPU 或工具进程特征的 zygote 记为渲染器。隐藏后还要求渲染、zygote 与未分类进程的总数下降。进程树开销始终全计，不能与旧归档按角色直接比较。

预检通过后，若要采集完整序列，在同一分支单独提交将 `plan.txt` 改为一行 `full` 并以 LF 结尾。会重新预检，随后同机串行测量两端共 32 轮。短测、收放和断线归入 `quick`，稳态归入 `steady`，每端一小时后台归入 `resident`。最后的 `complete` 汇合这三段并重新核验，不含预检。正式采样沿用[原有 Linux 时长与统计口径](../../../docs/rewrite/performance-linux.md)。预计含构建约 4 至 5 小时，工作流上限 345 分钟。不要将其他运行的阶段拼接进来。

## 隔离与失败

在 GitHub 托管的 Ubuntu 22.04 上构建。准备步骤仅下载依赖，将 Ubuntu 签名归档中的补充工具、库和中文字体解包到临时目录。外层 bubblewrap 提供私有会话总线与内存中的托盘观察器。内层另建进程和网络命名空间，仅启用回环，用专属 Xvfb、合成配置和本地模拟服务走实际确认流程。两端均不连接真实服务。没有可用的非特权嵌套命名空间时停止，禁止为此更改 AppArmor、内核策略或关闭浏览器沙箱。

每阶段完成并通过复核后独立上传，保留 7 天。失败时先按日志中的最后一个阶段和用例标签定位问题。只保留此前已经通过核验的阶段，修复后从头重跑。没有 `complete` 就没有完整序列。工作流不上传程序、用户目录、输入内容、截图、原始日志或中断的样本。

## 下载后复核

从成功步骤的日志取 `Verified SNI stage` 行末的清单 SHA-256，另从运行信息取 40 位提交号。在对应提交的受信代码目录运行，解包目录应直接包含 `manifest.json`、`summary.json` 和 `samples/`。

```sh
python3 -IB scripts/performance/sni-lab/audit.py "$extracted" \
  --phase probe --revision "$revision" --manifest-sha256 "$manifest_sha256"
```

用相应阶段名复核其他包。检查器从受信代码重算驱动、交互与服务摘要，核对样本全集、生命周期、托盘状态和构建身份，并从原始数字重新汇总。清单摘要的可信来源是工作流日志。仅凭归档本身无法证明运行环境或二进制来源。完整汇总中的 `caveats` 仍需逐项检查，面板和总线成本另列在各轮 `sni.excludedSupport`。该数据只支持同一台临时机上的 Linux 两端比较，不与无面板、Windows 或历史版本的归档混算。
