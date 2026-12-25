# 测试规范

> 本页保留 v1 的工作流。Electron v2 的构建和验证入口见[分支说明](../README.md)。

本文说明 Neko Status Desktop 的测试层级、命令、覆盖范围和 PR 验收标准。

## 常用命令

```bash
npm run test:legacy
npm run test:watch
npm run test:coverage
npm run test:smoke:legacy
npm run test:visual:legacy
npm run test:visual:legacy:update
npm run test:agent
npm run verify:legacy
npm run build:legacy:zip
```

含义：

- `npm run test:legacy`：运行 Node 内置 test runner，覆盖 `tests/unit/*.test.js`。
- `npm run test:watch`：单元测试 watch 模式。
- `npm run test:coverage`：实验性覆盖率输出。
- `npm run test:smoke:legacy`：启动最小 Electron 隐藏窗口，验证 preload 与 IPC bridge。
- `npm run test:visual:legacy`：在离屏 Electron 窗口中加载真实 renderer，执行布局、交互和 PNG 像素回归。
- `npm run test:visual:legacy:update`：人工确认 UI 改动后更新 Windows 视觉基线。
- `npm run test:agent`：运行 Rust Presence Agent 单元测试。
- `npm run verify:legacy`：静态结构检查、语法检查、编码污染扫描，再运行单元测试。
- `npm run build:legacy:zip`：Windows ZIP 打包检查。

## 测试分层

```text
tests/
  unit/    纯 JS、主进程 helper、IPC 注册、renderer VM 测试
  smoke/   Electron 最小启动与 preload/IPC 验证
  visual/  真实 renderer、确定性 preload、PNG 基线与失败 diff
native/presence-agent/
  src/*    Rust Agent 状态机、WinHTTP、IPC 和平台能力测试
```

当前项目优先使用 Node 内置测试能力，避免为了少量测试引入大型框架。

## 当前覆盖范围

单元测试覆盖：

- IPC channel / event 唯一性。
- IPC 统一响应 helper。
- 主进程 IPC 注册与 handler 行为。
- payload schema。
- 配置默认值、合并和旧配置修复。
- 外观 profile 默认值、非法值修复、实验门禁、持久化和关闭实验后的原子回退。
- 启动更新 gate。
- 后台更新检查。
- renderer services 方法委托。
- renderer 页面 VM 测试：配置页、更新页、截图页、设备状态页、认证页、主题模块、开发者控制台。
- 用户关注活动 IPC schema、renderer service、页面入口和 Agent 生命周期相关 helper。
- 数学曲线注册表、共享调度器、按钮 busy、UI 实验室与实验配置门禁。

Rust Agent 测试覆盖：

- 交互快路径、主导路径、被动路径。
- 频繁切换防误报。
- 窗口标题变化不算切换。
- 未稳定新候选不覆盖旧状态。
- 无候选进入 idle。
- 锁屏或恢复异常采样间隔立即 idle。
- WinHTTP URL、HTTP/MIME 分类、SSE 心跳/id/多行 data、退避与轮询恢复；DPAPI 损坏恢复继续补充。

Smoke 覆盖：

- Electron 能启动隐藏窗口。
- `src/preload/index.js` 能加载。
- `window.nekoIPC` 存在。
- IPC 常量能暴露到 renderer。
- 基础 invoke round-trip 正常。

Visual 覆盖：

- 1180x700、1280x840、1600x900 的明暗主题页面矩阵。
- 80%、125%、150%、200% 缩放与 normal/reduced-motion。
- quiet 仪表盘、活动分享、设置和 UI 实验室的深浅主题基线，以及趋势图无网格断言。
- 长应用、长关注规则、长关注者和长黑名单场景的内部滚动、计数、顶部对齐和无横向溢出断言。
- 横向溢出、顶栏遮挡、活动卡片对齐、纯图标按钮名称和触达尺寸。
- 公告刷新 CLS、按钮几何、选中项、焦点和滚动位置保持。
- 路由独立滚动位置、展开折叠中间帧、240ms 动效和 100ms 内快速反转。
- 关注页健康/错误/长列表及公告冷加载/空态/错误/长内容/删除确认基线。

## Verify 检查内容

`scripts/verify.js` 当前检查：

- 必要文件结构。
- renderer split module 语法。
- HTML 关键 ID。
- CSS 关键类名。
- PowerShell 编码处理。
- 文本文件编码污染。
- 配置默认值。
- 更新系统完整性。
- 活动流结构。
- IPC 通道一致性。
- 数学曲线加载系统的注册表、调度器、配置、启动更新和 UI 实验室结构。
- Phosphor/Tabler 图标有效性、未定义动画、`transition: all`、关键重复选择器与纯图标按钮可访问性。

新增 renderer service / page / component 后，必须同步 `scripts/verify.js` 的文件结构和语法检查列表。

## Electron smoke test

运行：

```bash
npm run test:smoke:legacy
```

该测试需要真实桌面权限。受限 shell 中如果出现 Chromium/GPU 启动错误，不能直接判定业务失败，应在真实 GUI 环境重跑。

测试失败时优先排查：

- `src/preload/index.js` 是否语法错误。
- `BrowserWindow.webPreferences.preload` 是否正确。
- `contextIsolation` / `sandbox` 是否影响 preload。
- `src/shared/ipc-contracts.js` channel 是否与测试桩一致。
- 是否出现 `No handler registered`。

## Dev 版启动验收

涉及 preload、IPC、主窗口、renderer 初始化时，PR 级验收建议执行：

```bash
npm run verify:legacy
npm run test:smoke:legacy
npm run dev:legacy
```

