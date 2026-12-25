# Neko Next Tauri 窗口宿主

这条候选路线将托盘、系统消息和后台交给 Rust，界面沿用[共用桌面视图](../../client/web)。选它可以复用已验证的操作和视觉细节。代价是打开时仍须启动系统浏览器进程。Windows 与 Linux 的引擎和内存账目不同，最终取舍需要同机、同一工作量的整棵进程树数据。

**部署端未结问题检查未完成**。未取得部署主机本地的诊断清单，不能划分问题 ID 或标记解决。宿主没有新增诊断字段。下面的进程、画面和事件计数只在隔离测试中观察。

## 窗口与后台

- [入口](../../native/desktop/tauri/src/main.rs)启动一次 `Service::start(Runtime::Tauri, …)`。[后台](../../native/desktop/core/src/service.rs)持有报告互斥，管理读数、配对、授权、撤销和退出。服务事件由宿主投递给系统消息循环，采样线程不等待前端绘制。
- [Windows 托盘](../../native/desktop/tauri/src/tray.rs)和 [Linux 托盘](../../native/desktop/core/src/desktop/sni.rs)直接显示本机、等待确认、已分享、中断、限流、到期、暂停和拒绝，分享时标出授权范围。托盘可打开、暂停或退出，不提供免确认开始。Windows 支持左键唤回，并在收起前检查图标是否仍能更新。隐藏时丢失托盘会暂停并恢复窗口。无法创建托盘时主动显窗，Esc 或 Ctrl + W 改为最小化，点 × 会退出。
- `--background` 在托盘可用时只启动后台。二次启动唤回原窗口。Windows 使用单实例插件，只处理激活请求，忽略其转发的参数与工作目录。Linux 使用按用户和配置目录区分的抽象 Unix 套接字，只接受一个字节的显示请求，不依赖会话总线。此信号不能指定命令或修改授权。
- [窗口](../../native/desktop/tauri/src/window.rs)首次使用 520 × 716 逻辑像素，根据工作区、缩放和边框约束大小。二次显示时保留本次运行内的位置。偏好改变时同步原生窗口外观。关闭窗口取消未完成的配对，前端收到隐藏消息后清除凭据草稿，后台继续已授权分享。隐藏后 20 秒释放窗口和渲染器。窗口编号隔离旧消息，每次可见状态变化另设序号，过期的计时器回调不能关闭重新打开的窗口。
- 重建只恢复首页、记录或设置的页名和滚动位置。窗口销毁时不保留输入值。渲染器异常退出或显示后 20 秒仍未确认可用，宿主请求暂停并丢弃故障窗口。后台紧急队列也无法接受暂停时，直接通知服务收尾。
- [Windows 观察器](../../native/desktop/tauri/src/windows.rs)与浏览器窗口分离。隐藏顶层 HWND 接收当前会话锁定、远程断开、休眠、恢复及结束会话消息。没有可见窗口时仍可中断采集。无法注册会话通知时按锁定处理。实际采集还须通过[平台层判断](rust-platform.md)。
- 主动退出由服务取消任务。已有活动授权时最多等待 1.5 秒发送一次会话退出，操作系统关机和暂停后退出均不补发。宿主在通常路径等待服务停止，同时设置 6 秒退出保护。消息循环返回后再给异步运行时 500 毫秒收尾。操作系统强制终止或原生消息线程失去响应时不能保证收到回执。

## 页面权限

只嵌入 `index.html`、`app.css` 和 `app.js`。[构建脚本](../../native/desktop/tauri/build.rs)拒绝额外文件和文件链接。页面只能导航到打包主文档，不允许查询串、片段、外部页面、下载、新窗口和网页权限申请。资源处理器仅接收本地静态资源的 GET，设置 `no-store` 和 `nosniff`。内容安全策略禁止普通网页网络连接，只留下本地 IPC 通道。服务验证和分享由 Rust 协议层执行。

[权限清单](../../native/desktop/tauri/capabilities/desktop.json)只给本机 `neko-*` 窗口五项授权，没有默认插件权限。关闭 Tauri 全局便利接口，向顶层页面注入[冻结的桥接对象](../../native/desktop/tauri/src/bridge.js)。引擎内部 IPC 仍由 Tauri 管理，安全边界落实在权限清单和 [Rust 命令](../../native/desktop/tauri/src/bridge.rs)的来源、窗口编号和输入校验。

