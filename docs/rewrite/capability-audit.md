# Neko Status Desktop · 旧版能力与可靠性审计

审计基线为 `83349259253ccdaaab290e7cbca887b918c30f71`（1.5.0-beta.3）。结论只针对基线，便于删除旧源码后仍可用 `git show 8334925:src/main/status-service.js | nl -ba` 等命令复核。本文的「保留、改造、淘汰、暂缓」为产品与工程建议。新版本的交付范围、缺口和验收结果应按新代码及实测另行判定。

部署端 `neko-server` 本地磁盘未接入本次审计，按 `AGENTS.md` 记录为**未结问题检查未完成**，无法按 ID 分类、关联或关闭。未访问生产 API、真实用户目录、凭据、Windows 桌面、通知、注册表或 OBS。证据包括静态追踪和下文标明的离线模拟。历史服务联调文档只作为回归输入。

**阅读方式**　`M` 对应 `src/main`，`R` 对应 `src/renderer/js`，`P` 对应 `src/renderer/js/pages`，`A` 对应 `native/presence-agent/src`。表内省略 JS 文件扩展名。`T` 后的名称均指 `tests/unit/<名称>.test.js` 的已有覆盖线索，仅代表相关测试存在。箭头后为建议补做的验收，未标实测的路径均需另行验证。P0 涉及越权发送、敏感信息暴露或不可逆数据损失，P1 涉及可信度、可用性或资源消耗，P2 涉及一致性与维护成本。

## 一、先封住身份与发送边界

旧版同时存在设备密钥、用户会话、Activity 代理授权、更新源令牌、OBS 密码和推流密钥。它们的签发方、用途、存活时间不同。退出账号、停发状态、暂停提醒、关闭窗口、完全退出是五种操作。任何一项都不能暗示其他四项已经生效。

