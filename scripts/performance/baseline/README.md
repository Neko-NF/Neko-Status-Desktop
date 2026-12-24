# Windows 原版隔离基准

仅在一次性 GitHub 托管 Windows x64 环境运行比较包。源码固定为 `83349259253ccdaaab290e7cbca887b918c30f71`。这个入口只能测经过隔离的桌面行为，禁止安装、发布、连接真实服务或在个人桌面试跑。

## 准备

在当前仓库运行以下命令。`$old` 指向另一份已核验提交的临时检出，打包前在该目录完成 `npm ci`，不要用 `npm start`。首两条也可在无桌面环境执行，不需要旧版依赖。

```powershell
node --test scripts/performance/baseline/baseline.test.mjs
node scripts/performance/baseline/prepare.mjs --check "$old"
node scripts/performance/baseline/prepare.mjs "$old"
```

打包命令会重跑 `--check`。预检核对 `src`、`assets`、`package.json` 和锁文件摘要，允许文本 CRLF。校验通过后，只给旧版 `api-service.js` 提供假配置、替身模块和受限回环传输，检查探测、报告、退出回执及硬件脚本白名单。预检不启动 Electron。

打包使用旧版锁定的 Electron 及 builder，临时加入 `entry.cjs`、`policy.cjs` 和独立的打包配置，结束后移除这三个文件。只生成 `$old/dist/win-unpacked/NekoStatus.exe` 所在目录，保留原版主进程和渲染器，排除停用的 Activity Agent。必须等脚本成功核对 ASAR 入口、注入文件和原版核心文件后才能启动。失败时丢弃整份临时检出，不要运行残留产物。

## 每轮控制

1. 启动 `node scripts/performance/baseline/fixture.mjs`，重定向标准输入和输出。首行是形如 `http://127.0.0.1:42831` 的随机回环地址，原样传递，不加斜杠。用 `New-HostedStartInfo` 的 Electron 分支创建子进程环境，保留其 Chromium 网络限制。父进程必须先核对 Windows x64、`GITHUB_ACTIONS=true`、`RUNNER_OS=Windows` 和 `RUNNER_ENVIRONMENT=github-hosted`，仅此时传 `NEKO_BASELINE_HOSTED=1`。设置 `NEKO_BASELINE_ORIGIN` 为首行，`NEKO_BASELINE_MODE` 取 `default` 或 `common`。不要传 CI 凭据、调试开关或自启参数。
2. 每轮创建全新的 `neko-hosted-*` 目录及 `APPDATA`、`LOCALAPPDATA`、`TEMP` 子目录。工作目录和 `NEKO_NEXT_HOME` 指向本轮根目录，`TEMP`、`TMP` 都指向其 `TEMP` 子目录。传入唯一的 `--user-data-dir=<NEKO_NEXT_HOME>\runtime`。在 Electron 40 原生启动阶段保留一次性系统账户的 `USERPROFILE`、`APPDATA`、`LOCALAPPDATA`、`HOMEDRIVE`、`HOMEPATH`，提前改写可能导致 ASAR 加载前失败。
3. 仅观察本轮所属进程的 `Neko Status - 仪表盘` 窗口。首显后至少保留 4 秒稳定期，跨过旧版 1.8 秒的显示兜底。首次 `WM_CLOSE` 收到托盘。用相同启动参数与目录再启动一次，等待第二个进程转交单实例信号并正常退出，确认原窗口恢复。二次启动不会读取或重写原配置。
4. 创建空文件 `<NEKO_NEXT_HOME>/baseline.exit`，再向同一窗口发 `WM_CLOSE`。该标志只改变旧版读取的关闭动作，仍走旧版 `window_close` 退出和收据逻辑。等待进程树结束后读取计数并发送 `quit`。任何阶段失败都要结束本轮进程、关闭夹具并清理临时目录。

每条控制命令单独占一行。`counts`、`offline`、`online` 各回应一行 JSON 数字计数。`offline` 仅中断报告和验证连接，探测保持可用，以免原版回退到空报告。`quit` 无响应行，有意外请求时退出码非零。不要把这个故障场景解释为整机断网。

| 模式 | 可观察结果 |
| --- | --- |
| `default` | 无密钥、无自动上报。仅允许 `GET /api/v1/auth/ping`，约 8.5 秒起每 5 秒一次，另有启动探测。报告、元数据、验证和退出事件均为零。 |
| `common` | 固定合成密钥，约 1.5 秒后启动，上一轮完成后等 10 秒再报。允许 `POST /api/v2/status/report`、`POST /api/device/meta` 和 `POST /api/v2/status/lifecycle`。正常场景应有 `reports = confirmed > 0`，主动退出收到一次 `exits`。 |

`metricProbes`、`metadata` 分开计数。为便于共用夹具，候选客户端可在 `/api/device/validate` 做验证，计入 `authorizations`。原版入口不放行此请求。两种模式均要求 `images = unexpected = 0`。`confirmed` 统计夹具接受的报告，窗口可见与服务端计数都不能代替交互完成时间。

## 隔离与解释范围

- `NEKO_BASELINE_HOSTED` 是父进程核验后的无密钥标志，本身无法证明宿主身份。入口核对 Chromium 生效的 `user-data-dir` 和本轮目录后，在加载任何原版模块前同步重置五项系统账户变量及 `HOME`。旧代码看到的主目录只指向本轮目录。Electron `appData` 使用本轮 `APPDATA`，`sessionData` 使用 `runtime`，`userData` 和 `NEKO_USER_DATA_DIR` 使用新建的 `baseline-profile`。不从系统账户迁移、读取或写回旧版配置。
- 入口在导入旧主程序前替换前台窗口、媒体、空闲时间、截图、主机名和报告指纹。应用内禁止快捷方式、注册表写入、登录启动、通知、更新安装、OBS 连接、桌面导出和 Agent 管道。渲染器只放行包内文件及内存资源。主进程只向指定回环地址发送通过字段校验的请求，并拒绝重定向。
- 保留电池及网卡计数器脚本、权限自检中的 PowerShell 自查和原应用定时器。统计进程开销时注明是否覆盖短命子进程。这些隔离措施会改变开销，比较包不能代表原始安装体积、真实采集成本或完整发行行为。此处只做应用级隔离，不能替代一次性宿主。
- 只保留脱敏计数、耗时、资源指标和构建摘要。禁止上传运行目录、原始日志、应用包、请求、地址及临时配置。此检查不覆盖部署端未结问题。
