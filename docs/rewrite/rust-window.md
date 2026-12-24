# Neko 窗台 · Rust 客户端

**先试本机模式。** 打开后只有本机负载与最近五分钟的趋势。没有配置也能做隐私试算。配对验证会向手动指定的服务发送设备标识，验证成功仍须选择范围才能开始。关闭窗口会保留已获准的分享，暂停不会删除已经到达服务器的数据。尚未将此候选设为默认。

在 Windows x64（MSVC 与 Windows SDK）或 Linux x64（X11）使用 stable Rust。在仓库根目录运行下列命令。常规构建不需要 Node、Chromium、WebView2、字体工具或在线字体。构建脚本需要仓库内共享资源。

```sh
cd native/desktop
cargo build --locked --release -p neko-native
cargo run --locked --release -p neko-native
```

Windows 程序为 `target/release/NekoNextNative.exe`，Linux 为 `target/release/NekoNextNative`。要隔离试用，先把 `NEKO_NEXT_HOME` 指向一个**新建的绝对路径**。三个新版宿主都使用合成设备身份，拒绝公网、域名和非回环配对，禁用标题、截图、开机启动和应用更新。CPU、内存、电源与离开状态仍来自运行机器。可以全程离线。要验证发送，只能使用自己的本机测试服务与测试账号，地址用 `http://127.0.0.1:端口` 或 `http://[::1]:端口`。这项设置不提供系统级网络隔离，也不会阻止本机服务向外转发数据。不要把它指向历史配置或他人的目录。

旧版无需卸载。切回前先暂停，确认服务器的设备绑定，关闭当前候选自启并彻底退出。旧版可能依照之前的设置自动开始上报。请先在受控环境确认旧设置。

## 一次分享

|打开|正在分享|跟随深色|停发后待核对|
|---|---|---|---|
|![仅本机](evidence/native/first.png)|![分享中](evidence/native/daily.png)|![夜间](evidence/native/dark.png)|![设备验证异常](evidence/native/binding-change.png)|

|验证服务|只用合成画面试算|按项授权|即时缩减|
|---|---|---|---|
|![连接服务](evidence/native/pair.png)|![试算](evidence/native/trial.png)|![默认不选](evidence/native/scope.png)|![单项撤回](evidence/native/withdraw.png)|

- 首页从上到下分别回答现在在做什么、本机状态如何、能发出什么、上次服务器确认了什么。CPU 和内存留在本地。收据不携带实际标题或截图。保护图只有 16 × 10 色块，仍可能透露布局。
- 在「连接服务」中选择[账号](evidence/native/login.png)或设备密钥。打开「隐私试算」，试试[命中排除规则](evidence/native/excluded.png)。勾选「设备状态」才可允许其余两项。结束后再次开始会重新确认范围。
- 撤回标题或截图会缩小本次授权。扩大范围需重新授权。已暂停时仍可查看[最近记录](evidence/native/history.png)、[移除配对](evidence/native/forget.png)和[旧版交接](evidence/native/old-small.png)。查看某条记录时，新回执不会抢走阅读位置。可返回最新记录。
- [断线](evidence/native/offline.png)时显示重试与最后确认。[跨日](evidence/native/overnight.png)保留完整日期与「本次结果未知」。[恢复](evidence/native/resumed.png)后只有实际确认了保存才显示「保护图已保存」。[已暂停](evidence/native/paused.png)不会假定服务器已撤销旧内容。设备验证异常立即停发，[说明与协议回归](receipt-contract.md)。
- 从首页用 `Ctrl+,` 打开[设置](evidence/native/settings-small.png)，`Ctrl+H` 看记录，`Ctrl+Enter` 进入下一步。`Ctrl+.` 暂停或取消待确认的开始。`Esc` 返回，在首页收起。`Ctrl+W` 收起，`Ctrl+Q` 退出。真实 Windows 快捷键、全局焦点与读屏器仍需单独验收。

## 迭代与对照

[第一轮独立评审](native-review.md)发现短窗隐藏接收方地址、高对比度危险按钮难辨、空选择缺少解释、旧版交接状态冲突等问题。紧凑版让出图表空间，分享范围与撤回保留。打开长地址时可以滚动到底，暂停键保留在原位。高对比模式关闭插画，危险操作保留文字、边界与取消焦点。

|首轮 344 × 401|修订后|展开地址|高对比移除|
|---|---|---|---|
|![原版短窗](evidence/native/first-long.png)|![短窗](evidence/native/long.png)|![长地址](evidence/native/long-open.png)|![高对比危险按钮](evidence/native/contrast-remove.png)|