| 触发与入口 | 基线行为和定位 | 建议决策、影响 | 测试线索与验收路径 |
|---|---|---|---|
| P0 保存服务器、环境或设备密钥 | `P/config.page:115–182` 仅变更密钥时预检，网络失败可继续，`KEY_BOUND_TO_OTHER_DEVICE` 有接管确认。`M/ipc/config.ipc:8–9,64–135` 有 Activity 清理，但主会话、上报、队列缺乏统一边界。`M/status-service:245–259,433–452` 在采集前取密钥，`M/api-service:138` 在发送时再取地址 | **改造**。按标准化服务地址、账号、设备、授权版本绑定上下文。切换先冻结发送，取消旧任务，废弃旧采样，隔离旧缓存和队列，再验证新配置。新址必须重新授权。避免跨服、跨账号误发 | T config-ipc、api-ipc → 只换地址、只换密钥、端口变更、切换中断网、并发保存、接管取消、回到原地址。见 F3 |
| P0 登录、注册、刷新、旧令牌升级、修改资料、退出 | `M/api-service:577–613,660–670` 的 `/api/auth/{login,register,me,session/upgrade,refresh,logout,profile,device-key}`。`M/ipc/auth.ipc:46–115,194–305,345–387` 有离线缓存、可信错误分类和清理。`P/auth.page:290–336` 退出后可继续密钥模式，后续登录可能沿用旧密钥 | **保留协议，改造授权**。离线资料只读，登录与设备授权分别显示归属、失效及撤回结果。不同用户不得无提示继承设备。区分可信终止、可刷新、网络不可用、协议错误 | T auth-ipc、activity-auth-lifecycle → 旧 `token` 与仅 `accessToken` 返回体、刷新并发、离线启动、HTML 401、吊销、切号后旧回调。见 F4 |
| P0 无配置或本地服务不可达时登录、注册 | `M/ipc/auth.ipc:117–175,222–270` 本地测试路径保存明文测试账户，固定 `local-test-token`。`P/settings.page:310–314` 的 `enable2FA` 只写本地选项。`P/auth.page:328–336` 生成的密钥进入日志、提示及通知 | **淘汰** 发行版测试身份与虚假双因素开关。失败明确显示未登录。新密钥只在主动操作的受控界面展示，避免进入剪贴板历史、日志及系统通知。测试账号不迁移 | T auth-ipc → 生产失联、环回失联、重新打开、改密码、生成后检查界面事件和落盘文本，确保无密钥及测试回退 |
| P0 设备预检、握手、绑定 | `M/ipc/api.ipc:7,39–64`、`M/api-service:222–256,490–569` 包含 `/api/pair/handshake` 与 `/api/device/validate`。握手存在 IPC，未确认有完整用户入口。预检与上报的指纹生成方式需对齐 | **保留** 密钥连接与明确接管。握手须先核实服务端契约。新机、重装、迁移不能自动覆盖旧绑定。避免密钥进入 URL 或诊断 | T api-ipc → 合法、无效、绑定冲突、指纹变化、预检超时、取消接管、服务端拒绝。抓取脱敏请求形状核对三个入口 |
| P0 代理吊销、登出、终止会话 | `M/ipc/auth.ipc:90–112,292–300` 把 `AUTH_*` 错误码作为原因传入撤销。`A/pipe.rs:334–387` 只对 `disable/logout/account_change/credential_invalid/server_change` 等指定值做持久清理。存在留下授权、启动项与缓存的风险 | **改造**。类型化原因映射，先停本地任务并清除自动启动，再确认远端撤销，失败记录待处理。旧代理未确认停止前不得宣称已完全停止 | T activity-auth-lifecycle、代理 Rust 单测 → 逐个终止码检查命令、配置、重启与后台进程，失联时显示未确认。见 F4 |
| P0 应用启动、配置读写、备份恢复 | `M/app-shell:86–99` 初始事件取 `getAll`，`M/config-store:102–177,263` 涉及 safeStorage、明文回退及解密后返回。`src/shared/schemas.js:81–95` 通用配置键。写盘失败可出现内存已改、调用方成功、重启还原 | **改造**。界面只拿脱敏视图和专用命令。凭证库存取失败保持未连接，禁止明文降级。写盘成功后才发布新状态。撤回同意优先在本次运行生效，恢复时默认停发 | T secure-config、config-ipc、schemas、resilient-json-store → 无密钥库、磁盘只读或满、备份滞后、禁止明文、未知字段与版本兼容。见 F5 |
| P0 发生异常、启动或每十分钟冲刷诊断 | `M/diagnostics-service:18–64,90–113,134–235` 默认关闭，要求同意版本 1。最多 1000 条日志、单包 1 MiB、20 包及 20 MiB、14 天、6 小时去重。`M/api-service:630–651` 使用 `/api/v2/diagnostics/{capabilities,reports}`，先取设备密钥或账号令牌，再异步查能力。缺少版本上限时可能放行。停用会清队列，缺少全程身份与同意校验 | **保留自愿机制，改造队列**。入队前结构化白名单，过期检查前移。发送前重新核对身份、同意及明确支持的 schema。关闭时取消请求、清缓存和队列。无兼容能力则禁发，界面说明待处理状态 | T diagnostics-contract、lifecycle-diagnostics-behavior → 切服、撤回、版本缺失、过期、伪成功、离线、重启。见 F6 |
| P0 启动冲刷、托盘退出、窗口退出 | `M/lifecycle-service:11–67` 将最多 100 条 `client_exit` 存入 `lifecycle-outbox.json`，仅 `tray/window_close` 且有密钥，最多等待 1.5 秒。`M/api-service:616–629` 调 `/api/v2/status/lifecycle`。整体读改写，按当前密钥发送，缺少串行保护。`M/app-shell:336,434`、`M/main:318,1111`、`M/ipc/system.ipc:75` 退出路径有差异 | **改造**。以事件 ID 幂等确认，单写者按 ID 删除成功项，身份分区并设有效期。区分隐藏、崩溃、更新、系统关机和主动退出。无法保证契约时暂缓回放遗留队列 | T lifecycle-diagnostics-behavior 的源码断言不能证明并发正确 → 并发冲刷、强退、断网重开、换密钥、陈旧退出覆盖新在线。见 F7 |

## 二、状态、隐私和常驻成本