|命令|用途和限制|
|---|---|
|`request`|先执行 `validate::parse`，再在可见性锁内调用 `Client::submit`，释放锁后等待回复。隐藏时仍可读取、撤销、暂停、忘记凭据、取消、隐藏和退出，不能扩大权限。|
|`watch_view`|仅桥接脚本管理。单个通道向当前窗口发送状态和可见性。过时的显示消息不能覆盖较新的隐藏消息。|
|`remember_view`|只接受安全页名与 0 至 100000 的整数偏移，拒绝其他字段。|
|`resume_view`|读取本次运行中最近的安全位置。|
|`interactive`|状态通道可用、窗口仍可见时确认首帧，重复通知不重复计数。|

Windows 采用 WebView2 InPrivate，关闭自动填充、保存密码、开发工具和默认上下文菜单。Linux 的 WebKitGTK 使用同一进程独占的 0700 临时目录，禁用持久凭据、Cookie 接收、页面缓存和网页本地存储，正常退出后删除目录。事故终止时系统临时目录可能留有引擎文件。

Linux 此处有一项已复现的兼容性差异。Tauri 2.13.1 的运行时按数据目录记忆自定义协议，wry 0.58.2 的 Linux 隐私模式却为每个窗口新建上下文。组合使用会在第二次重建时丢失资源与 IPC 处理器。改为同一进程复用受限的 WebContext 后，重建、恢复与暂停均可工作。WebKit 的网络辅助进程可能一直保留到应用退出。

