# Electron 在 Windows 上的常驻成本与唤回时间

## 预览包 6bfd67c

在 [Windows 10.0.26100 临时主机](https://github.com/Neko-NF/Neko-Status-Desktop/actions/runs/51790254823)上，从 ZIP 解压启动，验证了四档缩放下的键盘配对、滚动、单独授权设备状态、收起、再次启动唤回及暂停。另在安装版验证了同版升级、中断后的恢复、登录项冲突和卸载时保留个人资料。当前用户安装路径及更新方式见[使用手册](electron.md)。

| Electron 缩放 | 初次打开的客户区 | 唤回后客户区 | 服务确认数 |
|---|---:|---:|---:|
| 100% | 344 × 401 | 344 × 401 | 1 |
| 125% | 348 × 410 | 350 × 411 | 1 |
| 150% | 350 × 414 | 351 × 414 | 1 |
| 200% | 352 × 341 | 352 × 341 | 3 |

[首轮记录](evidence/performance/series/windows-scale-ad4ef17.json)中，125% 的配对页在键盘滚动检查中超时。原来的检查把两个取整后的高度相减，再与实际滚动距离比较。现先检查按 End 后底部内容和操作可见、能命中，再检查滚动位置和浏览器原生终点严格一致。Home 应回到零。[第二轮记录](evidence/performance/series/windows-scale-6bfd67c.json)四档全部通过。200% 在窗口销毁后唤回，观测到关闭时延 20.020 秒，其余三档在释放前唤回。运行时指定设备像素比，浏览器缩放为 1。没有变更 Windows 设置，也没有在不同物理屏幕间拖动。

同批另用[包内冒烟](../../tests/next/smoke.mjs)观察窗口释放后的 60.002 秒。61/61 点均无渲染进程，3 个进程，CPU 平均占整机 0.111%。配置每 5 秒报告，回环服务收到并确认 12/12 次，最长间隔 5.018 秒，图片为零。另有一次原生关窗后用托盘菜单暂停，跨过下一次发送周期仍无新请求。使用真实 Electron 对象的回调，没有模拟点击 Explorer 的物理坐标。

| 全进程树 | 中位数 | P95 | 峰值 |
| --- | ---: | ---: | ---: |
| 专用工作集 MiB | 51.723 | 53.371 | 53.371 |
| Private Bytes MiB | 114.262 | 115.961 | 115.961 |
| 线程 | 77 | 80 | 80 |
| 句柄 | 1591 | 1604 | 1604 |

[原始汇总](evidence/performance/series/windows-residency-6bfd67c.json)包含 PR 头提交、GitHub 合并构建提交和应用摘要。Playwright 与短时观测会影响结果，本段只验证后台任务及窗口生命周期。下列各轮的构建、主机、节奏或观测条件不同，不能跨轮推算降幅。

## 缩短的同机观测

[短场景 e8e6114](https://github.com/Neko-NF/Neko-Status-Desktop/actions/runs/51786287537)用同一台 Windows 主机串行运行未修改调度的旧版隔离包和当时的 Electron v2。默认组未配对，分享组使用本机服务。每组启动、操作、收起并等待 24 秒，再唤回、退出各一次。4 个会话均完成。下表来自[归档](evidence/performance/series/windows-probe-e8e6114.zip)的 `summary.json`。

| 版本与组别 | 启动至可交互 ms | 唤回至可交互 ms | 整轮确认 / 报告 |
|---|---:|---:|---:|
| 旧版默认 | 7,135 | 239 | 0 / 0 |
| 新版默认 | 553 | 346 | 0 / 0 |
| 旧版分享 | 14,251 | 415 | 3 / 3 |
| 新版分享 | 473 | 377 | 5 / 5 |

两个版本启动时做的事不同。旧版分享组包括首报，新版另计配对时间。前台和后台稳态各仅 6 秒，旧版系统查询受[主机环境](../../scripts/performance/electron/README.md)显著影响。单次观察不能当作三轮中位数，也没有足够证据判断内存和延迟目标是否达成。

按缩短时长的要求，[ad4ef17 的两项长测](https://github.com/Neko-NF/Neko-Status-Desktop/actions/runs/51788931881)在首个旧版会话主动结束。[完整场景的部分记录](evidence/performance/series/windows-full-ad4ef17-partial.zip)共 1,149.767 秒，结束于默认托盘阶段。[驻留的部分记录](evidence/performance/series/windows-soak-ad4ef17-partial.zip)共 1,146.271 秒，结束于分享驻留阶段。二者均未进入新版对照，都未通过完整性检查，原始记录与结果保留。没有将其计作新版的 30 次开合、三次重连或一小时驻留。下文另列历史完整时长的实际结果。

## 早期便携包冒烟

[安装与驻留检查 51782301260](https://github.com/Neko-NF/Neko-Status-Desktop/actions/runs/51782301260) 在 Windows 10.0.26100、4 个逻辑核的临时主机上，解压了开发分支 `395149a` 对应的 PR 合并构建。窗口释放后连续 60.014 秒，61/61 次观测均无渲染进程，窗口没有自行重开。隔离服务按每 5 秒一次收到了 12/12 份报告，没有图片。确认指服务端接受。

| 全进程树 | 中位数 | P95 | 峰值 |
| --- | ---: | ---: | ---: |
| 专用工作集 MiB | 52.285 | 53.617 | 56.457 |
| Private Bytes MiB | 115.773 | 117.199 | 120.766 |
| 线程 | 85 | 88 | 90 |
| 句柄 | 1617 | 1629 | 1631 |

平均 CPU 占整机 0.124%。[原始汇总](evidence/performance/series/windows-residency-395149a.json)包含构建和 ASAR 摘要。该冒烟由 [Playwright 驱动](../../tests/next/windows-package.mjs)，[PerfProc 采样](../../tests/next/residency.ps1)可能漏掉短命进程。调试连接、预热、时长及负载均与下方历史实验不同，不能相减，也不能据此推断一小时趋势。另有 [Linux 托盘历史测量](performance-electron-linux.md)和[独立双版本预检](../../scripts/performance/electron/README.md)。

## 历史同机比较

[Windows 运行 51665214788](https://github.com/Neko-NF/Neko-Status-Desktop/actions/runs/51665214788) 测量的是 [39cc6ea 的历史比较包](https://github.com/Neko-NF/Neko-Status-Desktop/tree/39cc6ea793fa51df533e0b441f90ee176f2128bf)。**Full 和 Soak 均未通过整套实验。** 分别有 29/30、4/5 个会话满足流程和覆盖要求。两次失败都出现在旧版共同任务组，无法据此给出等量工作下相对旧版的改善率，也无法判定后续 Electron 版本的表现。

历史 Electron 比较包仅改变窗口策略，服务端在各自的 15 分钟托盘阶段都确认了 90 次上报。与保留窗口相比，隐藏约 20 秒后销毁窗口的方案将专用工作集中位数从 **36.348 降至 22.879 MiB**。重建窗口需要更多时间。4 次长隐藏后的唤回中位数从 **250.5 增至 422 ms**，26 次短隐藏后的中位数相差 3 ms。

- [上报与测量质量](#上报与测量质量)解释工作量差异和工作流失败原因。
- [启动与唤回](#启动与唤回)区分进程启动、配对、短暂隐藏和窗口重建。
- [全进程树资源](#全进程树资源)列出内存、CPU、进程、线程及句柄。
- [复核方法](#复核方法)提供仓库内的匿名事件摘录、原件摘要与重算命令。

## 比较条件

| 名称 | 对应记录 | 实验中的行为 |
|---|---|---|
| 旧版 | `Baseline` | [8334925 隔离构建](https://github.com/Neko-NF/Neko-Status-Desktop/tree/83349259253ccdaaab290e7cbca887b918c30f71)。停用活动代理，替换前台窗口、媒体、截图等来源，保留电池、网卡查询和定时探测。 |
| 保窗版 | `Web` | 新版 Electron，隐藏时保留窗口及渲染进程。 |
| 释放版 | `Electron` | 与保窗版使用同一份源码，隐藏约 20 秒后销毁窗口。构建时 [verify-pair.mjs](https://github.com/Neko-NF/Neko-Status-Desktop/blob/39cc6ea/scripts/performance/series/verify-pair.mjs) 检查两个 ASAR 的代码差别限定在 `hide()`。 |

每个任务内的版本在同一台临时主机上串行运行。**Full 与 Soak 分属两台主机，不能跨任务相减。** 三个版本各自的 EXE 和 ASAR 摘要在两份元数据中一致。环境均为 Windows x64 10.0.26100.0、4 个逻辑处理器、16,379 MiB 内存、96 DPI、Electron 40.8.0、Node 22.24.0、PowerShell 7.6.11。

**默认组**使用全新配置并关闭分享。旧版客户区 1008 × 681，新版 504 × 677。**共同任务组**只分享基本设备状态，配置间隔为 10 秒，使用回环测试服务。可操作后将客户区设为 1200 × 720，可能部分超出 1024 × 768 的宿主屏幕。Full 共同任务首轮先观察 5 分钟无操作，再观察 10 分钟持续刷新，均保持上报。窗口收起后等待 24 秒才进入托盘或驻留采样。每个稳态场景只有一轮。

## 上报与测量质量

下表取共同任务首轮。相邻间隔取 `phase.confirmedMs` 一阶差分的中位数，最大间隔包含两端边界，单位毫秒。采样器约每秒查询一次服务端计数，读数带有轮询误差。有效点指计数器采样。服务端接受报告的次数不能证明客户端每次采集成功或已收到响应。

| 任务与阶段 | 版本 | 确认 / 计划 | 相邻间隔中位 / 最大间隔 | 有效 / 观测 / 计划点 | 最大采样缺口 ms | CPU 时长覆盖 |
|---|---|---:|---:|---:|---:|---:|
| Full 空闲 5 分钟 | 旧版 | 16 / 30 | 18001 / 18993 | 288 / 301 / 301 | 2001 | 91.331% |
| Full 空闲 5 分钟 | 释放版 | 30 / 30 | 10000 / 10020 | 301 / 301 / 301 | 1015 | 100% |
| Full 实时 10 分钟 | 旧版 | 34 / 60 | 17997 / 19007 | 574 / 600 / 601 | 2001 | 91.334% |
| Full 实时 10 分钟 | 释放版 | 60 / 60 | 10000 / 10984 | 600 / 600 / 601 | 2000 | 100% |
| Full 托盘 15 分钟 | 旧版 | 50 / 90 | 18005 / 19003 | 876 / 900 / 901 | 2997 | 94.556% |
| Full 托盘 15 分钟 | 释放版 | 90 / 90 | 10001 / 10998 | 900 / 900 / 901 | 2012 | 99.776% |
| Soak 驻留 60 分钟 | 旧版 | 200 / 360 | 18002 / 19008 | 3559 / 3596 / 3601 | **3015** | 97.777% |
| Soak 驻留 60 分钟 | 释放版 | 360 / 360 | 10000 / 11006 | 3597 / 3597 / 3601 | 2007 | 99.889% |

保窗版的四段也分别有 30、60、90、360 次确认。各稳态段三版的报告数与确认数相等，图片与意外请求均为零。**请求全被接受仍可能少报。** 旧版 60 分钟有 720 次额外探测和 200 次确认，释放版有 360 次授权检查和 360 次确认。[旧版调度器](https://github.com/Neko-NF/Neko-Status-Desktop/blob/8334925/src/main/status-service.js#L153-L161) 在上一轮完成后再等配置时长，单轮工作耗时会累加。实测约 18 秒一次，缺少各子步骤耗时，无法将差值归因于某次系统查询。

**Full 在故障注入阶段中止。** 旧版完成 30 次单实例转交，第一个 `outage` 阶段有 13 个采样点。[结束记录](evidence/performance/series/electron-39cc6ea/events.jsonl#L6)显示全轮 115 次报告全部确认，授权检查为零，`ownerExit=null`。[故障脚本](https://github.com/Neko-NF/Neko-Status-Desktop/blob/39cc6ea/scripts/performance/series/Timeline.ps1#L159-L185)要求在 12.5 秒中断内看到报告或授权尝试，且确认数不增加。约 18 秒的发送间隔可能完全错过这个窗口。计数与此解释一致，原件只记录失败阶段，无法锁定具体抛错语句。旧版未取得有效恢复时延，退出也未验证。此外三段确认数均低于计划的 90%。

**Soak 退出成功，采样和上报不合格。** [旧版结束记录](evidence/performance/series/electron-39cc6ea/events.jsonl#L86)显示退出码为 0，有一次退出回执。有效点比例和 CPU 覆盖超过 85% 和 75% 的下限，但最大采样缺口 3015 ms 超过 3000 ms 上限，且仅确认 200 次，低于 324 次下限。按 [Series.ps1](https://github.com/Neko-NF/Neko-Status-Desktop/blob/39cc6ea/scripts/performance/series/Series.ps1) 的分支，Full 对应 `incomplete-session`，Soak 对应 `summary`。两个任务的离线汇总都返回 `SERIES_INCOMPLETE`。

## 启动与唤回

Full 每组启动 3 个新进程，各用独立临时配置，未清理系统缓存。数值为中位数（最小值–最大值），单位毫秒。首显按窗口可见计时。可操作按 UI Automation 首次检测到目标状态及启用控件且通过复核的时间计，包含辅助功能激活开销。每轮只取首次唤回，第一轮在托盘驻留后执行，后两轮等待 24 秒。

| 组别 | 版本 | 启动首显 | 启动可操作 | 首次唤回首显 | 首次唤回可操作 |
|---|---|---:|---:|---:|---:|
| 默认 | 旧版 | 706（616–1585） | 6229（6166–7376） | 347（340–370） | 381（375–406） |
| 默认 | 保窗版 | 455（439–523） | 542（537–614） | 223（158–246） | 248（209–274） |
| 默认 | 释放版 | 459（452–509） | 554（547–610） | 324（319–345） | 408（387–413） |
| 共同 | 旧版，含失败会话 | 625（613–661） | 14641（14501–14754） | 391（267–407） | 426（336–436） |
| 共同 | 保窗版 | 456（430–473） | 544（523–561） | 178（164–241） | 246（220–265） |
| 共同 | 释放版 | 448（442–459） | 534（531–552） | 353（344–354） | 400（394–430） |

共同任务的启动终点不同。[Driver.ps1](https://github.com/Neko-NF/Neko-Status-Desktop/blob/39cc6ea/scripts/performance/series/Driver.ps1) 对已预配置的旧版等到分享状态 `Active`。新版先等未配对的 `Ready`，再做配对。释放版三次配对各用 1141、1123、1181 ms，启动到配对结果记录的时间上界分别为 1893、1858、1906 ms。534 ms 只表示首页可操作，不能与 14641 ms 直接计算加速比。

共同组首轮通过再次启动程序转交单实例信号。第 1、10、20、30 次长隐藏后，释放版 `reopen` 起始采样中的渲染进程数均为 0。其余 26 次短隐藏 2.5 秒后均为 1。下面三列唤回时延依次为中位数 / 最近秩 P95 / 最大值，单位毫秒。

| 版本 | 长隐藏 4 次 | 短隐藏 26 次 | 全部 30 次 | 服务恢复后新确认，按发生顺序 |
|---|---:|---:|---:|---:|
| 保窗版 | 250.5 / 262 / 262 | 253.5 / 264 / 271 | 253.5 / 264 / 271 | 6407、86、573 |
| 释放版 | 422 / 430 / 430 | 256.5 / 281 / 302 | 260 / 425 / 430 | 4540、684、277 |

每次故障只中断回环报告和验证请求。恢复后约每 100 ms 查询新确认，限时 80 秒。释放版的中位数为 684 ms，最慢 4540 ms。旧版 0/3 次取得有效读数。该场景未覆盖整机断网、睡眠唤醒或外网延迟。

## 全进程树资源

内存列为中位数 / 最近秩 P95 / 采样峰值，单位 MiB。专用工作集反映驻留的私有物理页，Private Bytes 反映私有提交量，两列不可相加。CPU 为相对全机的时间加权均值。最后一列为三项各自的中位数。为避免混入失败样本，旧版只列默认组。

| 任务与阶段 | 版本 | 专用工作集 | Private Bytes | CPU 均值 | 进程 / 线程 / 句柄 |
|---|---|---:|---:|---:|---:|
| Full 默认空闲 | 旧版 | 398.855 / 457.648 / 601.805 | 578.602 / 627.613 / 817.504 | 42.146% | 8 / 142 / 3409 |
| Full 默认空闲 | 释放版 | 45.217 / 65.676 / 65.871 | 137.828 / 139.629 / 139.934 | 0.067% | 4 / 88 / 1956 |
| Full 默认托盘 | 旧版 | 300.242 / 398.020 / 404.520 | 560.168 / 615.246 / 617.328 | 40.248% | 8 / 139 / 3390 |
| Full 默认托盘 | 释放版 | 14.930 / 17.590 / 18.418 | 104.672 / 105.391 / 105.707 | 0.010% | 3 / 68 / 1534 |
| Full 共同空闲 | 保窗版 | 55.207 / 79.762 / 80.484 | 153.324 / 154.883 / 155.891 | 0.133% | 4 / 87 / 1979 |
| Full 共同空闲 | 释放版 | 54.707 / 78.965 / 79.715 | 152.766 / 154.473 / 154.914 | 0.142% | 4 / 86 / 1980 |
| Full 共同实时 | 保窗版 | 42.090 / 44.066 / 46.180 | 159.121 / 161.426 / 162.395 | 0.102% | 4 / 83 / 1968 |
| Full 共同实时 | 释放版 | 41.902 / 43.883 / 45.430 | 158.441 / 160.863 / 163.137 | 0.133% | 4 / 82 / 1970 |
| Full 共同托盘 | 保窗版 | 36.348 / 39.898 / 43.555 | 163.672 / 164.863 / 165.277 | 0.052% | 4 / 81 / 1960 |
| Full 共同托盘 | 释放版 | 22.879 / 28.262 / 29.430 | 119.152 / 120.398 / 121.027 | 0.057% | 3 / 67 / 1548 |
| Soak 共同驻留 | 保窗版 | 29.777 / 41.816 / 78.617 | 157.715 / 160.875 / 167.188 | 0.051% | 4 / 83 / 1965 |
| Soak 共同驻留 | 释放版 | 19.605 / 27.402 / 51.641 | 119.438 / 123.000 / 124.379 | 0.050% | 3 / 68 / 1549 |

释放版托盘 900 个采样点、驻留 3597 个采样点均未观察到渲染进程。保窗版对应的 901、3598 个采样点均保留一个渲染进程。用同一任务内未经取整的专用工作集中位字节数计算 `(释放版 / 保窗版 − 1) × 100%`，Full 共同托盘为 −37.055%，Soak 共同驻留为 −34.160%。两者仅描述各自的一次观测。后台 CPU 差值很小且方向不一致。

Soak 释放版首尾各 5 分钟，专用工作集中位数从 27.715 变为 24.863 MiB，Private Bytes 从 112.379 增至 118.152 MiB，增加 5.773 MiB。按每分钟中位数作 Theil–Sen 估计得到 +10.299 MiB/小时。线程 73 → 67，句柄 1560 → 1549，进程保持 3。单次一小时观察无法确定是否存在持续泄漏。

[采样与统计](https://github.com/Neko-NF/Neko-Status-Desktop/blob/39cc6ea/scripts/performance/series/metrics.mjs)按每秒一次、含首尾边界计算，交叉核对进程归属和 Windows 作业成员。CPU 用作业累计时间差，包含已退出子进程耗时。无效端点中断积分，按有效时长加权。内存峰值可能遗漏一秒内退出的短命进程。测量程序、转交实例、回环服务和无法独立归属的系统开销不计入客户端。

## 复核方法

### 直接复核匿名事件

[events.jsonl](evidence/performance/series/electron-39cc6ea/events.jsonl) 共 92 行，19,903 字节。依次从 Full 和 Soak 选取 `host`，以及三版共同任务首轮的全部 `start`、`phase`、`end`。另保留 Full 首轮两种窗口策略的全部 `reopen`、`recover` 动作。按原顺序保留行内容，统一使用 LF。摘录可复核上报和唤回，**不包含逐秒采样，不能单独重算资源指标**。仓库中的 [probe3.json.gz](evidence/performance/series/probe3.json.gz) 来自另一次短探针。

在仓库根目录使用 Node 22 读取摘录。输出各段确认次数、长短唤回的中位数与服务恢复读数。摘录中没有的动作保留为空。`failedAt` 只表示流程中止阶段，不能判断采样质量。

```sh
node --input-type=module <<'NODE'
import {readFileSync} from 'node:fs'
import {createHash} from 'node:crypto'
import assert from 'node:assert/strict'
const file = 'docs/rewrite/evidence/performance/series/electron-39cc6ea/events.jsonl'
const text = readFileSync(file, 'utf8').replaceAll('\r\n', '\n')
assert.equal(createHash('sha256').update(text).digest('hex'),
  'a864364cd124114a779090cfab8b9a3ecaf9059f962e0ed77987829fa9192225')
function median(values) {
  const a = values.toSorted((x,y) => x-y), n = a.length
  return n ? (a[(n-1)>>1]+a[n>>1])/2 : null
}
let mode, session
for (const r of text.trimEnd().split('\n').map(JSON.parse)) {
  if (r.kind === 'host') mode = r.mode
  if (r.kind === 'start') session = {mode, version:r.variant, reopen:[], recover:[]}
  if (r.kind === 'phase') session[r.name] = r.counts.confirmed
  if (r.kind === 'action') session[r.phase].push(r.ms)
  if (r.kind === 'end') {
    const {reopen, ...rest} = session
    const long = (_, i) => [1,10,20,30].includes(i+1)
    console.log({...rest, failedAt:r.failure, longMs:median(reopen.filter(long)),
      shortMs:median(reopen.filter((v,i) => !long(v,i)))})
  }
}
NODE
```

### 从原件重算完整结果

[原工作流](https://github.com/Neko-NF/Neko-Status-Desktop/blob/39cc6ea/.github/workflows/desktop-series.yml)的制品保留期为 7 天，下载链接可能已失效。以下 SHA-256 标识本次核对的原件。仓库未附完整 ZIP。

| 任务 | ZIP SHA-256 | series.jsonl SHA-256 | 行数 |
|---|---|---|---:|
| [Full 17816138943](https://github.com/Neko-NF/Neko-Status-Desktop/actions/runs/51665214788/artifacts/17816138943) | `4276a2fe21ae3f323c6635a451e2f9895895728d87da01598bc3deec5e7c1416` | `851b5026596e47860893cb1c33af5623df8c272e1b9871a4772cdceccb5f9584` | 18284 |
| [Soak 17817516420](https://github.com/Neko-NF/Neko-Status-Desktop/actions/runs/51665214788/artifacts/17817516420) | `bd9ba53e43d57ba10a8d16f6236c8e3ae022d85e1708f8727b57a71e007c8733` | `0903ddd2375537baa49b5c9cb349fbb8040f90d05736b29cc3f615230ccb11eb` | 18236 |

两份 `metadata.json` 所列的 26 个脚本，按 Windows CRLF 还原后均与原提交的摘要一致。逐行数据通过 [4057b52 的 records() 格式检查](https://github.com/Neko-NF/Neko-Status-Desktop/blob/4057b52/scripts/performance/windows-evidence/audit.mjs)。该版本的 `originalMarkdown()` 还原 Full 第 30 行时缺少“目标按原始比值计算，百分比展示至多三位小数。”，导致文本比对失败。这个差异与原工作流的实验失败相互独立。

保留两个解压目录 `Full/` 与 `Soak/`，将环境变量 `EVIDENCE` 设为它们的父目录。在包含历史提交的仓库根目录使用 Bash 和 Node 22 运行下列命令。原版脚本对两份输入都输出 `SERIES_INCOMPLETE` 并返回 1。复算的两份 JSON 和两份 Markdown 已与原件逐字节核对一致。

```bash
set -eu
: "${EVIDENCE:?请设置包含 Full 和 Soak 的解压目录}"
work=$(mktemp -d)
rev=39cc6ea793fa51df533e0b441f90ee176f2128bf
for src in metrics.mjs summary.mjs; do
  git show "$rev:scripts/performance/series/$src" > "$work/$src"
done
for mode in Full Soak; do
  mkdir "$work/$mode"
  cp "$EVIDENCE/$mode/series.jsonl" "$work/$mode/"
  rc=0
  node "$work/summary.mjs" "$work/$mode" || rc=$?
  test "$rc" -eq 1
  cmp "$work/$mode/summary.json" "$EVIDENCE/$mode/summary.json"
  cmp "$work/$mode/summary.md" "$EVIDENCE/$mode/summary.md"
done
```

排查异常时，按 `start.variant / group / round` 到 `end` 定位会话。用 `phase.counts` 与 `phase.confirmedMs` 核对节奏，按 `action.phase` 取动作的 `ms` 和 `visibleMs`。在 `tick.phase` 为 `tray` 或 `resident` 时核对 `point.renderers` 和 `point.privateWs`，不要跨会话混算或把无效样本补零。后续构建应记录新的版本与工作量，按[Windows 对照方案](performance-windows.md)独立复测。