| 触发与入口 | 基线行为和定位 | 建议决策、影响 | 测试线索与验收路径 |
|---|---|---|---|
| P0 开机、应用启动、启动后 30 秒、手动停发 | `M/main:1215–1241` 开机路径有密钥便启动，正常启动另看 `enableAutoServiceStart`，30 秒保底可能重启用户刚停掉的服务。`M/status-service:153–244` 包含递归定时、看门狗、最多重启次数和延迟重启，部分定时器及在途阶段未取消 | **改造**。区分开机打开和开机发送。停发是持续用户意图，每次调度、采集、请求和回写都要核对当前任务代次。已交给网络的请求不能承诺撤回 | T service-ipc、report-recovery-policy → 虚拟时钟跨 500 毫秒、1.5 秒、30 秒和看门狗阈值，多次开始、暂停、休眠唤醒。见 F2、F3 |
| P1 开始上报、修改频率、空闲或亮屏 | `M/status-service:153–186,245–298,397–432` 默认 10 秒、下限 5 秒，启动时读取间隔。约 5 分钟空闲，采前台窗口、电池、SMTC 媒体及图标，图标路径查询调用 PowerShell。电量可能回落至 100% 充电。`P/settings.page:361–439` 保存频率未必立即更新调度 | **保留基础在线与空闲**。使用按需系统接口，标题、进程、媒体、图标逐项授权。无电池、锁屏与读取失败分别呈现，频率即时生效。避免长期反复创建 PowerShell | T service-ipc、system-ipc → 桌面机、笔记本、无权限、空闲临界、无媒体、锁屏、睡眠和更改间隔，核对采集次数 |
| P1 请求与回执 | `M/api-service:120–218` 的 `POST /api/v2/status/report` 为 multipart，Bearer 设备密钥，`data` JSON 再含 `deviceKey, deviceFingerprint, clientVersion, appVersion, runtimeSessionId, appName, packageName, status, batteryLevel, isCharging, screenStatus`，屏幕固定 `on`。可选 `data.music`、`screenshot` 文件、`file` 图标。调用方 `captureEnabled` 未进入此 JSON。2xx 可解析 JSON 即返回，`M/status-service:455–488` 即标成功 | **保留兼容契约，改造判定**。区分最后尝试和最后确认。严格解析约定的响应及重定向边界。不可把伪成功写入历史，未知值依服务端能力缺省 | T api-ipc、report-recovery-policy → 用本地模拟服务逐项验字段、文件名和 MIME，注入 200 业务失败、204、HTML、重定向、非预期 JSON。见 F1、F3 |
| P1 401、403、404、429、5xx、超时 | `M/api-service:181–218`、`M/report-recovery-policy:9–31`、`M/status-service:505–557` 可信错误与复验、Retry-After、瞬时故障抖动退避约 5–300 秒，确认密钥失效后停发。状态上报不等同于持久重放队列 | **保留分类与退避**。重试只取最新状态，暂停后禁止恢复。网络恢复合并唤醒，避免补发旧截图。后台故障只在需要操作时提示 | T report-recovery-policy → 可信失效与网关 401、无效 Retry-After、持续离线、恢复瞬间、暂停期间复网，断言同一时间最多一轮 |
| P0 隐身、全局模糊、进程规则、重启 | `M/config-store.helpers:148–160` 重置 `enableIncognito`，截图许可可能仍在。`M/status-service:299–392` 依赖隐身、保护范围及全局或前台进程规则，截屏前取前台进程。`M/system-utils:693–737` 整图缩小放大，模糊失败可发送原图。切焦、未知进程、背景窗口均可能破坏预期 | **禁止继承采集授权**。无法证明保护条件时丢弃整张图，未实现完整保护时关闭图片通道。进程匹配不保证屏幕其余区域安全 | T config-store.helpers 第 62 行附近锁定旧重置行为，screenshot-compression 主要覆盖编码 → 模糊异常、空结果、规则冲突、叠层、换焦、锁屏、重启。见 F1 |
| P0 手动预览、自动截图与最近上报 | `M/ipc/system.ipc:25–47` 可返回原图，`P/screenshot.page:622–722` 预览存在 CSS 处理，`screenshotMode` 写入未阻止自动上报。`M/status-service:307–355,433–488` 自动依同步或独立间隔和体积上限。隐藏标题时取消外发标题、进程、媒体和图标，但最近结果仍可带原标题、媒体和图片 Base64，成功日志含进程和曲名 | **改造**。使用同一份已净化的预览与发送对象。手动必须单次确认，撤回清除图片缓存，历史只记状态和原因。尚无安全路径时暂缓整项 | T renderer-services、screenshot-compression → 模拟截图字节与敏感标记查事件、历史、日志和请求，手动模式跨多个周期零自动采集。见 F1、F3 |
| P1 连接测试、设备元数据 | `M/api-service:263–287` 对 `/api/v1/auth/ping` 没有响应时可回退到向上报端点 POST 空状态对象，HTTP 可达与业务可用混淆。`M/main:1266–1286` 启动 10 秒有密钥即补发 `/api/device/meta`，另有 `M/ipc/api.ipc:66`、`R/core/app-init-runtime:589`、`P/screenshot.page:604` | **淘汰写入式探活**。只做无副作用的显式检测，超时、协议不兼容和拒绝分开显示。元数据合并并去重，暂停和未授权时不静默外发 | T api-ipc → 断网、404、反向代理 HTML、重定向，记录冷启动、暂停和空闲 10 分钟请求清单 |
| P1 设备页、图表、健康检查、托盘隐藏 | `M/main:285,1287–1297` 每 5 秒无异步互斥采集，8640 个槽按该频率约 12 小时。`M/system-utils:746–816` 度量连带联网探活。`M/ipc/system.ipc:69–71` 可独立再读。`M/ipc/service.ipc:75–221` 检查权限可能试截 1×1、执行 PowerShell，部分权限直接报允许 | **改造**。隐藏时停止图表刷新，历史按时间聚合并限制内存，只在授权后探测相关能力。健康页用最近一次实际结果与时间戳，无证据显示未知 | T system-ipc、service-ipc → 隐藏及显示状态对比 CPU、工作集、唤醒、进程创建与流量，慢采样不重入，不把试截图当作授权 |
| P1 免打扰、系统通知、字体与文件操作 | `M/ipc/system.ipc:103–156` 可写当前用户注册表，部分异常被吞。`P/settings.page:441–477` 有 30 秒轮询。另有字体、窗口、缓存、外链、打开或保存文件接口 | **保留应用内静音**。避免无说明更改系统范围偏好。通知只含非敏感摘要，失败可核验。限制外链协议，导出和缓存清理明确范围 | T system-ipc、windows-app-identity → 拒绝权限、全局勿扰、注销、重启、非法外链、用户取消、缓存清理后保留授权与队列 |

