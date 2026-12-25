# Changelog

All notable project-level changes are tracked here. Keep `release_notes.txt` as the draft for the next GitHub Release, and move durable release history into this file after publishing.

## Unreleased

### rewrite-v2 · 独立开发分支

- 服务要求延后时，首页与托盘明确等待原因，跨日重试会标出日期。分享前说明实际发送可能延后。

- 离开试算页也会提示排除名单保存失败。下次分享标题或截图前可以补回遗漏的应用，或明确确认当前名单。

- 确认分享前，在按钮旁核对实际范围、排除内容和停止时间。即使刚从试算返回，小窗口也看得到。

- 从备份恢复设置、修改偏好或移除受锁密钥后，旧地址不会再被自动填回配对表单。保留可恢复的排除项。

- 暂停未确认时可再次停发，旧撤回答复不再覆盖新会话。配对时检查旧程序冲突并核对后台实际结果，及时刷新移除后的凭据状态。

- 减少托盘常驻时的内存累积。相同状态复用菜单，收窗后按需生成完整读数与回执，保持采样频率和授权控制。

- 阻止双击穿过页面误启分享、移除配对或撤回权限。按住回车不会连续删除多条隐私规则，单击暂停仍立即生效。

- Windows 安装版与便携版分别检查 EXE 和 ZIP。支持主动打开对应的 GitHub 发布页，在本机比对文件大小和 SHA-256。核对期间可以返回或暂停，应用不会下载或执行文件。

- 开发分支默认启动和构建 Electron v2。提供 Win x64 ZIP、当前用户安装器与 SHA-256，保留 v1 专用命令。

- 托盘用闭眼和睁眼两种轮廓区分已停和仍在分享的状态，覆盖八档像素尺寸。

- 配对前持续显示校验后的服务地址，在首页显示标题回执，明确前台排除规则的适用范围。

- 修复慢速读盘期间分享已到期或锁屏后仍可能继续处理的情况。

- 外部恢复或同步配置时停止使用旧密钥与排除名单。开发环境和用户安装目录分别保存设置。

- Electron 在读取标题前保守匹配等价程序名，跳过与服务端元数据和隐身占位重复的标题。Windows 组件不完整时仍能看本机读数并移除配对。

- 隔离便携副本与安装版的更新权限。便携版仅手动检查匹配的 ZIP，安装版需核对位置、收据和签名。

- 为 Windows 原生版新增同机试算成本测量，分开报告首页、静止试算与连续切换的 CPU、内存和响应时间。

- 在合成桌面点选编辑器、便笺和阅读器，区分无标题与未识别，明确排除名单的采用与放弃。

- 为旧版启动项交接补上浅色与深色断网提示断言。

- 把已发布旧版可能延迟上报的风险写入交接页、安装引导及包内说明，校准配对移除入口，开发验证分支排除镜像联动。

- 将便笺和无标题应用作为固定试算场景，统一合成画面与截图的色块计算，保持原有授权和上报格式。

- 修复回退客户端在手动停止、关闭自动上报或更换身份后被延迟任务再次启动的问题，移除旧首页模拟开关回调。

- 修改服务或账号立即清空旧凭据，阻止旧输入框延迟写入。配对重试会恢复键盘焦点，暂停和错误可由读屏器获知。

- 首页读数、趋势端点、电源和无障碍摘要同时过期，跨天唤醒或时钟回拨后只绘制可信的最近区段。

- 保留 Linux 两组正式测量及 Windows 五版第三轮探针的脱敏原始记录，可离线复算并逐字节核验。

- 扩展真实 Windows 窗口验收，核对导入期间源文件被替换、备份重新授权与全程保持本机静默。

- 旧版偏好先预览再导入。显示来源、应用增量和前后值，切换备份或内容变化后旧预览失效。可再次查看曾跳过的设置。

- Windows 原生窗口按任务栏、实际外框与缩放安排首次打开和重建位置，短时返回保留手调尺寸。

- 在一次性 Windows 运行器增加真实窗口分享验收，覆盖明确授权、丢回执、重试、撤回后静默和退出通知。

