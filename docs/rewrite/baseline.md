# 原版证据 · 8334925

以 Git 中的 `v1.5.0-beta.3` 为准。只存在 main 分支。`_archive_electron_v1` 是历史版本，`docs/Tauri重构/` 是 2026 年 5 月的提案。实测不沿用其中的内存、进程或安全假设。任务只涉及 Windows 桌面端，不改变 Android 或服务端。

## 一个请求经过哪里

```text
主窗 12 路由和模态框 ─→ services → preload → shared IPC / schema
  ↑ APP_INIT / 推送                          ↓
app-shell (主窗、托盘、开发面板、选择器) ↔ main (组装、开机、启动更新窗、退出)
                   ↓                         ├─ config-store → safeStorage、原子文件与恢复
                 IPC handlers                ├─ startup-update-gate / update-installer → 校验、协调退出
                   ├─ status-service → system-utils → 读空闲、窗口、媒体、电源、截屏
                   │                     └─ api-service → multipart report / validate
                   ├─ auth / api → 登录、刷新、配对、公告、元数据
                   ├─ diagnostics-service / lifecycle-service → 各自队列 → API
                   ├─ stream-service → OBS WebSocket / SRS 配置
                   └─ activity-agent-controller → 当前用户管道 → Rust Presence Agent
                              代理自有令牌、检测器、可选缩略图、SSE/轮询、通知、托盘租约
```

- `src/main/app-shell.js` 管主窗口、开发面板、按显示器构建的窗口选择器与托盘。关闭可隐藏、确认或退出。`main.js` 还管启动更新窗。原版另有弹出菜单、通知、权限、登录注册、密钥接管、公告、设置、更新安装与回退等对话框。托盘交接仅针对活动代理。
- `tests/visual/electron-visual-app.js` 中的首屏、控制台、设备、截图、服务、关注、推流、更新、设置、关于、公告、实验室共 12 个路由，另有健康、失败、长列表、确认删除与 quiet 等状态。浏览器内容不代表托盘和原生窗口权限。见 [实际运行的脱敏状态](evidence/before/beta.jpg)。旧版把「服务运行中」「等待上报」「自动捕获」放在不同位置，用户很难知道刚才是否送达。
- 主进程的启动延时、1.5 秒延时与 30 秒兜底，启动门禁、15 秒追加更新和半小时轮询，10 秒设备元数据同步，3 秒后启动的 5 秒系统采样，与递归上报、看门狗、重启、退出限时刷新、诊断队列刷新相互独立。渲染进程还有主题整分计时、设置、公告、更新源诊断、实验室、推流轮询、加载曲线与图表。代理有心跳、恢复退避、检测、快照、接收、托盘和管道任务。关闭主窗不等于释放所有任务。
- 重点风险为延迟自启覆盖暂停、在途回调拿到新地址、模糊异常保留原图、配置加载关闭隐身、凭据进入 UI、队列缺少目的地绑定。实验链路与复现详见 [能力审计](capability-audit.md)。旧文档里的命令和注释不能代替实际实现。
- `api-service.js` 提供登录、注册、个人资料、会话升级/刷新/注销、生成设备密钥、配对、密钥验证、诊断能力协商与上传、生命周期、公告管理/回执、推流密钥/状态/测试。主进程还连接设备元数据与 GitHub/自建更新源。Rust 活动代理单独负责注册后的前台应用公开、应用规则、接收与快照。和服务端的联调权限均未提供。
- `POST /api/v2/status/report` 是表单。Authorization 使用 Bearer，`data` 是 JSON 字符串，包含 deviceKey、deviceFingerprint、clientVersion、appVersion、runtimeSessionId、appName、packageName、status、batteryLevel、isCharging、screenStatus，可选 music、另附 screenshot 与 file。CPU 与内存只在本地。成功也只有整次请求层面的证据，不能承诺对方已看过或服务器已清除。原版 HTTP 5xx 明确存在已送达的可能性。

## 基线工具链和观察