## 三、实验、独立代理和隐藏入口

| 触发与入口 | 基线行为和定位 | 建议决策、影响 | 测试线索与验收路径 |
|---|---|---|---|
| P0 实验总开关、动态入口、深链、后台恢复 | `M/config-store.helpers:148–160` 老配置开实验且缺推流子键时会补开推流入口。关闭实验重置部分视觉选项。`R/core/router:17–55,127` 控导航。`M/main:15,1127` 识别 `--page=activity`。`M/activity-agent-controller:233–429` 的功能启用与导航入口不同 | **改造**。功能权限在服务侧检查，关闭入口前先清点活跃任务并提供停用、撤销、卸载路径。旧主程序退出后可能仍有独立代理 | T config-store.helpers、activity-page → 枚举总开关、入口、已授权、后台、自启动组合，并验证恢复上次页面、命令行、第二实例 |
| P1 关注用户、规则、可见范围、应用与屏蔽 | `P/activity.page:27–30,1654–1730` 活动页面多档刷新。`M/ipc/activity.ipc:297–448` 管理分支含 `/api/activity/{users/search,follows,rules,me/privacy,me/apps,me/followers,blocks}`，多请求汇总可返回缓存或部分数据。`M/activity-agent-controller:648–721,800–866` 另有设备绑定与代理生效状态 | **保留独立价值，分阶段接入**。需要账号、兼容服务与范围受限的代理凭据。区分真实空数据、无权限、离线旧值和部分失败。删除模块会影响依赖关注提醒的用户 | T activity-ipc、activity-page → 局部失败、缓存过期、旧账号结果晚到、未关注或被屏蔽、页面隐藏取消轮询 |
| P0 动态发布、分享快照、撤回隐私 | `M/ipc/activity.ipc:126–268` 设置串行，有快照隐私待同步及回滚。`M/ipc/config.ipc:8–9,64,135` 通知和勿扰存在代理同步路径，通用隐私规则需重新核验时效。`A/network.rs:389–486,516–568,669–782` 在发布 presence 之前可上传 snapshots。`A/snapshot.rs:29–80,162–172` 用 BitBlt 复制屏幕区域，限 640×360、512 KiB，存在叠层风险 | **暂缓图片**。主截图和动态快照各自需要授权与撤回。停用先本地禁止，再重试远端收窄。模拟快照成功、发布失败，明确过期清理责任与远端遗留风险 | T activity-ipc、activity-auth-lifecycle 及 Rust 测试 → 断网撤回、重启、窗口被遮挡、权限变更、服务器只接受第一步。核对无后续上传 |
| P1 进程识别、后台、关注通知 | `A/main.rs:175–266`、`A/detector.rs` 未暂停时约 500 毫秒采样，消息循环约 100 毫秒，发布关闭并不等同于停止识别。`A/network.rs:979,1157–1312,1437–1453,1591–1877` 通过 `agent/bootstrap`、`events/stream` 与 `events` 做 SSE 和回退，包含去重、时效与通知图片缓存清理 | **改造**。只接收提醒时不采本机活动，离线指数退避，按服务和身份隔离游标、已读与缓存。事件无有效 ID、过期或不可信时跳过。静音时不取图片 | T activity-page、代理 Rust 测试 → SSE 断流、307、HTML、TLS 失败、重复或乱序、旧事件、休眠重连、免打扰和身份变更。历史问题见 `docs/用户关注与应用在线提醒/10_连接健康状态与服务端恢复清单.md` |
| P0 第二托盘、独立启动、安装器和卸载 | `M/activity-agent-controller:1119–1382,1494–1656`、`A/config.rs:36–68,111–181`、`A/startup.rs:7–30`、`A/pipe.rs:334–387`、`A/tray.rs` 涉及本机配置、DPAPI、HKCU Run 和命名管道。`package.json` 的 extraResources 落在 resources，`build/installer.nsh:2` 检查安装目录根路径且未可靠校验退出结果 | **必须有退场方案**。区分开发与正式实例。迁移先检测同一用户已知实例并确认状态，仅在明确授权下停用。路径不符或撤销失败时保留可操作提示。卸载不得默默留下后台发送 | T activity-auth-lifecycle、`scripts/validate-presence-agent.js` → 独立 Windows 测试用户或 VM 验证安装、原地升级、并行版本、失联管道、卸载后重登。脚本会触及启动项，普通工作目录隔离不足 |
| P0 推流入口、测试连接、应用 OBS、重置或导出 | `R/components/app-shell-controls:45`、`P/stream.page:130–152,252` 首次进入可能自动取密钥、测试 OBS、启动 5 秒轮询。`M/api-service:674–718` 用设备凭据访问 `/api/v1/stream/{key,key/reset,status,test-srs}`。`M/stream-service:40–105,151–229,269–399` 用 obs-websocket-js 的 GetVersion 和 SetStreamServiceSettings，支持 RTMP 配置和明文导出，无实际开播或停播。存在查询串密钥、密码编码回退与配置透传风险 | **从核心暂缓**。OBS 用户需要独立迁移说明。若恢复，仅在显式操作时连接、读密钥或写 OBS，重置说明影响，导出提示敏感内容，离页断连，禁用明文回退 | T stream-ipc 为模拟依赖 → OBS 不存在、认证失败、SRS 不通、导出取消、禁用实验再重开、换服，检查轮询与连接归零。`R/services/stream-client:17–37` 的模拟分支不可充当验收 |
| P1 公告阅读、弹窗、回执与管理 | `P/announcement.page:540–578,1055–1078,1339–1420` 首次延迟与约 60 秒轮询、紧急弹窗、已读 ID、失败后可手动启用本地模拟。`M/ipc/announcement.ipc:18–109`、`M/api-service:296–458` 对 `/api/announcements` 做增删改查和 `/receipt` 浏览或确认 | **阅读按需保留，管理移出常驻核心**。跨服及账号隔离已读，明示回执，管理权限服务端强制。失去内置管理会影响管理员，须给出原入口替代说明。发行版移除模拟公告 | T announcement-ipc → 普通用户拒绝写、离线不生成假消息、同 ID 跨服、重复回执和紧急消息去重 |
| P2 开发控制台、独立调试面板、UI 实验室、Quiet 与曲线载入 | `M/app-shell:193,245,649`、`M/ipc/developer-mode.ipc` 有额外窗口、调试工具、重载与截图参数调节。`R/core/appearance:55–121`、`P/ui-lab.page:191,331`、`R/components/loading-system:574` 涉及外观门控、运行中采样及动效。外观实验与常规字体颜色并存 | **保留可读诊断及系统外观，淘汰生产调参入口**。诊断用脱敏事件、时间与操作建议。视觉基准和压力测试仅开发态使用，遵循减少动态效果与缩放偏好 | T developer-mode-ipc、appearance-profile、loading-system、ui-lab → 发行构建拒绝调试指令，键盘路径可达，减少动态效果、缩放和高对比验证 |