[原配对](evidence/native/first-pair.png) · [原撤回](evidence/native/first-withdraw.png) · [原断线](evidence/native/first-offline.png) · [高对比首页](evidence/native/contrast.png) · [150% 光栅](evidence/native/150.png) · [宽屏双栏](evidence/native/wide.png) · [配色筛选](palette-review.md)

图像是应用实际光栅器对固定合成数据的输出，不包括操作系统边框。倍率模拟不等于跨屏 DPI 切换。第一轮 21 张画面，第四轮 36 张，归档上面的关键帧。以下命令在 `native/desktop` 复跑，`NEKO_NATIVE_EVIDENCE` 可省略，可指定新空目录导出。

```sh
cargo fmt --all -- --check
cargo clippy --locked -p neko-native --all-features --all-targets -- -D warnings
NEKO_NATIVE_EVIDENCE="$PWD/target/screens" cargo test --locked -p neko-native --all-targets
```

检查跨 344、360、520 三个宽度，401 至 700 的每个整数高度和两种状态，另测按键、撤回、敏感输入的无障碍树、滚动记录和真实光栅输出。[Windows 界面检查](native-windows.md)和实际长测分别验证系统交互和后台行为。

## 工程边界

- [主循环](../../native/desktop/window/src/main.rs)用 winit 等待系统事件，egui 负责布局与 AccessKit 语义，softbuffer 呈现软件光栅化的内容。无持续动画。常规收窗后保留约 20 秒，随后释放视图。敏感输入立即清理。托盘、会话事件与[共享后台](rust-service.md)分离。可视历史有 60 个采样和 12 条收据的上限。
- [构建脚本](../../native/desktop/window/build.rs)将同一组 SVG、图标和主题色编成日夜场景。内置正文和粗体由 Noto Sans CJK SC 按 OFL 子集化并改名，见[许可证](../../native/desktop/window/assets/FONT-LICENSE.txt)。更新中文静态文案后运行 `python scripts/native/subset.py`，需要脚本注明的字体和 fontTools。动态名称按需尝试系统字体。
- [Windows](../../native/desktop/window/src/windows.rs)使用系统托盘和会话观察窗。Linux 仅支持 X11，桌面提供 StatusNotifierItem 时才有托盘，可再次运行同一程序唤回。具体采集、凭据与系统绑定能力依[平台实现](rust-platform.md)而异。Linux 和 Wine 不能代替 Windows 交互验收。
- 托盘可用时，点 × 会收起窗口并继续已授权的分享。**托盘不可用时点 × 会退出**，Esc 或 Ctrl + W 改为最小化。若系统忽略最小化请求，仍可在原窗口暂停或退出。隐藏时失去托盘会暂停分享并唤回窗口，不会自动重启分享。已在途的数据可能已经到达服务端。
- Windows 在初始化和收窗前通过更新提示确认图标可用，常驻中借用状态刷新每隔至少 15 秒复查一次。Windows Shell 重建测试只针对本进程的临时图标。Linux 与 Tauri 共用[异步托盘](../../native/desktop/core/src/desktop/sni.rs)，监听总线和面板生命周期，状态更新只保留最新值。参见[隔离测试](../../scripts/performance/sni/README.md)。
- [WebView 候选](tauri.md)与 [Electron 窗台](visual-review.md)仍用于交叉检查。正式迁移前保留原构建、历史凭据、旧实验功能的退路。运行时与生产服务的切换条件见[能力表](capability-audit.md)。部署端未结问题检查未完成。

## 锁屏保护不可用

|尚无读数|监听注册失败|可操作的恢复说明|
|---|---|---|
|![冷启动等待数据](evidence/native/startup-empty.png)|![344 点停发状态](evidence/native/monitor.png)|![恢复说明](evidence/native/monitor-recovery.png)|

真实首次运行可能尚无任何读数，因此单列空数据帧。上面的「一次分享」采用已有本地趋势、尚未配对的状态。

Windows 如果无法注册会话通知，不能确认每一次锁屏。这时自动启动也要显示窗口，避免无提示地停发。分享、设备配对和更改偏好保持不可用，可以撤回、移除配对、查看[原因](evidence/window/restore-monitor-light.png)并退出重开。单次系统解锁不会让监听器恢复。[WebView 使用同一状态](evidence/window/session-monitor-light.png)。检查在注入注册失败后是否丢弃表单、停止上报与密钥交换，另验证正常锁屏不会变成永久故障。故障系测试注入，未强行干预 Windows 会话服务。