|范围|结果|
|---|---|
|GitHub push 工作流|CI 和 Release 成功。Sync Personal Repository 同 SHA 两次失败。build-check 是 PR 的 Windows 门禁，未触发。|
|Debian 13 x64，Node 24.22.3 / npm 11.19.1|首次 Electron 安装直连被拒，沿用环境代理 `ELECTRON_GET_USE_PROXY=1 npm ci` 安装 428 项。Windows 工作流使用 Node 22。|
|原始质量门禁|252 项静态检查，0 警告。诊断 schema v1 / 5 贡献 / 21 个源。单测 280/280，33 个测试文件。冒烟最初没有 DISPLAY，使用专属 Xvfb 2560×1600 96 DPI 后 preload 冒烟通过。|
|原版完整视觉套件|3,011 项断言，52 张图。52 项均为 `baselines/linux` 不存在，余下 2,959 项通过。只跟踪 win32 的 52 个原基准，未执行 update 或放宽阈值。图中数据来自测试 preload。|
|原版 ZIP|未经修改的 `npm run build:zip` 在 Linux 以宿主目标编译失败。代理的 `+crt-static` 与宿主 proc-macro 不兼容，脚本还固定要求 Windows .exe。使用下面的交叉路径得到仅供对照的 ZIP。|
|Rust stable 1.101.0|原代理 fmt、MSVC 目标 check、GNU 目标 release 成功。Clippy 严格模式在 `snapshot.rs:221` 报 `chunks_exact_to_as_chunks`。winrt-notification 0.5.1 有未来兼容警告。代理验证脚本明确要求 Windows。|

无已授权的部署端，本机无 Windows 交互桌面。未启用真实通知、系统启动、生产账号、发布、直播或截图上传。专用托盘、睡眠唤醒、多屏选择器与 Windows 缩放、性能和安装路径需在隔离 Windows 测试机上复测。

### 原版交叉复现

使用带 Windows GNU 目标和 MinGW-w64 的 Linux，在干净基线执行。后两条命令跳过的是 Windows 资源编辑与签名，生成的 ZIP 仅供结构核验。不作为正式构建。

```sh
cargo check --locked --all-targets --manifest-path native/presence-agent/Cargo.toml --target x86_64-pc-windows-msvc
cargo build --release --locked --manifest-path native/presence-agent/Cargo.toml --target x86_64-pc-windows-gnu
mkdir -p build/native
cp native/presence-agent/target/x86_64-pc-windows-gnu/release/NekoPresenceAgent.exe build/native/
node_modules/.bin/electron-builder --win zip --x64 --config.win.signAndEditExecutable=false --config.directories.output=dist/baseline --publish never
```

## 基线清单

下列名称直接取自基线源码。只记录键与入口，不含配置值。

### 一级配置键（95）

- `deviceKey`、`deviceId`、`reportInterval`、`serverMode`、`serverUrlProd`、`serverUrlLocal`、`enableScreenshot`、`screenshotInterval`
- `screenshotMode`、`syncScreenshotInterval`、`enableAutoStart`、`minimizeOnAutoStart`、`startupDelayMs`、`enableAutoServiceStart`、`closeAction`、`themeMode`
- `darkModeStart`、`darkModeEnd`、`seedColor`、`customSeedColor`、`enableExperimentalFeatures`、`enableExperimentalActivityEntry`、`enableExperimentalStreamEntry`、`enableExperimentalUiLabEntry`
- `enableExperimentalCurveLoaders`、`loadingCurveStyle`、`uiAppearanceProfile`、`enableActivityFeature`、`enableActivityPublishing`、`enableActivitySnapshots`、`enableActivityBackground`、`enableActivityAutoStart`
- `activityInstallationId`、`activityDeviceBindings`、`activityBoundUserId`、`activityDeviceId`、`activityDeviceName`、`activityOnboardingSeen`、`activitySnapshotPrivacyPending`、`glassEffect`
- `uiScale`、`uiFont`、`debugEnabled`、`developerUiInspectEnabled`、`developerUiInspectIncludeHidden`、`developerUiuxTuning`、`developerScreenshotTuning`、`enableNotification`
- `doNotDisturb`、`enableIncognito`、`incognitoScope`、`blurAllScreenshots`、`privacyRules`、`enable2FA`、`restoreLastState`、`authListCollapsed`
- `reportIntervalMode`、`dashboardLayout`、`enableAutoRestart`、`maxRestarts`、`restartIntervalSec`、`watchdogTimeoutSec`、`githubOwner`、`githubRepo`
- `githubToken`、`updateSourceType`、`updateSourceMode`、`activeUpdateSourceId`、`updateSources`、`personalUpdateBaseUrl`、`personalUpdateRepo`、`personalUpdateOwner`
- `personalUpdateRepoName`、`personalUpdateToken`、`autoCheckUpdate`、`updateChannel`、`autoDownload`、`skippedVersion`、`lastUpdateCheck`、`changelogCache`
- `pendingInstall`、`readAnnouncementIds`、`authToken`、`authRefreshToken`、`authAccessTokenExpiresAt`、`authRefreshTokenExpiresAt`、`authSessionState`、`authClientInstanceId`
- `authUser`、`authPromptDismissed`、`serverConfigured`、`localTestAccounts`、`diagnosticsImprovementEnabled`、`diagnosticsConsentPolicyVersion`、`streamConfig`