## 四、桌面壳、更新与依赖

| 触发与入口 | 基线行为和定位 | 建议决策、影响 | 测试线索与验收路径 |
|---|---|---|---|
| P1 首次启动、主窗、关闭与托盘 | `R/core/router:17–37` 有仪表盘、控制台、设备、截图、服务、动态、推流、更新、设置、关于、公告、UI 实验室共 12 个路由。`src/renderer/index.html:2531–2983` 另有服务、个人资料、规则、认证、首次认证、接管提示和确认、更新、公告弹出和删除等对话框。`P/auth.page:360–366` 有头像编辑。`M/app-shell:193–458,649` 包含独立窗口、最小化、询问、隐藏、退出、托盘、动态暂停及后台保留 | **合并工作流**。保留可由托盘完成的查看、停发、恢复和真正退出。状态与后台代理分别可见。保留授权和接管确认，退出后不留无法察觉的任务 | T windows-app-identity、ipc-index，`tests/smoke`、`tests/visual` → 仅键盘、托盘重建、双启动、关闭偏好、显示器切换、缩放、无网络首开 |
| P1 关于、更新源与自动检查 | `R/core/app-init-runtime:586`、`P/about.page:101–115` 有 GitHub 及外链。`M/main:586–680,912,1136,1245–1264` 和 `M/update-source:61–90,130–218,252` 涉及 GitHub/Gitea、手选或智能源、stable/beta/nightly、启动后 15 秒和半小时检查。`M/startup-update-gate:254–278,336–348` 另有启动阶段，`package.json` 的 dev:startup-update 系列仅模拟 | **保留可选择的检查**。启动不依赖第三方可用性，展示实际来源、版本和发布时间。更新授权限定来源，隐私敏感模式禁止静默请求。关于页用包内元数据 | T update-source、update-speed、startup-update-gate → 来源切换、私有源、限流、超时、跳过版本、模拟与真实服务隔离 |
| P0 自动下载、待安装、回退、ZIP 或安装包启动 | `M/ipc/update.ipc:83–121,125–222,258–313` 的完整性检查与配置有关，计算摘要不能单独证明来源。回退候选受稳定版列表顺序影响。`M/update-installer` 与 `M/update-launch-coordinator` 涉及 ZIP 可执行文件选择和启动前停止进程 | **暂缓无可信校验的自动执行**。签名、来源、目标平台、版本、文件一致性全部通过才允许安装。[核对安装目录与签名](rust-update.md)，安装版复验本地包，便携及无法识别的副本只报告同产品 ZIP 版本，不接管其他安装或回退 | T update-ipc、update-installer、update-launch-coordinator → 错误包、下载中止、旧版本、被替换、Windows 拒绝执行、更新后代理和关键设置完整性 |