- 在 Windows 读取标题长度前先确认授权和应用排除规则，截图后仅重读同一窗口。路径截断、身份变化或文本损坏时放弃本次采集。

- 排除名单保存期间锁定编辑。Esc 离开后，回执不再跳转新打开的页面。范围确认页标明将保存或清空的名单，试算开关始终临时有效。

- 区分 Windows 登录项为空、属于本安装、已有其他命令或读取受阻，停止覆盖归属不明确的项。修复登录项错误误报为用户配置损坏。

- 扩展 Windows 托管窗口检查，按实际 DPI 核对三种客户区、逻辑焦点、最小化和最大化还原。

- 排除名单拒绝零宽、换向等隐藏字符，无法核对程序名时跳过标题和图像。保留存在歧义的原始配置，禁止静默改写。

- 保留上轮确认，分开本轮预检、发送和收到确认。五分钟间隔提示网页可能短暂离线，图像处理报错不再暗示文件一定未保留。

- 为安装版增加 Windows 登录启动、无主窗驻留、二次唤回及卸载后清理的集成验证。

- 旧版安装和卸载会先确认活动代理已退出，升级保留登录项。普通卸载只清理归属当前用户和当前安装位置的精确命令。

- 原生窗口切换登录方式时，焦点会准确进入新输入框。Windows 验证增加合成中文编辑、密码框角色与返回焦点检查。

- 查看与撤回页的「暂停分享」统一放在页头。窗口缩小时截图权限保持首行，明确提示 16 × 10 色块。单选分段用短线指示选择，首次开启说明基础权限。

- Windows 对照报告用原始字节判定内存降幅，检查空闲到实时阶段之间的确认间隔，过渡峰值仅计进程归属明确的样本。保留原口径供复查。

- 回退版活动代理在登录时复核后台和自启授权。配置被占用、损坏或版本不兼容时保留原件，注册表内指向其他安装位置的同名登录项也会保留。

- 回退版无法读取退出通知队列时会保留原件。服务已经确认、但本机清理暂时失败时，同一进程下次尝试会先清理已确认记录。

- 隔离试用使用测试身份，配对、状态报告与退出通知只接受明确的本机回环 IP。测试模式不提供应用更新、自启、真实窗口标题和截图。

- 当设置中的地址或偏好损坏时，移除配对会保留仍可核验的排除项。未知格式和冲突写入会被拒绝，完整主配置中已移除的规则不会被旧备份重新加回。

- 回退版遇到设置文件被占用或读取失败时会先提示并退出，保留原件。首次复制历史配置时，即使目标文件在复制前刚刚出现，也不会覆盖。

- 两个 Rust 候选共用 Linux 托盘实现。检测到隐藏时丢失控制入口后会暂停并恢复窗口。无托盘时可以最小化，点 × 退出。Windows 在初始化和收窗前检查系统能否更新通知图标。

- 当旧设置不可读、编码无效或超过读取上限时，导入会停止。较早的备份可能缺少最新的隐私排除项。

- 试用版遇到系统托盘初始化或更新失败时提供最小化和明确退出入口。隐藏中失去控制入口会暂停分享并尝试恢复窗口。

- 快速收窗、锁屏或休眠后，关闭的授权表单无法再开始分享。已确认的托盘任务可以继续，锁屏打断在途采集，下一次状态按离开处理。
- 交接页区分旧版正在运行、存在自启项与无法判断三种情况。配置内重名字段可能掩盖排除规则，发现时保留原件并阻止覆盖。

- 配对前检查本机配置，遇到无法完整读取的设置会先阻止凭据发送并给出恢复步骤。带有设置警告时，新开的配对表单要求重新填写服务地址。

- 托盘区分四种授权组合，旧版仍可能发送时会明确提醒。隐私试算展示同一张合成桌面的保护结果，并说明试算期间真实分享是否继续。

- Windows 锁屏监听注册失败后，Rust 候选会停发，清除待确认凭据，显示故障原因与退出入口。唤醒和解锁都不会自行解除保护。