### IPC 请求（89）

- `config:get`、`config:set`、`config:setMany`、`config:getAll`、`service:start`、`service:stop`、`service:isRunning`、`service:restart`
- `service:lastResult`、`service:getProcessInfo`、`service:checkPermissions`、`service:healthCheck`、`autostart:enable`、`autostart:disable`、`autostart:isEnabled`、`screenshot:capture`
- `system:activeWindow`、`system:listWindows`、`system:info`、`system:battery`、`system:metrics`、`system:metricsHistory`、`system:fingerprint`、`system:getFocusAssist`
- `system:setFocusAssist`、`system:fonts`、`privacy:pickWindow`、`activity:pickAppWindow`、`pairing:handshake`、`api:testConnection`、`api:validateKey`、`api:preValidateKey`
- `stream:getConfig`、`stream:saveConfig`、`stream:getKey`、`stream:resetKey`、`stream:getLiveStatus`、`stream:testSrs`、`stream:testObsWs`、`stream:applyToObs`
- `stream:exportConfig`、`auth:login`、`auth:register`、`auth:me`、`auth:updateProfile`、`auth:logout`、`auth:generateDeviceKey`、`auth:getState`
- `auth:dismissPrompt`、`update:check`、`update:getChangelog`、`update:integrity`、`update:rollback`、`update:getChannel`、`update:setChannel`、`update:download`
- `update:install`、`update:getPendingInstall`、`update:installPending`、`device:syncMeta`、`app:getVersion`、`app:getDeviceName`、`app:quit`、`app:hide`
- `app:show`、`app:minimize`、`app:openExternal`、`app:setZoom`、`notification:show`、`dialog:selectFile`、`dialog:saveTextFile`、`cache:clear`
- `cache:getSize`、`announcement:fetch`、`announcement:create`、`announcement:update`、`announcement:delete`、`announcement:receipt`、`activity:getState`、`activity:updateSettings`
- `activity:provisionAgent`、`activity:pauseAgent`、`activity:resumeAgent`、`activity:manage`、`dev:rendererError`、`dev:modePanel:open`、`dev:modePanel:close`、`dev:modePanel:command`
- `dev:modePanel:state`

### IPC 事件（17）

- `app:init`、`log:entry`、`service:tick`、`service:statusChanged`、`service:keyStatus`、`update:progress`、`update:available`、`update:forceInstallStarted`
- `update:autoDownloaded`、`update:autoDownloadFailed`、`startup-update:status`、`system:metricsUpdate`、`announcement:received`、`activity:stateChanged`、`app:openPage`、`dev:modePanel:command`
- `dev:modePanel:state`

### 单测文件（33）

- `activity-auth-lifecycle`、`activity-ipc`、`activity-page`、`announcement-ipc`、`api-ipc`、`appearance-profile`、`auth-ipc`、`config-ipc`
- `config-store.helpers`、`developer-mode-ipc`、`diagnostics-contract`、`ipc-contracts`、`ipc-index`、`lifecycle-diagnostics-behavior`、`loading-system`、`renderer-services`
- `report-recovery-policy`、`resilient-json-store`、`schemas`、`screenshot-compression`、`secure-config`、`service-ipc`、`startup-update-gate`、`stream-ipc`
- `system-ipc`、`ui-lab`、`update-installer`、`update-ipc`、`update-launch-coordinator`、`update-source`、`update-speed`、`user-data-path`
- `windows-app-identity`