旧运行时由 Electron 40、electron-builder、Windows NSIS/ZIP、PowerShell、Win32、safeStorage、代理 DPAPI/WinHTTP、OBS WebSocket、Phosphor 图标和 Chart.js 等构成。`package.json:45–112` 与 `native/presence-agent/Cargo.toml` 为依赖核对入口。默认生产和本地服务、SRS 地址及端口在 `M/config-store.helpers:1–32,111–122`，更新源默认值另见 `M/update-source:3`。替换技术栈时分别核对网络行为、系统接口、版权许可和打包来源。`docs/diagnostics-improvement-program.md` 的 Android 预留及独立方案文档不等于 Windows 已实现这些能力。

**IPC 对账**　`src/shared/ipc-contracts.js:1–128` 声明 89 个通道和 17 个事件，开发面板有两个同名双向值。按前缀计，通道为 config 4、service 8、autostart 3、screenshot 1、system 10、privacy 1、activity 7、pairing 1、api 3、stream 9、auth 8、update 10、device 1、app 8、notification 1、dialog 2、cache 2、announcement 5、dev 5。事件为 app 2、log 1、service 3、update 5、startup-update 1、system 1、announcement 1、activity 1、dev 2。核验时沿 `src/preload/index.js`、`M/ipc`、调用页和实际处理结果追踪。`T ipc-contracts、ipc-index、schemas` 只能佐证契约、注册和部分输入约束。单独存在常量、演示 UI 或模拟桥接不能证明功能闭环。

**非界面入口**　迁移和回归时还须核对这些启动参数与环境开关。