设计依据包括 [Tauri 引擎差异](https://v2.tauri.app/reference/webview-versions/)、[能力授权的叠加规则](https://v2.tauri.app/security/capabilities/)、微软的 [WebView2 多进程性能建议](https://learn.microsoft.com/en-us/microsoft-edge/webview2/concepts/performance)与[来源验证建议](https://learn.microsoft.com/en-us/microsoft-edge/webview2/concepts/security)。据此选择延迟创建、单窗口、有限的重新打开宽限期，以及每次命令重新检查来源。20 秒宽限期沿用本项目 Electron 候选，便于同条件比较。

## 构建与回归

从仓库根目录运行。Windows x64 MSVC 需要 Rust、Visual Studio C++ 工具、Windows SDK 和 WebView2 Evergreen 运行时。Linux 需要 GTK 3、WebKitGTK 4.1 开发包，桌面提供 StatusNotifierItem 时可用托盘。依赖随当前锁文件固定。Windows 的 MSVC 版本静态链接 WebView2 加载器，仍需系统运行时。GNU 交叉版本另需同架构 `WebView2Loader.dll`，仅供验证。

```sh
npm ci
node scripts/next.mjs web
node --test scripts/tauri-lab/bridge.test.mjs
cargo fmt --check --manifest-path native/desktop/tauri/Cargo.toml
cargo test --locked --manifest-path native/desktop/tauri/Cargo.toml
cargo clippy --locked --manifest-path native/desktop/tauri/Cargo.toml --all-targets --all-features -- -D warnings
cargo build --release --locked --manifest-path native/desktop/tauri/Cargo.toml
```

无需 Tauri CLI。默认输出目录为 `native/desktop/tauri/target/release`。窗口标题为 Neko Next，Windows 程序为 `NekoNextTauri.exe`，产品名为 Neko Next Tauri。完整预发布版本来自 [client/version.json](../../client/version.json)。图标与 Web 视图资源均随构建嵌入。

Linux 的[独立交互回归](../../scripts/tauri-lab/smoke.py)还需 Python 3.10 以上、Bubblewrap、用户命名空间、iproute2、util-linux、Xvfb、XTest、xauth、xdpyinfo 及[私有测试面板](../../scripts/performance/sni/README.md)使用的 dbus-daemon、PyGObject。可选 `--captures` 依赖 ImageMagick，使用虚拟显示的软件绘制并比较设置页。私有面板验证菜单、注册及退出请求，仍需在发行版桌面核对图标实际外观。

```sh
cargo build --release --locked --features bench --manifest-path native/desktop/tauri/Cargo.toml
program=native/desktop/tauri/target/release/NekoNextTauri
python3 -B scripts/tauri-lab/smoke.py "$program" --captures
python3 -B scripts/tauri-lab/smoke.py "$program" --pair-race
python3 -B scripts/tauri-lab/smoke.py "$program" --interrupt key
python3 -B scripts/tauri-lab/smoke.py "$program" --interrupt renderer
```

脚本只在独立 PID、网络、IPC、主机名和临时目录运行。先验证只存在回环接口并已放弃特权，再新建空白虚拟显示、合成设备配置和本机测试服务。`--interrupt renderer` 只中断本次测试程序的 WebKit 渲染子进程。输出在 `dist/tauri-lab`，不作为发行物。基准特性只通过测试父进程提供的管道发出单字节事件，不记录设备信息。

可在 Linux 上另行验证 Windows 后台程序。需要 MinGW、x86_64-pc-windows-gnu Rust 目标、Wine 64 位和上述隔离工具。先用仓库根目录的 Web 构建命令准备资产，然后运行以下命令。

```sh
python3 -B scripts/tauri-lab/wine.py
```

[启动器](../../scripts/tauri-lab/wine.py)直接从 Cargo 构建消息定位 Windows 程序、同架构加载器与已有 Win32 绑定。局部解包的 Debian Wine 若首次初始化因缺少 `zlib1.dll` 返回 53，仅在新前缀内补入本机 MinGW 版本。[Windows 侧测试程序](../../scripts/tauri-lab/windows.rs)校验 Wine 导出、随机目录和虚拟 C 盘标记，启动本次测试的后台子进程。每次发送系统消息前均复核 HWND 归属和不可见状态，消息只发给这个子进程。退出后检查测试注册表并清理整个前缀。

## 实测记录与验收边界

2026-12-24 UTC，Linux x64，Rust 1.101.0、Node 24.22.3、Tauri 2.13.1、WebKitGTK 2.52.6。宿主格式检查、Linux 与 Windows MSVC 目标严格 Clippy 通过。Linux 单测 10 项、Windows GNU 目标在 Wine 10.0 下 9 项、[脚本与权限测试](../../scripts/tauri-lab/bridge.test.mjs) 5 项通过。Windows GNU 交叉链接产生 x64 GUI 程序。PE 资源中的产品名、文件描述、发布者、`FileVersion` 和 `ProductVersion` 已核对，版本字符串为 `2.0.0-alpha.1`。

Linux 优化构建启用 `bench`，三次独立运行均从空白配置开始，使用实际界面输入合成凭据、确认分享，再关闭窗口。23 秒后检查渲染进程已退出、采样至少增加 4 次、服务确认至少增加 2 次。重新启动同一程序恢复原窗口。每轮都另做一次 `--background` 启动，确认未创建渲染器、未恢复授权，二次唤回后正常退出。

|场景|可操作通知|服务确认|图像请求|会话退出请求|
|---|---:|---:|---:|---:|
|保持分享后按 Ctrl+Q|4|3|0|1|
|按 Ctrl+. 暂停，再退出|4|3|0|0|
|渲染进程异常退出，再唤回|5|3|0|0|

两条暂停路径都额外观察 11 秒，未产生新请求。渲染器故障路径预期产生一条本机无法打开窗口的提示。开启 `--captures` 时还比较了两次设置页恢复，覆盖短暂隐藏和销毁后重建。虚拟显示中的 XTest 连续键入可能快于 WebKit 消费速度，导致后续点击提早切换焦点。测试将字符间隔设为 60 毫秒，再以服务端确认为通过依据。

Windows GNU 程序在全新 Wine 前缀通过六项检查。后台启动未创建 WebView 数据目录，隐藏窗口能够接收锁定、远程切换、解锁、挂起和两种恢复消息。第二次启动退出成功。该前缀没有 WebView2 运行时，唤回时预期提示无法打开窗口，原进程仍能处理取消关机与确认结束会话，并在 8 秒内正常退出。未发现开机启动登记。该测试检查消息可达性与收尾，不模拟真实电源切换或证明屏幕采集行为。

Windows MSVC 的交叉检查不覆盖真实 WebView2 交互。仍需 Windows x64 验收运行时缺失与重装、资源管理器重启后的托盘恢复、系统登录和切换、真实休眠、屏幕缩放改变、多显示器移动、键盘及读屏器，以及长时间后台资源用量。实测表不代表 Windows 资源占用或正式发布结论。

### 配对和回退复测

在配对拆成验证、确认两步之后，Linux 11 项、Windows GNU 在 Wine 10.0 下 10 项、JS 桥接 5 项通过。新增 `--pair-race` 将隔离渲染进程停在验证和确认之间，完成回环验证后收起窗口再放行，确认没有保存配置。同一表单先拒绝、再试通过后只保存新地址，无明文密钥。真实签名安装未在此测试执行。