- 修复超长粘贴可能把配对请求发送到截短地址的问题。移除配对遇到磁盘故障时保留风险提示和重试入口，登录前说明交换设备密钥要使用的字段。

- 两种 Rust 宿主增加 Windows x64 免安装包和当前用户安装包。升级中断后可以恢复程序、开始菜单和卸载登记，卸载保留旧版和当前配置。

- 新增无需浏览器运行时的 Rust 窗台。短窗保留接收方、授权范围和暂停键，打开记录时可跟住正在看的回执。夜间、高对比和跨日状态单独处理。

- 新增 Tauri 2 与 WebView2 独立候选，共享 Rust 核心。登录或验证通过后，只有发起请求的可见界面才能继续完成配对。启动时无法读取配置会保护原密钥和排除名单。
- 收起、锁定和休眠会取消尚未确认的配对。等待分享开始期间提供立即停发，超过授权期限仍未确认停发时提示手动暂停。失败的安装交接须收到明确的拒绝后方可重试。

- 由 Rust 接管限时分享、撤回、断线重试、休眠和退出。更新检查限定同一产品，安装与回退前要求完整性和 Windows 同签名验证。

- 修复 Windows 长期无人输入时的离开状态，保留系统时钟计数回绕边界。

- 修复比较版主文件被占用时，备份可能提前丢失排除规则的问题。

- Rust 桌面内核接入 Windows 用户级 DPAPI、系统读数、前台和互斥控制、旧配置迁移与真实 V2 API。失败写入保留备份排除规则，凭据不从备份自动恢复。

- 新增 Rust 版指令校验和截图保护。与窗口共享测试输入，截图只以 16 × 10 的量化色块进入发送层，锁屏、窗口变化或规则异常时丢弃。

- 新版采用独立的窗台界面。首屏直接区分本机趋势、当前授权和最后确认，收窗后清除凭据草稿，暂停与撤回可分开操作。加入图片保存失败和结果未知的记录、仅合成内容的隐私试算与可选限时。
- 新增独立的 Neko Next 候选内核与托盘宿主。只在本机开始，主动配对后按次授权，支持定时停止、撤回、短历史和仅保护图模式。退出后不恢复分享。
- 修复回退版的受锁凭据、刷新并发、隐私规则、异常截图、断线确认和停止时晚到回调。在本地真实 server-import 路由上验证设备指纹预检、报告和退出。
- 为开发分支增加 Windows 系统绑定测试、进程树统计和视觉场景隔离。默认安装与正式发布入口保持原版。

## 1.5.0-beta.3 - 2026-08-01

- Added resilient desktop refresh sessions, cached-account offline state, encrypted credential migration, atomic configuration recovery, and indefinite weak-network status-report recovery without consuming internal watchdog restart limits.
- Added the default-off, anomaly-only Software Improvement Program with versioned feature contributions, dual redaction, bounded/deduplicated offline queue, capability negotiation and CI contract gates.
- Added explicit tray/window exit outbox delivery and runtime-session-aware dashboard disconnect reasons, plus Android OpenAPI/DTO/capability placeholders without enabling mobile collection or upload.

## 1.5.0-beta.2 - 2026-07-26

- Made the optional personal Gitea Git-ref sync non-blocking so a temporary distribution-server outage cannot prevent GitHub from building and publishing a verified beta release.

## 1.5.0-beta.1 - 2026-07-26

- Added the experimental quiet appearance profile with persistent, gated selection, startup-safe local mirroring, classic fallback controls, and synchronized main-window, popup, startup-update, and developer-panel styling.
- Reworked the desktop visual system across dashboard, Activity, announcements, authentication, settings, updates, streaming, screenshot, service, and device-status views with local icon assets, stronger focus semantics, responsive navigation, and local avatar fallbacks.
- Stabilized CPU and memory trends by retaining Chart instances, using fixed time buckets, updating only the active bucket, preserving no-animation refreshes, and removing chart-area grid lines.
- Added bounded, stable scrolling for search, application visibility, followers, blacklists, complex rules, announcement, history, and health-result lists; independent content cards now top-align without stretching their neighbours.
- Updated UI Lab to default to an appearance preview and activate curve feedback only in its dedicated tab; added quiet-profile chart styling and appearance controls.
- Made announcement and other dynamic list rendering preserve scroll position, selection, and keyboard focus while applying bounded enter, exit, and reorder motion that respects reduced-motion preferences.
- Added visual regression infrastructure, baselines, scale/theme/reduced-motion coverage, and CI artifact upload for the UI matrix; expanded unit coverage for appearance gating, trend stability, list behaviour, accessibility, and rendering fallbacks.