- `M/main:14–37,122–137,433–469`、`M/ipc/service.ipc:49` 处理 `--autostart`、`--page=activity`、`NEKO_DEV_RUNTIME_EXE`、`NEKO_USER_DATA_DIR`、`NEKO_DISABLE_HW_ACCEL`、`NEKO_PARENT_DEV_WATCH` 和 `NEKO_STARTUP_TRACE`。区分用户偏好、开发辅助、故障追踪与自动启动。
- `M/startup-update-gate:321,398`、`M/update-installer:190–203` 包含 `NEKO_DEV_STARTUP_UPDATE_SCENARIO`、`NEKO_ALLOW_DEV_AUTO_UPDATE`、`NEKO_UPDATE_RELAUNCH_STRATEGY` 和安装器参数 `--force-run`。更新模拟不应触发真实安装。
- `M/activity-agent-controller:836,1531–1547`、`A/main.rs:62–99,178` 和 `A/startup.rs:18–24` 包含 `--embedded`、`--background`、`--channel=dev`、`--shutdown-for-update` 和 `--clear-activity-identity`。逐项确认作用域与结果。不可把发出命令当作清理成功。

## 五、配置与历史数据迁移清单

`M/user-data-path:39–69` 对应正式 `%APPDATA%/neko-status-desktop/neko-config.json`、开发 `NekoStatus Dev`，另有 `NekoStatus`、`Neko Status`、`neko_status` 等候选。旧版绝对路径覆盖 `NEKO_USER_DATA_DIR` 会阻止自动复制。`M/resilient-json-store:21–94` 有临时文件、回读、重命名、备份和损坏隔离。建议只读识别来源，展示候选与缺失项，按版本导入新目录，保留原文件。恢复备份时禁止复活敏感授权。解析错误仅显示原因与恢复动作，避免包含原文片段。

下表覆盖 `M/config-store.helpers:17–122` 全部 95 个顶层默认键。以同角色的脱敏合成配置验证首次导入、重复导入、破损主副本、跨版本回退及未知键。参考 T user-data-path、config-store.helpers、secure-config、resilient-json-store。

| 处理策略 | 旧字段 |
|---|---|
| 地址与间隔校验后仅作候选，设备重新确认 | `deviceKey deviceId reportInterval serverMode serverUrlProd serverUrlLocal serverConfigured reportIntervalMode` |
| 仅预览影响，截图与隐身重新确认，规则检查兼容性 | `enableScreenshot screenshotInterval screenshotMode syncScreenshotInterval enableIncognito incognitoScope blurAllScreenshots privacyRules` |
| 保留安全偏好，启动和恢复策略按新行为重新确认 | `enableAutoStart minimizeOnAutoStart startupDelayMs enableAutoServiceStart closeAction enableAutoRestart maxRestarts restartIntervalSec watchdogTimeoutSec enableNotification doNotDisturb` |
| 映射可支持的外观，舍弃旧布局坐标 | `themeMode darkModeStart darkModeEnd seedColor customSeedColor glassEffect uiScale uiFont restoreLastState authListCollapsed dashboardLayout` |
| 不继承实验权限、开发权限及开发参数 | `enableExperimentalFeatures enableExperimentalActivityEntry enableExperimentalStreamEntry enableExperimentalUiLabEntry enableExperimentalCurveLoaders loadingCurveStyle uiAppearanceProfile debugEnabled developerUiInspectEnabled developerUiInspectIncludeHidden developerUiuxTuning developerScreenshotTuning` |
| 独立核验代理、设备归属与待撤回状态，禁止自动启用 | `enableActivityFeature enableActivityPublishing enableActivitySnapshots enableActivityBackground enableActivityAutoStart activityInstallationId activityDeviceBindings activityBoundUserId activityDeviceId activityDeviceName activityOnboardingSeen activitySnapshotPrivacyPending` |
| 更新源须验证后重建，令牌重新授权，丢弃旧包执行路径和缓存 | `githubOwner githubRepo githubToken updateSourceType updateSourceMode activeUpdateSourceId updateSources personalUpdateBaseUrl personalUpdateRepo personalUpdateOwner personalUpdateRepoName personalUpdateToken autoCheckUpdate updateChannel autoDownload skippedVersion lastUpdateCheck changelogCache pendingInstall` |
| 重新登录，不复用本地测试身份或未经服务确认的安全选项 | `authToken authRefreshToken authAccessTokenExpiresAt authRefreshTokenExpiresAt authSessionState authClientInstanceId authUser authPromptDismissed localTestAccounts enable2FA` |
| 重新同意、按身份分区，推流单独管理 | `readAnnouncementIds diagnosticsImprovementEnabled diagnosticsConsentPolicyVersion streamConfig` |

默认键之外还需检查以下数据。