`npm run dev:legacy` 必须启用源码监听：`scripts/start-electron.js` 负责 watch `src/`，当 main、preload、renderer、CSS 或 HTML 等源码文件的修改时间真实变化时，应自动重启 Electron 子进程。开发者验证 UI 修改时，不应依赖旧窗口手动刷新；如果窗口没有跟随源码变化，优先检查 dev 父进程日志中是否出现 `[start-electron] watching ...` 与 `source changed ... restarting Electron...`。监听器必须过滤目录噪声、临时文件和无 mtime 变化事件，避免开发版无源码保存时自我重启。只有在临时排查时才允许设置 `NEKO_DISABLE_DEV_WATCH=1` 关闭该行为。

dev 日志必须确认：

- 没有 `preload bridge missing`。
- 没有 `process is not defined`。
- 没有 `No handler registered`。
- 没有 `IPC method missing`。
- 没有 renderer `Uncaught ReferenceError`。
- 主进程初始元数据同步成功。

Electron 开发态 CSP warning 可以接受，但不应扩大到生产构建配置。

## 条件 UI 测试

只在特定状态出现的 UI 必须提供可复现入口，例如：

```bash
npm run dev:startup-update:checking
npm run dev:startup-update:available
npm run dev:startup-update:download
npm run dev:startup-update:installing
npm run dev:startup-update:failed
npm run dev:startup-update:offline
npm run dev:startup-update:up-to-date
```

条件 UI 包括：

- 启动前更新窗口。
- 更新下载进度。
- 更新失败放行。
- 截图权限失败。
- 推流连接失败。
- 后台服务不可用。
- 登录或服务器配置缺失状态。

新增条件 UI 时，至少补一个单测、dev scenario 或清晰手工验收步骤。

## 新增测试原则

优先顺序：

1. `shared` 纯函数和 schema。
2. `main` 中可脱离 Electron 的 helper。
3. IPC handler 注册和返回结构。
4. renderer service VM 测试。
5. renderer page DOM mock 测试。
6. Electron smoke 或 dev scenario。

不要为了测试强行改业务逻辑。如果 Electron API 难以直接测试，使用 mock 或拆出纯 helper。

也不允许为了让当前改动通过而擅自放宽测试约束。以下行为默认禁止：

- 删除或弱化能捕获真实回归的断言。
- 跳过失败用例或缩小测试文件匹配范围。
- 扩大 mock 返回值，让不完整实现看起来通过。
- 降低 schema、IPC payload、配置项或安全边界校验。
- 把失败路径改成成功路径而没有产品契约依据。

确需修改测试时，必须先确认产品行为或接口契约已经改变，并同步更新实现、文档和更贴近新契约的测试。

## PR 验收清单

普通 PR：

- `npm run verify:legacy`
- 与改动相关的单元测试

涉及 preload / IPC / renderer 初始化：

- `npm run test:smoke:legacy`
- dev 日志检查

涉及打包、更新、发布：

- `npm run build:legacy:zip`

涉及用户关注活动 Agent：

- `npm run test:agent`
- `cargo fmt --manifest-path native/presence-agent/Cargo.toml -- --check`
- `cargo clippy --manifest-path native/presence-agent/Cargo.toml --all-targets --locked -- -D warnings`
- `npm run build:agent`
- release workflow 相关检查
- 验证关注动态不依赖截图/完整状态上报设备密钥；关闭或重置截图链路不应撤销 Activity Agent Token。
- 验证新检测应用默认不公开；发布方主动公开后，关注方才能从目录选择或手填同一 `.exe` 创建提醒规则。
- 验证弱网下开关显示处理中，失败后恢复旧状态且不显示假成功。
- 验证 Presence 与事件接收状态互不覆盖；HTML、登录跳转、错误 MIME、401/403、429、5xx、SSE EOF 和轮询恢复都有独立断言。
- 验证 Renderer 只接受更新 revision，健康轮询不触发五个管理接口全量刷新，局部加载失败保留旧数据并提供重试。

涉及 UI：

- `npm run test:visual:legacy`
- 至少一条手工验收说明或截图记录
- 移动/缩放/主题切换不破坏布局
- 趋势图 theme/profile 切换保持同一 Chart 实例；桶内更新不移动标签，跨桶只滚动一个固定桶。
- 长列表更新保留滚动位置和键盘焦点，相邻独立卡片不被拉伸。

涉及数学曲线加载系统：

- `node --test tests/unit/loading-system.test.js tests/unit/ui-lab.test.js`
- 验证 12 个稳定 ID、有限采样、归一化、闭合误差、开放曲线淡出、用户可读用途、非线性速度元数据、非统一旋转策略和未知风格回退。
- 验证单一 RAF、4 个活动实例上限、离屏/隐藏/reduce-motion 暂停及幂等销毁。
- 验证 UI 实验室 12 个缩略图均为静态 SVG，只有主预览活动；场景切换、使用位置说明和点击反馈必须可见。
- 手工覆盖深浅主题、全部强调色、80%–200% 缩放、窄窗口、键盘、高对比、窗口最小化和快速切页。
- 启动更新的 checking、available、download、installing、failed、offline、up-to-date 场景必须保留确定进度优先级。

## 常见问题判断

- Windows 终端显示乱码，但 `npm run verify:legacy` 编码扫描通过：优先判断为终端编码显示问题。
- `GPU process isn't usable`：优先判断 Electron/Chromium GPU 环境问题，使用真实 GUI 权限重跑。
- `preload bridge missing`：优先检查 preload 路径和 `webPreferences`。
- `No handler registered`：优先检查 `IPC_CHANNELS`、preload 暴露和 `src/main/ipc/*.ipc.js` 是否同步。
- renderer `ReferenceError`：优先跑 dev 版查看真实加载顺序和全局依赖。