## 1.4.1 - 2026-07-15

- Reworked Activity connection health reporting around independent local IPC, receiver, publisher, provisioning, and lifecycle states, with stable degraded and recovery feedback instead of a single flickering connection flag.
- Fixed Activity API redirect, HTML, unsupported-route, credential, throttling, and transient-error classification; added bounded SSE recovery, polling fallback, heartbeat tracking, cursor reset handling, and retry backoff.
- Fixed hidden or locally detected applications being presented as actively shared; the client now reports an application as shared only after the server confirms an active Presence state.
- Added stable per-installation Activity identity for development and production channels, improved re-enrollment and account/server switching cleanup, and prevented Activity-only devices from appearing as unknown status-reporting devices.
- Redesigned the Activity page with a persistent service-status card, clearer per-capability feedback, actionable diagnostics, accessible status announcements, safer settings transactions, and explicit partial-data failure states.
- Improved update installation coordination so the background Activity agent must exit cleanly before the installer is launched.
- Expanded Native Agent, IPC, authentication lifecycle, renderer, update, smoke, and packaged-resource validation coverage.

## 1.4.0 - 2026-06-22

- Added the opt-in experimental following activity module with per-app publishing, follow rules, privacy controls, Windows notifications, and optional application-window snapshots.
- Added the standalone Rust presence agent with scoped credentials, SSE/polling event delivery, background operation, tray handoff, and update-safe lifecycle management.
- Added the optional mathematical-curve loading system and UI Lab, with shared scheduling, reduced-motion fallbacks, and independently controlled experimental entries.
- Standardized loading and button-busy feedback across startup, updates, announcements, settings, authentication, service, and activity flows.
- Updated the default production service endpoint to `https://nekostatus.koirin.com`.
- Improved cleanup when signing out, switching servers, disabling experiments, updating, or uninstalling.

## 1.3.0-beta.3 - 2026-05-31
 
- Added screenshot compression and optimization core algorithm, supporting configuration of resolution, format selection (JPEG/PNG/auto), target/max bytes, and resolution scaling bounds.
- Added Visual CSS token visual parameter tuning (card/button border-radius, font scaling, opacity) in Developer Mode with persistence.
- Added live screenshot compression debugging and computed styles inspect details (rounded borders, line height, margins, padding, gap, background colors) in Developer Mode.
- Optimized app-theme color picker with real-time swatch preview.
- Optimized autostart registration and Windows shortcut creation to reduce AV false positives.
- Fixed Developer Mode UI positioning and misalignment.
- Added comprehensive unit tests and verify script static scans for screenshot tuning.
 
## 1.2.11 - 2026-05-20

- Fixed update installer relaunch after installing a new version.
- Fixed Windows taskbar identity and icon handling for dev and packaged builds.
- Fixed config loading for users upgrading from older app-name storage paths.

## 1.2.9 - 2026-05-19

- Added personal repository update source support and synchronized GitHub/Gitea release publishing.
- Improved update center repository diagnostics, speed estimation, loading feedback, and source-specific UI states.

## 1.2.6 - 2026-05-17

- Continued the Electron team-readiness refactor with shared IPC contracts, preload-mediated renderer access, and modular main-process IPC registration.
- Added stronger IPC payload validation for auth, config, stream, and update-related flows.
- Expanded Node test coverage for API IPC, config IPC, IPC index exports, schemas, auth IPC, service IPC, stream IPC, system IPC, and update IPC.
- Kept Windows build and release workflows aligned with the documented release process.