- `lastPage`、`_secure.values` 与 `streamConfig` 子键。`M/config-store:11–20,62–70` 列出六类受保护字段。加密值不可搬至另一系统账户直接使用。确认密钥库失败时不把旧凭据写入新目录。
- Renderer 本地存储中的 `neko-theme-*`、`neko-custom-theme-color`、`neko-ui-*`、`neko_layout_config`、`neko_privacy_rules`、`neko_blur_*`、`announcement_use_mock` 与 `_neko_mock_announcements`。这些镜像不能充当授权依据。
- `%LOCALAPPDATA%/NekoStatus/presence-agent/profile.v1.json` 及开发通道、启动项、快照缓存、`diagnostics-queue`、`lifecycle-outbox.json`、备份、损坏隔离副本及启动日志。`M/main:104–174,1114–1125` 的启动诊断和异常报告是不同路径，均需敏感数据检查。
- 诊断契约见 `M/diagnostics-registry`、`M/diagnostics-redactor`、`docs/feature-diagnostics-manifest.json` 和 `scripts/verify-diagnostics-contract.js`。基线 schema 与同意版本均为 1，贡献覆盖配置、认证、状态、渲染器和更新。新增源码按根规则声明贡献或豁免理由，注册表调整需同步 schema、权威文档、黄金样本、测试和发行说明。增加此前禁止的数据类别还需更新同意版本并重新确认。

## 六、离线故障注入记录

以下为本次在 Linux、Node.js 24.22.3 用 `node:vm` 加载旧版模块的实测记录。按模块注入内存配置、文件系统、定时器、窗口和 API 替身，使用合成字节、虚构凭据与 `.invalid` 地址。F3 还把捕获到的实参传给真实 `api-service` 函数，用替身 `fetch` 检查最终请求。以下为复现步骤和验收依据，临时探针未作为自动化测试入库。

| 编号 | 故障注入顺序 | 实际观察 | 新实现通过标准 |
|---|---|---|---|
| F1 | 启用截图、隐身、both 和全局模糊，先执行 `mergeDefaults`。另在隐身仍开启的运行中模拟无进程、合成标题、模糊抛错、返回 `{success:false}` | 重载后截图开而隐身关。运行中原字节交给上报，标题在请求中隐藏，最近结果保留原题并标成功 | 恢复后敏感能力默认关闭。保护失败无图，标题不留存，拒绝结果不算成功 |
| F2 | 调用 `restart()` 后立即 `stop()`，再触发 500 毫秒延迟回调 | `isRunning` 恢复为真 | 停发优先，迟到回调无副作用 |
| F3 | 挂起截图，停止服务、禁用截图、切换密钥与服务器，再交还旧截图。模拟 200 业务失败 | 额外一次请求携旧 Bearer 与图片去新地址。`captureEnabled=false` 仍带图片，`isRunning=false` 与 `serviceState=running` 并存 | 旧采集不入网，不覆盖停发状态，新地址不接收旧身份 |
| F4 | `auth:me` 返回可信 `AUTH_SESSION_REVOKED`，记录撤销参数 | 撤销收到字面错误码，用户令牌清除，设备密钥保留。持久代理清理风险来自静态分支比对 | 终止原因命中代理清理路径，设备授权单独可见可撤回 |
| F5 | 配置写盘持续抛错，分别读当前与重载值。另关闭 safeStorage 并设置合成密钥 | IPC 返回成功，内存为关，重载为开。无密钥库时写入明文，`config:getAll` 可见该值 | 写失败可见，撤回维持停发，敏感字段无明文副本 |
| F6 | 同意版本 1，直接向内存队列放过期包，挂起能力请求，切服换钥后只返回 `diagnosticsUpload=true` | 旧凭据和旧包交给新地址，缺 schema 上限仍放行。此处直接调用 flush，未经过启动清理 | 每次发送前拒绝过期、身份过时和能力不完整的包 |
| F7 | 预置一个退出事件并挂起首次冲刷，再调用 `recordUserExit('tray')`，第二轮模拟离线，最后释放第一轮 | 同一 ID 被尝试两次，第二轮保留的新版退出事件被首次冲刷的旧视图覆盖 | 冲刷串行或合并，确认仅删除对应 ID，失败项重启后仍在 |

发行前仍需在隔离 Windows 环境验证真实 UI 自动化、凭据库重启、锁屏与多显示器、安装与卸载、旧代理退场以及空闲资源消耗。涉及服务端能力、错误码、幂等、接管和会话撤回的契约应先用本地模拟服务覆盖，获得授权后再在隔离联调环境核实。
