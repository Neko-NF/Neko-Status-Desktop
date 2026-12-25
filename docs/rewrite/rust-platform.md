# Rust 桌面读数与 Windows 交接

[平台入口](../../native/desktop/core/src/platform.rs)由宿主在同一后台线程调用。平台层没有定时器、重试、网络、持久日志、常驻工作线程或子进程。界面看不到系统句柄、原始窗口信息或画面。**部署端未结问题检查未完成**。未取得部署主机本地问题清单，无法归类问题 ID，也未标记解决。

## 设备与本地读数

- 已核对 Electron 40.8.0 的 Node 24.14.0、libuv 1.51.0 和原版 [设备指纹](../../src/main/status-service.js)。[Windows 实现](../../native/desktop/core/src/platform/windows/mod.rs)沿用[对应 libuv](https://github.com/libuv/libuv/blob/v1.51.0/src/win/util.c) 的 `GetHostNameW`、`GetSystemInfo` 与 `GlobalMemoryStatusEx`。沿用现有设备注册时主机名、系统、架构、逻辑处理器数和内存字节数的顺序，按同一分隔方式取 SHA-256。Node 与 Rust 对合成环境的结果相同。缺少输入时指纹为空，协议层拒绝配对与发送。应用每次运行另有临时会话号。
- 每次采样只读取一次累计 CPU 计数器。第一次、读数倒退、核心数改变、读取失败、时钟倒退和间隔达到 15 秒时留空。Windows 用 [GetSystemTimes](https://learn.microsoft.com/windows/win32/api/processthreadsapi/nf-processthreadsapi-getsystemtimes) 的用户、内核和空闲时间计算整机占用，内核时间已含空闲和中断，避免重复加中断。与旧版逐核毫秒相加的数值可能略有差别。超过 64 个逻辑处理器的 Windows 可能只覆盖当前处理器组，仍需对照实机。
- 本机电池缺失、无效或交流供电状态未知均保留空值。Windows 离开门槛为 300 秒，只读取最近一次输入的时间戳。按无符号差值处理 32 位毫秒计数回绕，保留一秒的异常时间容差。两次正常时间戳相隔整个 2³² 毫秒周期时，仅靠这个接口无法辨别已跨越多少轮。
- [Linux 适配](../../native/desktop/core/src/platform/linux.rs)按[对应 libuv](https://github.com/libuv/libuv/blob/v1.51.0/src/unix/linux.c) 的计数类别读取 `/proc/stat`，以 `MemTotal` 和 `MemAvailable` 计算内存。电源使用系统级 `power_supply`，忽略耳机等外设。多电池仅合并具有完整同单位能量读数的设备。普通 Linux 用户的互斥使用内核抽象 Unix 套接字，测试目录的短摘要只用于独立实例。仅覆盖该 Rust 客户端，不保证与其他 Linux 客户端互斥。Linux 不读取桌面、输入活动或开机项。

## 碰到旧版、锁屏或切换用户

1. 在宿主处理二次启动唤回后，调用 [claim](../../native/desktop/core/src/platform/windows/handoff.rs) 持有 `Local\NekoDesktopNext-v2`。它和新版 Electron 共用，只覆盖同一 Windows 会话。当前线程必须持有到上报、退出与托盘清理完成。重复获取返回忙，关闭时原线程释放。
2. 旧客户端并不了解这个锁。检查固定的三个旧版进程名与四个当前用户登录项名。只作相等比较，不保存清单，不关闭旧进程。遍历中途失败或无法确定注册项时返回未知。宿主需在采集和发送前重查。两个独立进程在检查后同时启动仍存在竞争。
3. 仅在选择开机启动时登记当前用户 `Run` 的 `NekoNextRust`。写入带引号的当前程序绝对路径和唯一参数 `--background`，写后重新读取。其他安装路径、读写失败或超长命令不会被覆盖。安装移动前请关闭原路径的开机启动。此状态仅代表登记成功，Windows 启动应用设置、策略或路径变动仍可能阻止执行。启动不会恢复上次的外发权限。
4. [桌面判断](../../native/desktop/core/src/platform/windows/desktop.rs)要求当前会话处于活动且已解锁状态，输入桌面必须为 `Default`。远程会话断开、桌面不可读或结果异常均禁止读取。在设置 `NEKO_NEXT_HOME` 的测试实例中，设备名和指纹取合成夹具，开机登记与实际桌面读取关闭。测试模式保持本机 CPU、内存和电源读数。
5. 先核对前台窗口句柄、进程、线程及进程映像路径，只用文件名匹配名单。Rust 和 Electron 在读标题长度之前均确认授权和排除规则，未授权或排除命中时不调用标题 API。路径截断、非法 UTF-16、自身窗口或身份变化时本轮放弃。读图后须再次对上原窗口和文件名才能重读标题。Windows 无法原子锁定前台，不能排除两次检查之间窗口瞬时变化。[隐私判断](../../native/desktop/core/src/privacy.rs)在获取缩略图前后复核锁定、前台和排除名单。仅授权应用时也要做最终锁定检查。排除规则针对前台应用，无法屏蔽所有背景窗口。
6. [GDI 适配](../../native/desktop/core/src/platform/windows/gdi.rs)从主显示器直接缩放到 96 × 60 的临时 DIB，隐私层再转换成 16 × 10 色块。没有全分辨率应用缓冲区，原始缩略图不写入文件。GDI 绘制结束后同步，析构时恢复选入的对象、清除像素并释放句柄。合成测试只通过内存 DC 构造两色图，未调用真实屏幕读取。

## Windows 锁屏监听不可用

原生窗口和 Tauri 在首窗打开前通过[会话观察窗](../../native/desktop/core/src/desktop/windows.rs)登记 Windows 锁屏通知。如果 `WTSRegisterSessionNotification` 失败，托盘和窗口提示退出 Neko 后重新打开。仅关闭窗口、解锁或唤醒都不能解除本次进程的保护。正常锁屏继续沿用原来的暂停采集和清理草稿逻辑。

[共享服务](../../native/desktop/core/src/service.rs)把故障记为 `sessionMonitorUnavailable`，只在故障快照中发送。窗口仍能看到本机读数、使用合成试算、撤回授权、移除配对或退出。配对、开始分享、保存设置和检查更新均返回 `sessionMonitor`，不发送状态和退出通知。此标记不持久化，不含系统错误码、设备信息或凭据。设置 `NEKO_NEXT_HOME` 也不会绕过保护。Electron 沿用自己的电源与锁屏事件来源。

2026-12-24 UTC，Linux x64 的 115 项核心测试通过。对[服务回归](../../native/desktop/core/src/service/tests.rs)和[首个请求的次序](../../native/desktop/core/src/service/actor.rs)另做 16 轮重复验证，每轮五项均通过。在独立 Xvfb 和临时 Wine 前缀下，Windows x64 GNU 目标的这五项、两项托盘测试和一项系统事件映射测试也通过。Linux 与 Windows x64 MSVC 均通过全功能严格 Clippy。

测试直接向服务注入注册失败，使用临时目录和回环监听器。断言覆盖故障首次可读、两种宿主均不会因注册失败收到隐藏事件、恢复后继续阻止配对与发送、待确认密钥丢弃、在途请求结果未知、仍可移除配对以及退出不再发通知。未修改真实 Windows 服务、登录项或锁屏状态。仍须在一次性 Windows 系统上检查登录初期的注册失败，以及退出重开后能否恢复。

```sh
cd native/desktop
cargo test --locked -p neko-core --all-targets --all-features
cargo test --locked -p neko-core --target x86_64-pc-windows-gnu -- session_monitor desktop::tests::tray_ desktop::windows::tests:: --test-threads=1
```

## 验证与复跑

2026-12-24 UTC，Rust 1.101.0，Linux x64。平台测试 Linux 8 项通过。Windows GNU 目标在 Debian Wine 10.0 下 15 项通过，包括 192 × 120 合成图重复缩放 40 次、标题路径边界、锁屏拒绝、互斥与连续 30 天闲置阈值。MSVC 目标和 Linux 的严格 Clippy 通过。Wine 可能缺少有效的 GDI 资源计数器，仍需在真实 Windows 观测长期句柄变化。

```sh
cd native/desktop
cargo test --locked -p neko-core platform::
cargo clippy --locked -p neko-core --all-targets -- -D warnings
cargo clippy --locked -p neko-core --target x86_64-pc-windows-msvc --all-targets -- -D warnings
cargo test --locked -p neko-core --target x86_64-pc-windows-gnu platform:: -- --test-threads=1
```

最后一条需要为对应 Cargo 目标配置 Wine runner。下列独立实验从仓库根目录运行，需要 Linux、MinGW、Windows GNU Rust 目标、Wine、xauth 与 xvfb-run。

```sh
python3 scripts/platform-lab/check.py
```

[启动器](../../scripts/platform-lab/check.py)在 `dist/platform-lab` 下新建随机临时目录、空白 Xvfb、Wine 配置与用户目录。它从 Cargo 的构建产物列表链接[测试程序](../../scripts/platform-lab/probe.rs)，不改依赖或锁文件。测试程序在接触注册表前检查 Wine 导出函数、随机目录、专用临时注册表文件与虚拟 C 盘标记。禁止直接在真实用户桌面运行该程序。

|实测项目|通过条件|
|---|---|
|路径带空格的程序|连续两次开启，读回本安装路径|
|独立目录的旧版同名测试程序|不能改写或删除已登记路径，不能获取上报锁，主进程读到旧版运行中，子进程关闭后恢复正常|
|旧版登录项|在私有注册表用非命令二进制标记模拟配置，主进程能识别，删除标记后恢复正常|
|撤销和退出|连续两次关闭，读回未登记，放开锁后可再次持有|
|最终检查|等待 Wine 写回文件，检查两个测试值均未残留，销毁整个临时环境|

五项均已通过。首次启动私有 Debian Wine 缺少解包后的 `zlib1.dll`，退出码为 53。只在全新临时目录补入本机 MinGW 的这项运行库并重试，记录 `local-mingw-zlib`。仅保存测试类别与结果至 `dist/platform-lab/verification.json`。仍待真实 Windows 验收包括登录后启动、任务管理器禁用、双用户交接、待机恢复、混合 DPI、切换桌面及长时间运行。终端测试和交叉编译不能证明这些场景已通过。

## 两份安装怎样处理登录启动

Windows 的“登录 Windows 时启动”只登记当前路径。两个 Rust 宿主和它们的安装、便携版本共用 `NekoNextRust`。独立的打包版 Electron 使用 `NekoNextElectron`。切换版本或移动便携目录之前，请从原安装的设置关闭此开关，再退出原安装。即使 Windows 已禁用启动应用，原命令也可能仍在。

|读取当前用户 Run 固定项|设置里的操作|
|---|---|
|确认没有登记|可开启。写入带引号的完整路径和 `--background`。|
|当前程序拥有的完整命令|可关闭。Electron 兼容先前未带引号且路径没有空白的单一程序名。|
|指向另一份程序、自定义参数、错误值类型、过长或残缺数据|显示同名项被占用，停止写入。先从原位置核对后点“重新检查登录项”。|
|无法读取、重定向或无法证明路径|显示无法读取和检查权限的提示。不把未知状态当作关闭。|

[Rust](../../native/desktop/core/src/platform/windows/handoff.rs) 与 [Electron](../../client/host/startup.ts) 按组件打开当前用户 64 位视图，检查链接和原始字节，写入前在相同句柄复查，事后读回。普通 Win32 注册表操作不支持原子条件更新，仍存在其他进程在最后一次检查与写入之间修改该值的极短窗口。两端均不修改 Windows 的 `StartupApproved` 策略，不上报路径或注册表内容。快照只传本机登记与可选的 `startupProblem`（`other` 或 `unavailable`）。读写失败不会触发本机配置损坏的提示。使用隔离资料时不检查也不写入该项。

[隔离开关验收](rust-package.md)和 `python3 scripts/platform-lab/check.py` 的覆盖不同。前者使用一次性托管 Windows，后者在独立 Wine 注册表里检查路径冲突、独立互斥和移除。两者都不替代真实注销、再登录或组织策略实测。
