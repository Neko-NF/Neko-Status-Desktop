# Neko 下一代桌面端 · 工作记录

唯一进度入口。开发分支 [rewrite-v2](https://github.com/Neko-NF/Neko-Status-Desktop/tree/rewrite-v2) 从当时最新稳定版 `v1.4.1` / `588560c` 创建，首个远端提交 `7a063f6`。整合点 `5efbeca` 沿用初始调查的 `v1.5.0-beta.3` / `83349259253ccdaaab290e7cbca887b918c30f71` 协议与校验基础。仅提交推送开发分支，无主线写入、发版或部署。回退可在独立目录执行 `git worktree add --detach ../neko-baseline 8334925`，避免覆盖本地改动。旧版仅供对照，历史目录 `_archive_electron_v1` 不参与运行。

## 2026-12-24 UTC · 入口核查

- 部署端未结问题检查未完成。此工作区没有已授权的部署服务器本机访问，未执行 `npm run diagnostics:issues -- list`。纳入、延期、无关的 ID 均未知，未标记解决。取得部署端本机访问后先执行该只读命令，分类补充回归，实际部署及回归前保持开放。
- 仅见远端 main。GitHub Actions 该 SHA 的 push 记录中 CI、Release 成功，Sync Personal Repository 两次失败。未触发同步。
- Debian 13 x64，Node 24.22.3、npm 11.19.1。CI 指定 Node 22。当前无 Windows 交互桌面、Rust stable MSVC 或生产凭据。Git HTTPS 可读。仅使用隔离配置、本地服务与合成内容。
- 根规则要求诊断贡献门禁。schema 和同意策略均为 v1。保持默认关闭，无新增采集类别。开始基线检查及相互独立的设计探索。

下一步在同一 SHA 核验 `npm ci`、`npm run verify`、`npm run test:smoke`、`npm run test:visual`、`npm run build:zip`，区分平台差异。恢复工作先核对 `git status -sb`、`git log -5 --oneline` 和实际文件。

## 基线实测与探索

[基线、清单与复现](rewrite/baseline.md) · [官方参考与取舍](rewrite/research.md) · [方向 C](explorations/lease/concept.md)

- 代理 npm 安装与原版 npm verify、Xvfb 冒烟通过。3,011 条视觉断言含 52 个仅缺 Linux 基准的失败。未修改 Windows 金图。原生 ZIP 命令不支持本机组合，MinGW 代理加 electron-builder 的对照 ZIP 通过压缩完整性检查。
- 原代理在 Windows 目标通过编译，隔离 Wine 10 执行测试为 54 通过、SSE 取消失败 1 项、已有真实通知手工项 1 项。严格 Clippy 有 1 个过时切片写法。Wine 不能替代 Windows。验证手段限于合成材料与环回地址。
- 独立 A 与 B 已先写概念再调研，C 的定时分享草图实测日常、离线、到期、重新授权与暂停。下一步对照两条完整路径，先写隐私与取消的失败断言。切换前维持原始默认构建。

## 产品选择与第一批安全修复

- [产品决定](rewrite/product.md) · [能力与实验排查](rewrite/capability-audit.md) · [独立评审](rewrite/independent-review.md)。A、B 两套可操作原型在 `a985f05`，C 为 `3adb13e`。两套 verify.py 在独立目录复跑均通过，评审另找出竞态、授权与焦点反例，正式链路增加回归。
- 原版先以 `e64d31f` 复现 13 项失败，`5fc75cd` 修复过滤失败、暂停后重启、旧采集和响应。13 项与新增 3 项真实环回 HTTP 回归均通过。旧隐身设置改为保留保护，非法偏好停止截图。原来「启动一律关闭保护」的断言改为防止重启扩大分享。依赖旧 UI 的更新、诊断与代理仍只用于回退。
- 下一步先锁定类型、运输字段与脱敏夹具，在独立新入口完成全链路，跑 `npm run test:next`。在新前端通过检查后再推进 Windows Rust 候选，默认构建不切换。

## 服务器边界、旧版回退和候选引擎

- 用户补充的 [服务端 server-import](https://git.koirin.com:39520/NF/nekostatus/src/branch/server-import/) 浅克隆 `1d1303e3d6e12f9e059f58ad296c8f060de29916`，未改动。部署端未结问题检查未完成，源码副本和临时库都不能代表生产。开发服务的签入、换钥、注销、预检、报告与退出均有真实路由，未调用直播、关注或诊断。
- `0f7544a` 改正模拟服务未覆盖的兼容性误判。实现在每次上报前用指定服务的验证路由核对设备指纹，POST 保留可选字段为空，因为服务端会把冲突指纹视为接管并清理历史。未绑定密钥保持未绑定，使用登录获取设备时按旧版绑定。手工密钥校验会把指纹放在 HTTPS 请求的查询参数中，服务运营方可能留有访问记录。报告成功和图片保存分开，只有 uploaded 为 true 且没有 error 才能判为保存。撤回不删除旧图。服务端可能写入应用时段，确认页需说明。
- 真实联调使用实际 Next.js 16.1.1、Prisma 5.22、MariaDB 11.8.9，独立本机路由和合成资料。桌面 TypeScript 协议一次登录/换钥/注销，冲突预检一次、未绑定一次，报告两次、保护图一次、退出一次、接管零次。8 项入库断言均通过，包括旧图保留与密钥不入状态。测试完成清理临时服务和数据库。非生产联调。
- `d2fdbaf`、`3da5b8f` 回退版会话、撤回、凭据和采样。`b0ff799` 与 `668b26e` 避免 WinHTTP 同步关闭冲突、切号后采样、无限等待与不完整像素。独立复现 10 项上报问题，`cfb6c00` 后首批回退回归 11 项通过。更严格的并发刷新、只读凭据库、代理隐私更新验证已提交，在修复期间不将默认构建标为可发版。Windows-GNU 代理在隔离 Wine 10 下为 66 通过、原有真实通知 1 项未运行，MSVC 目标 Clippy 通过。
- `a47d3b2` 和 `bd3cf3c` 仅显式导入显示、周期和排除应用，不迁移地址、凭据、诊断和开关。主机单次在途请求、限时授权、验证后才采集、非重放式恢复、短历史、加密凭据、同签名更新。`npm run check:next` 与 `npm run test:next` 83 项通过。`623e847` 的 [Windows 复测脚本](rewrite/performance-windows.md) 已复跑 31 项 PowerShell 和 12 项 Node 合成测试。
- 下一步打通平台适配器、窗口、托盘与新前端，`npm run verify:next` 验证，再迁移 Rust。代码回退可用 `git worktree add --detach ../neko-contract c44c081` 对照早期契约，另保留 `8334925`。

## 开发主线交接

- 早期探索在本地隔离分支进行。获准推送后从稳定版创建开发分支，首个提交仅将本分支排除在个人镜像的 push 触发器外。保留 PR 的 Linux 与 Windows 检查。前期 24 个步骤按原始工作树逐个保留，更正为中文提交说明。
- 回退版连接验证采用已证实的健康接口。仅在旧 ping 返回 404 时回退，HTML、空响应、网关错误均不当作成功。真实联调入口见[服务端复现](rewrite/server.md)，部署端未结问题检查未完成。
- 每次提交前核对 `git status -sb` 和暂存差异。推送后比对 `git rev-parse HEAD` 与 `git ls-remote --heads origin refs/heads/rewrite-v2`，并观察 PR 的 CI 和 Build Check。

## 窗口尺寸与 Windows 绑定

- [草稿 PR #5](https://github.com/Neko-NF/Neko-Status-Desktop/pull/5) 首批远端核验 `375a6aa`。并发刷新、受锁凭据、旧代理隐私同步和停机补测后 `6b7bc7f` 的原版检查为 252 项静态、363 项单元，冒烟已通过。见[独立反例](rewrite/rollback-review.md)。
- 首轮 PR Linux 检查通过。Windows 运行器把 52 张视觉测试图全部限制为 1008×681，已下载逐项核实，原参考均为 1280×840。修正 `ecd4215` 在显示前后重新设置并断言内容区，不做图像缩放或阈值调整。小桌面 1024×768 Xvfb 复核三组目标分辨率通过。
- Electron 对照宿主引入 MIT 的 Koffi 3.5.1 直接调用受限 Win32 函数，避免定期启动 PowerShell。仅打包 x64 二进制约 1.5 MB、薄加载器和许可，npm 锁固定完整性；新 Rust 包不引入它。Wine 10 + Windows Node 22 已验证进程枚举、电源与互斥。其 User32 调用无法正常返回，已停止该测试，另在 Windows 运行器做只读入口检查，绝不采集真实桌面。

## 桌面宿主

- `0d8cf61` 的 Linux 检查通过，Windows 测试包含真实只读系统绑定，原视觉矩阵还有差异。原版长测在隔离 Linux + Xvfb 内进行。
- 候选主进程只有一个到期计时器。托盘控制开启、暂停和退出。锁屏、休眠打断在途采样，恢复后只取当前状态。20 秒收窗宽限后销毁界面，保留页面枚举与滚动位置。未在系统中注册开机启动。只在显式 Linux 对照构建允许向父进程传递五种计数标记。
- `npm run check:next` 与 `npm run test:next` 通过 88 项。临时 Xvfb Electron 窗口验证首次本机状态、真实样本、隔离、拒绝多余参数、过滤恢复草稿与收起唤回。诊断门禁扩展至 client 下所有实现，保持 schema v1 和原有同意边界。下一步用全界面重复冒烟并验证图像与键盘路径。

## 独立对照

- `d81087f` 已在远端核对。`405036a` 新增活动场景的选项、状态、行数断言，修复夹具的版本回退，加入 Windows 控件实际字体与高度探针。追踪到场景转换后短暂共存的旧行，等待正常退场再计数。
- [Linux 性能复测](rewrite/performance-linux.md)仪器 8 项测试通过。原版隔离发行目录三轮短测共 9/9 个确认。空闲组 300 秒的 61 个样本，私有驻留中位 259.90 MiB，P95 271.56 MiB。这是 Linux 进程树的结果，不外推到 Windows。长测与本地开发并行，单独记录系统负载。

## 锁屏、交接和服务器隔离

- [独立宿主复核](rewrite/host-review.md)先复现 10 项问题。授权请求完成和取图失败后重查旧进程，识别两个旧自启项和调试主机。最后一次读取标题后再次检查锁屏，避免携出旧桌面内容。进程枚举异常按未知处理。
- 无需解析响应正文就能识别 HTTP 401 和 403。限流截止只对同一服务有效，最多保留 16 项，重新配对不带入故障计数。主动退出期间不再重复调度到期的定时器。`npm run check:next` 与 `npm run test:next` 99 项通过。
- 原版视觉断言从 3,024 增至 3,060 项。`47ad640` 让旧活动行自然退场后计数。运行器的中文组件实测为 Microsoft YaHei，默认行高影响布局。`d8a9a86` 明确字号比例，`05db1bb` 排除含两种字号的快捷行。两种语言各 13 项控件检查通过，Windows 原图和阈值未改。

## 回退界面全量复核

- `627832a` 加入停发时单独保存排除名单和重查旧进程的窄命令，101 项引擎、适配器与契约测试通过。`2b79b61` 的 [Windows Build Check](https://github.com/Neko-NF/Neko-Status-Desktop/actions/runs/51633169817) 和 Linux CI 均成功，原版 NSIS 与 ZIP 已构建。动作归档不是正式发布。
- [Linux 逐项原图核验](rewrite/visual-linux.md)保留了先前两次活动长列表失败。固定测试场景后，独立从 `8334925` 运行的 52 张图和当前截图在原阈值下全部通过，最大差异 0.0928%。Windows 原参考 Git 树仍为 `4418e42f`。公告加载分别断言骨架、无障碍状态和列表完全呈现。两端 3,066 项均已通过。
- [Windows 控件和转场诊断](../scripts/visual-win/README.md)补测刷新出错时的删除弹窗。两端都检查出错前和出错后，按原参考的不同拍摄时点固定一次截图；取消后逐项核对没有误删。Linux 终验 3,072 项、52 张，入口和 183 项资产散列一致。
- 性能脚本交接时，一次实时组测量中断，30 秒的残样已排除；从实时组开始完整复测。应用配色按用户新要求取消原型绿色，另做对比与独立审查。

## 窗台前端和交互基线

- 回退版 `d02ab62` 的 [Windows 构建](https://github.com/Neko-NF/Neko-Status-Desktop/actions/runs/51634311038)通过 3,072 个断言、52 张原图和双语言控件检查，已构建 NSIS 与 ZIP。`b1041ac` 修复旧版启动 1.8 秒兜底把刚收起的窗口弹回。独立实测原版关闭后 1,840 ms 又显示，修正后 3,145 ms 仍隐藏，主动唤回正常。新增 10 项，373 个原版单元与冒烟已通过。
- [三套实际配色的取舍](rewrite/color.md)及[独立研究](rewrite/palette-review.md)。采用雾蓝、暖杏和墨蓝，去掉绿色主调。新包没有回退页。界面已接入真正的设备读数、连接和限时分享策略。无论启动时有无本机密钥，必须主动勾选。隐私试算独立于实际授权。
- `npm run build:next`、`npm run test:next` 104 项、`npm run test:smoke:next` 真实 Electron 40.8.0 + Xvfb 通过。窗口隐藏后网页可见性仍为真，修正为收取原生窗口通知，隐藏时移除输入框。隔离回环验证配对、登录、停发、断开后不重复重放、释放窗口后仍采样上报、唤回原页、彻底退出与后台重启。模拟密钥未保存，旧配置逐字节不变。部署端未结问题检查未完成。
- `npm run test:visual:next` 以 Chromium 合成状态记录 104 张实际帧、60 次 axe 扫描与键盘回归。修正长名称挤走暂停按钮、提示遮挡截图范围、到期后误报重试、试算失败残图、控件名称、键盘阅读和回执列表滚动。设备缩放 100/125/150/200% 是浏览器模拟。正式入口仍用上一版。开发体验 `npm run start:next`，受控本机协议替身 `node tests/next/server.mjs`。
- 下一步在相同命令和夹具上实际迁移 Rust，独立验证 Windows 打包、全进程开销、可用性与更新边界。
- [独立体验复核](rewrite/experience-review.md)后修正跨日双行回执遮挡截图说明。新增五个断点用例。类型检查、109 张界面截图和 60 次无障碍扫描通过。

## 安装包边界与真实窗口

- `2bfe589` 前后在 Linux 做了两种测量构建的 [X11 实际操作预检](rewrite/performance-linux.md)。原版同机正式组已完成 15 分钟托盘和三轮短测，剩余项目仍在采集。
- 在专用测试目录下使用合成名称与指纹，阻断桌面捕获。`npm run build:next:linux && node tests/next/smoke.mjs --packaged` 实际打开并关闭发行目录程序，验证从旧版副本迁移、配对及全部收窗步骤。104 项单测通过。`npm run build:next:zip` 已生成 Windows 比较包并通过 ZIP 完整性检查，交叉生成未测试桌面操作。新增 [独立界面 CI](../.github/workflows/window.yml) 直接测试 Windows 便携包和中文浏览器场景，留作 PR 附件，禁止发布。

## Rust 第一批 · 视图契约和隐私边界

- 新 [Rust 工作区](../native/desktop/Cargo.toml) 只承载候选，原代理和旧包仍可单独构建。使用 `cargo test --locked --manifest-path native/desktop/Cargo.toml -p neko-core`。首批在独立副本验证命令、URL、版本、试算、前台切换、锁屏与保护图，Linux 和隔离 Wine 上的 GNU Windows 测试各 10 项，格式及 Linux Clippy 通过。诊断检查已覆盖 Rust 源，首批完整索引 47 项，schema 和贡献项不变。部署端未结问题检查未完成。
- 提交前的真实服务实验已跑通另一组正在迁移的 Rust 网络代码。后续对存储和传输分开验收。一次隔离 Wine 文件占用复测出现 61 通过、1 失败，写主文件失败时备份不应减少限制。保留该断言，修复后复测。

## Rust 第二批 · 本机状态、配置与连接

- [凭据和旧配置](rewrite/rust-store.md)、[协议](rewrite/rust-protocol.md)、Windows 系统读数、应用互斥、自启及受限 GDI 已接入同一内核。开机、配对和恢复旧偏好都不自动开始分享。上一批出现的占用失败已修复，在有效主文件、损坏主文件两条路径核对备份。`cargo test --locked -p neko-core --all-targets` 在 Linux 58 项，通过隔离 Wine 的 Windows GNU 64 项。两端 clippy（Windows 目标为 MSVC）均以 `-D warnings` 通过。新增[双平台检查](../.github/workflows/desktop-rust.yml)。
- [本地真实服务](rewrite/server.md)上 Rust 与比较版分别走过两次报告、一次截图和撤回后的无图报告。Rust 网络模块拆分前后均通过八项持久化断言。用户提供的服务端代码未改动。
- `8b469db` 的[便携包进程测试](https://github.com/Neko-NF/Neko-Status-Desktop/actions/runs/51638670745/job/159615658919)已在 Windows 托管机上成功。此项直接运行打包的 Electron 对照版，不能替代用户 Windows 会话的托盘、系统缩放和长期资源验收。下一步把 Rust 事件循环、定时分享与两个宿主联合验证。
- 在 Electron 比较版复现相同的备份回退问题。Linux 注入重命名失败，Windows Node 22 + Wine 中用 `CreateFileW` 占用测试文件。两个场景修复前各 35 通过、2 失败，修正后分别 37 通过。独立复跑 106 项、类型检查和整个窗口冒烟流程成功。Rust release 内核构建已通过。
- [远端 Rust](https://github.com/Neko-NF/Neko-Status-Desktop/actions/runs/51639245384) Linux 和 Windows 原生 MSVC 的全套内核检查、release 编译成功。[窗口测试](https://github.com/Neko-NF/Neko-Status-Desktop/actions/runs/51639245625) 在 Windows 便携包通过，Linux Chrome 发现过快按 Tab 会跳过分享记录。禁用布局观察复现，滚动区存在但焦点跳到返回。改在装入时同步设置滚动区语义，并添加同一点击事件内的检查。已复跑 109 个场景、60 次 axe、立即取值与真实点击、Page Down。
- [平台边界](rewrite/rust-platform.md)修复 Windows 约 25 天无人输入后又显示在线的判断。增加一个月无人输入与计数器跨零时的 299999/300000 毫秒回归，隔离 Wine 15 项平台测试通过。另有[五项隔离交接](rewrite/evidence/platform/wine.json)实测，不触及用户自启项。修正后的 [Linux 交互与 Windows 便携包](https://github.com/Neko-NF/Neko-Status-Desktop/actions/runs/51640027582)和[双平台 Rust](https://github.com/Neko-NF/Neko-Status-Desktop/actions/runs/51640027546)均成功。

## Rust 第三批 · 生命周期与更新

- [服务和时钟](rewrite/rust-service.md)现在从首次采样到显式退出都由单个后台线程协调。九个可控时钟场景覆盖休眠与时钟跳变、跨账号限流和过期。独立套接字测试先后拦住配对、预检、上报，验证用户暂停或锁屏后旧响应不会成为新回执。队列打满时保留停发容量，按下按钮的顺序不被重排。
- [更新和回退](rewrite/rust-update.md)已迁到 Rust，包括固定产品与仓库来源、通道、摘要、WinVerifyTrust、文件写删锁、安装与历史凭证。隔离测试发现只用目录属性权限无法阻止目录改名，修正后再次验证。读取无入口点合成文件的版本信息通过。未签名试验包不能安装未验证更新，尚未用正式证书实测升级。
- `cargo fmt --all -- --check`、Linux 与 MSVC 的严格 Clippy、Linux 含实验标记的 Clippy、Linux release 内核构建通过。Linux 88 项和隔离 Wine 96 项均通过。当前诊断登记 74 项，未变更数据类别和同意版本。Windows CI 及宿主联调继续进行。

## 五组离线操作演示

- [试用窗台与录制说明](rewrite/walkthrough.md)复用实际编译的界面，外层支持键盘换场与模拟托盘。用合成数据重现首次连接、日常分享、试算撤回、断线重连及托盘暂停。地址与凭据不可提交真实输入。
- 断网 Chromium 七个尺寸与 16 次 axe 通过。受本机文件策略限制，另用隔离 Electron 打开磁盘文件验证重连且没有外部请求。短片复核排序后 1297 帧共 43.23 秒，单路 H.264、无声。演示不能代替实际托盘、服务端与能耗验证。
- [Rust 服务与更新](https://github.com/Neko-NF/Neko-Status-Desktop/actions/runs/51641901909)及[原生 Windows 便携包和 Linux 界面检查](https://github.com/Neko-NF/Neko-Status-Desktop/actions/runs/51641901978)已通过。部署端未结问题检查仍未完成。

## 旧版交接与窄窗复核

- 独立评审指出旧代理仍可能发送时，旧提示会把本版本的本机权限说成整台机器的状态。现区分旧代理运行、旧版自启和检查未知，直接提供「检查旧版」。保留暂停、到时停止及凭据异常的含义。设置页也改为标明 Tauri，避免在 Linux 误标 Windows 的 WebView2。
- 展开长地址后键盘焦点曾超出 344 × 401 可视区 13 像素。调整滚动顺序，复测焦点下沿 313、内容下沿 316，收起后仍可见。新增 360 × 440 和 344 × 401 回归。`npm run verify:next` 通过 107 单测、真实 Electron 窗口、109 个画面和 60 次 axe。

## 一套画稿与定时回归

- 将 35 个工具图标和整张窗景从内联模板移到 `client/assets`。独立 SVG 与 JSON 供原生端在 Rust 构建期处理。Web 再次打包并比对 109 个画面，108 个字节完全一致。唯一变化是 344 × 401 旧版冲突页。该页压缩窗景后不再截断标题行。暂停回执出现时短窗可下滚查看完整地址。后续会继续扫描相邻断点。
- 一次并发编译中 120 毫秒本机请求在抵达服务器之前已超时。保留真实超时，另在服务收完请求后触发第二次超时测试，断言无重复发送。未放宽原有门槛。协议组连续三轮 8/8，`npm run verify:next` 通过 108 项、多尺寸共 109 个画面、60 次 axe 及桌面冒烟。

## 暂停时保持窗口稳定

- 第二次窄窗评审发现，固定断点上下 1 像素仍可能切掉权限行，成功提示还会把按钮从指针下移开。现在首页暂停直接在状态行确认，仍向读屏播报，非首页和出错时保留提示。相邻尺寸优先露出全部权限。
- 独立复跑三种宽度下 401 到 700 的每个整数高度。1,800 组旧版冲突与移除配对结果都能完整显示，900 组合成桌面暂停前后的回执、按钮、图表没有移位。最小余量分别 2.86、4.72、9.19 个逻辑像素。另复测 108 个单测、桌面冒烟与 109 个意图画面。

- [视觉基准、9 组历史复拍与独立意见](rewrite/visual-review.md)已归档。26 张现行图逐张核对，旧版与本轮历史图标明采集条件。新图不覆盖原有参考和跨日回归。复验命令为 `node scripts/visual-review/check.mjs` 和 `node scripts/visual-review/check-permission-rows.mjs`。

## Tauri 2 窗口

- [Rust 宿主和验证方法](rewrite/tauri.md)共用 `neko-core` 和独立打包的 Web 视图。窗口隐藏后 20 秒释放渲染器，保留可恢复页面，不传递输入内容。异常退出时主动停发。解决 WebKit 临时上下文重建丢失协议处理器和过期计时器误关新窗口的问题。
- 独立重编 release 实验版，再次验证真实 WebKitGTK 与回环服务器，4 次可交互、2 次收窗、3/3 次确认、1 次会话退出、后台重启不分享。完整读数 8 次，两次新会话的首个读数尚缺 CPU。隔离 Xvfb 缺会话总线，不验证真实托盘外观。其余故障、Wine、Linux、MSVC 和桥接测试见宿主报告。诊断门禁扩展至 82 个源，部署端未结问题检查未完成。
- 新增独立 [Windows 工作流](../.github/workflows/desktop-webview.yml)在临时目录检查实际 WebView2 构建、收起和二次唤回。窗口消息只发给本次进程的专用窗口。PowerShell 与 C# 本地解析通过，真实 Windows 结果待核。

- [第一次 Windows 实跑](https://github.com/Neko-NF/Neko-Status-Desktop/actions/runs/51645676686/job/159638916085)通过进程身份、窗口开合、22 秒后台、锁定和休眠消息、二次启动唤回与退出码检查。清理临时目录时 WebView2 仍在写入书签临时文件，Job 失败。改为仅对本次目录的文件占用限时重试，保留失败退出。本机 PowerShell 解析与临时目录删除通过。

## 暂时不可读时保护设置

- [存储规则](rewrite/rust-store.md)补充了启动读取失败后的写保护。Rust、Electron 同步修正，覆盖权限恢复后改主题和旧配置导入。Linux 与 Windows GNU（Wine）各 26 项存储测试、Electron 39 项及独立权限实测通过。部署端未结问题检查未完成。

## 配对、停发与安装的提交时机

- [交叉审核和实测](rewrite/review-integration.md)发现提交后取消失效、窗口收起后错误配对、临时读取失败发生覆盖、退出与忘记设备竞争、到期仍展示旧状态等问题。存储修正见上节。Electron、Tauri 和 Rust 服务使用同一份 [命令夹具](../tests/next/commands.json)验证两阶段配对，隐藏、锁屏、睡眠、超时均会使未确认凭据失效。只在验证与本机保存之间多一次内部确认，不增加用户操作。授权与保存分离，冷启动不分享。
- 确认安装或回退后，明确收到拒绝前禁用重复提交和取消。等待分享开启时允许立即停发，早到的停发也会使延迟提交失效。越过授权结束时间又没收到快照时，补读一次并提示尚待确认。使用[人为延迟的页面测试](../tests/next/latency.mjs)和独立审核脚本覆盖显隐、Esc、键盘暂停、延迟提交、正常失败和重试。
- `npm run verify:next` 在一台长时间运行的虚拟显示器上因屏保进入锁定状态而无法配对，另一个显示器主动激活屏保后复现。未移除锁定检查。改用独立新显示器 `xvfb-run -a -s '-screen 0 1280x900x24 -nolisten tcp -s 0' dbus-run-session -- npm run verify:next`，123 项单测、真实 Electron 端到端、109 张画面和 60 次无障碍扫描通过，含唤回后会话终止且无退出请求。Rust Linux 97 项、Windows GNU 在 Wine 下 105 项、Linux 与 MSVC 严格 Clippy 通过。[WebKit 窗口竞态复测](rewrite/tauri.md)通过。部署端未结问题检查未完成。

## 跨平台窗口测量

- [Windows 任务](https://github.com/Neko-NF/Neko-Status-Desktop/actions/runs/51647268651)已通过，覆盖 MSVC release、真实 WebView2 启动、收起、定向会话及电源消息、22 秒后唤回和清理，不等同于实际锁屏或睡眠。
- [WebKitGTK 实验适配器及预检](rewrite/performance-webkit.md)复用 Linux 驱动，在独立网络和文件环境运行。按进程身份加入网络、沙箱和会话支持进程，保留独立实验设施列。已有探测、短测、重连各一轮和 4 项自动检查。只用于检查数据完整性。正式对照另计。部署端未结问题检查未完成。

## 两个 Rust 窗口的共用入口

- 托盘用语、Windows 会话与电源观察、Linux 唤回移入[桌面策略](../native/desktop/core/src/desktop.rs)。托盘只读类别，不传递服务地址和私密内容。Windows 隐藏窗口按宿主分开，通知在界面释放后仍有效。Linux 唤醒只传一个字符，和跨候选上报互斥分开。
- 原 Tauri 的 3 项单测随策略移入内核，Linux 核心 100 项、Tauri 8 项，Windows GNU 在 Wine 下核心 108 项、Tauri 7 项。首次 Wine 直接测试找不到 WebView2 加载器，加入 Cargo 产出的同架构加载器目录后通过。Linux 与 MSVC 严格 Clippy、release、独立 Wine 虚拟注册表和 WebKit 竞态复测通过。挂起验证后撤回不发报告，正常重试后未重新打开分享。新增 3 个源登记为不采集诊断，部署端未结问题检查未完成。

## Windows 同机短测工具

- [独立工作流](../.github/workflows/desktop-comparison.yml)只在本开发分支的同机脚本或其工作流变化时触发。先在一次性机器上用相同版本测 Electron 与 WebView2，后续加入 Native。无凭据、未配对、新建配置目录。仅对自己的窗口发送关闭和退出消息。19:04 UTC [测量规则](rewrite/performance-hosted.md)的 PowerShell 合成检查 31 项、Node 测试 7 组通过，实测待核。专用工作集和 Private Bytes 单独统计。窗口可见耗时只能代表显示，输入就绪时间另测。部署端未结问题检查未完成。

## 保护两个 Rust 候选共用的配置

- 在[读取前取得目录互斥](rewrite/rust-store.md)，同时保留单实例唤回和同一会话的上报互斥。目录不同写法、文件被原子替换、另一进程异常退出、跨 Linux 网络命名空间、首次写入时发现其他进程已保存设置，均有回归。锁本身不创建持久文件。
- 独立复制已提交的工作区清单再加入本次改动，Linux 104 项、Windows GNU 在 Wine 下 110 项、Linux 和 MSVC 严格 Clippy 通过。86 个源完成诊断声明，无新增收集。尚未验证 Windows 跨登录会话，部署端未结问题检查未完成。

- [首轮 Windows 短测](https://github.com/Neko-NF/Neko-Status-Desktop/actions/runs/51649469851)通过两份二进制的身份门禁，PDH 首次读取失败，没有可用数据。增加构建前自测，连续检查当前 PowerShell 的三次快照，错误仅允许固定阶段编号和计数器状态码。两组 PowerShell 合成测试各 32 与 31 项通过。
- [第二轮预检](https://github.com/Neko-NF/Neko-Status-Desktop/actions/runs/51650886759)在首次读取时发现空名或重名。按[微软说明](https://learn.microsoft.com/windows/win32/perfctrs/handling-duplicate-instance-names)为支持的系统选用带 PID 的 Process V2，继续拒收重复或缺失行。老系统保留 Process，不更改系统计数器设置。新增外部浏览器、WebView2 和控制台带后缀回归。PowerShell 31 + 35、Node 7 项通过。部署端未结问题检查未完成。
- [Process V2 预检](https://github.com/Neko-NF/Neko-Status-Desktop/actions/runs/51651484258)在第 0 列注册被系统拒绝，错误码 0xC0000BB9。改为同一次 PerfProc 原始枚举读取所有进程行，保留启动计数、百分比的 100 ns 分子、时钟和进程树口径。已替换原互操作编译测试并加入同名、重复、空字段与大整数精度检查，32 + 39 + 7 项通过。额外的 CIM 读取和汇总用时仍须看实际采样覆盖。部署端未结问题检查未完成。

## 同时撤回与系统中断

- 独立复核发现快速撤回两项、改主题后立即撤回可能被旧快照挡住。两套后台均已按[本次授权](rewrite/rust-service.md)限定可接受的连续撤回。跨授权、移除配对和未来编号仍会拒绝。另修复 Rust 命令队列占满时系统锁屏和休眠可能漏清草稿。
- 106 项 Linux、112 项 Windows GNU 目标在 Wine 下、双目标严格 Clippy、124 项窗口及后台测试通过。新增锁屏隐藏事件后旧流程先失败，再补齐两次隐藏断言并保留退出验证。部署端未结问题检查未完成。

## 合成保护图的开销

- 用 110 个隔离进程测量[规则、合成读数与保护图](rewrite/performance-privacy.md)，逐像素验证两种实现的等效性。仅缩小并编码时 Rust 与 TypeScript 分别为 35.93 和 59.20 微秒。加入标题与合成图像取用、复查和清理后为 102.54 和 90.85 微秒，两者轮间范围重叠。该实验不含真实屏幕捕捉，不据此宣称整体速度优势。
- 一并归档合成批次、运行参数与 6 个校验测试。上一批独立窗口验证完成 109 张界面检查与 60 次自动无障碍扫描。部署端未结问题检查未完成。

## 拆开设备验证与送达结果

- [交叉检查服务端真实写入顺序](rewrite/receipt-contract.md)后，两套后台对接管声明均停发，不重试、覆盖可信确认或假定图片未存。核实设备创建的平台、退出事件编号和额外成功标志。托盘与窗口改为“设备验证异常”，可能已经送达的记录单独标明。暂停后，过期的移除配对确认不再允许提交。
- Linux 110 项、Windows GNU 目标 Wine 116 项、两平台 Clippy、TypeScript 129 项、隔离 Electron 冒烟、111 张画面与 62 次无障碍检查通过。部署端未结问题检查未完成。

- [Windows 计数器实测](https://github.com/Neko-NF/Neko-Status-Desktop/actions/runs/51651837131)新采样器通过，Tauri 首轮三个稳态均取得 14/14，转场存在归属空隙。Electron 无调试器启动超时，无法给出多轮比较。分开临时目录、应用目录与本地缓存，为相同打包文件加入原生无调试器启动及退出预检，只报告固定阶段。PowerShell 32 + 45、Node 7 项通过。部署端未结问题检查未完成。

## 纯 Rust 窗台与交互检查

- [运行、截图、第一轮对照与工程边界](rewrite/rust-window.md) · [独立审图](rewrite/native-review.md) · [Windows UI Automation](rewrite/native-windows.md)。原生视图共享现有后台。日间雾蓝与杏色、夜间墨蓝与月色，无持续动画。收起后释放视图，授权任务仍由后台维护。
- 四轮打磨。修正短窗隐藏接收方、敏感确认默认焦点、密钥的无障碍语义、跨日未知结果和新回执挤走正在阅读的行等问题。实际软件渲染 36 个场景，1,800 种高度、状态和宽度组合另作断言。Linux 与 Windows GNU 目标 Wine 各 14 项通过，Linux 和 MSVC 目标严格 Clippy 通过。Linux release 合成回环上报、收起与唤醒探针通过。尚待 Windows 桌面、长期资源与实机安装验证。部署端未结问题检查未完成。

- [第二轮托管 Windows 对照](https://github.com/Neko-NF/Neko-Status-Desktop/actions/runs/51653858990)发现 Electron 在创建临时运行目录前已有 Error 弹窗。预检只对本次进程的系统错误框提取固定类别，不输出异常、路径或标识。加入第三个纯 Rust 程序，构建与对照均为 release。PowerShell 32 + 45、Node 7 项、脱敏分类样例通过。独立复核正在收紧计数缺口规则，此阶段尚无足够的同机对照结果。部署端未结问题检查未完成。

## 独立安装与回退

- [Windows 评审包](rewrite/rust-package.md)支持 Rust 窗台和 WebView 两种宿主。安装到当前用户，保留旧版程序与配置。被占用、文件来源不明或凭据不完整时拒绝替换。修复升级及回滚中断后菜单、登记与程序版本不一致的问题。
- 构建单测 10 项、独立 Wine 环境 91 项、实际 GNU 版打包和完整性验证通过，Linux release 成功。托管的 Windows 构建新增同一二进制的安装、免安装、窗口生命周期、降级、卸载与配置保存检查，等待结果。未签名，未发布。部署端未结问题检查未完成。

## 配对边界与磁盘失败

- 独立复审后先用真正的 egui 粘贴和存储失败回调复现两个失败，再同步修复 Rust 与 Web 窗口。超长服务地址不会截成另一个可用地址。登录前显示要交给服务的字段，凭据移除失败明确提示磁盘记录的风险，提供安全重试入口。[画面与验证](rewrite/visual-review.md#配对之前与异常之后)。
- Linux 与 Windows GNU 目标 Wine 各 16 项，Linux、MSVC 严格 Clippy，TypeScript 130 项，真实 Electron 隔离回环冒烟，111 个画面和 62 次无障碍扫描通过。部署端未结问题检查未完成。

- [Windows 实测](https://github.com/Neko-NF/Neko-Status-Desktop/actions/runs/51655452624)中 Tauri 的 MSVC 评审包通过首次安装、占用回滚、升级降级、便携版和安装版收起与唤回、卸载及保留配置。另验证随包 SHA-256 和 ZIP 完整性。会话与电源事件为模拟，未签名。
- [Windows 对照脚本复审](rewrite/performance-hosted.md#第二版采样与启动复核)修复 1,512 毫秒空隙被误判成 511 毫秒、缺行后孤立进程丢失、WebView2 目录冲突与角色误判。保留旧数据解析。39 + 67 项 PowerShell 与 27 项 Node 合成检查通过。部署端未结问题检查未完成。

## Windows 无法确认锁屏时阻止分享

- [平台行为](rewrite/rust-platform.md)与[窗口恢复](rewrite/rust-window.md#锁屏保护不可用)联动。Rust 两宿主在监听注册失败时不允许静默自启、连接或分享。窗口清除草稿，保留退出、移除配对和收回授权。无需重装，先退出重开重试。Electron 不使用这条注册路径。
- 共享核心 Linux 115 项、Windows GNU 目标 Wine 121 项。新增五类故障用例另重复 16 次。原生窗台 Linux 和 Wine 各 17 项，Tauri Wine 7 项，严格 Clippy，TypeScript 130 项、Electron 隔离冒烟、115 个场景与 66 次自动无障碍检查通过。合成故障不能代表真实系统登录、睡眠或多桌面测试。为保证冷缓存的 MSVC 编译能进入真实交互阶段，原生工作流只合并排队任务，运行中的检查保留。部署端未结问题检查未完成。

- [辅助操作检查](rewrite/native-windows.md#辅助输入与收起)通过系统界面调整主题、返回、收起、唤回、退出。原生版新增辅助文本替换，限制在当前可见、可编辑的表单，不回传密钥、不自动提交。修复收窗后可能保留 Ctrl 状态的问题。Linux 和 Wine 各 19 项、两目标严格 Clippy 通过，39 张状态图与上一轮一致。部署端未结问题检查未完成。

## 还原 Windows 原版与可交互时间

- [原生版 MSVC](https://github.com/Neko-NF/Neko-Status-Desktop/actions/runs/51656414357)首次完成打包、安装和便携版窗口生命周期、升级回滚与卸载检查。下载后验证两个 SHA-256 和 ZIP 完整性。此时提交 `4488e0d`，安装包 4,515,485 字节，ZIP 4,046,357 字节。后续修复以最新可用产物为准。
- [原版受控构建](../scripts/performance/baseline/README.md)核验 `8334925` 来源，使用一次性 Chromium 目录、合成身份与回环，不触发旧版的登录项、快捷方式、外部更新、截图、活动代理或推流。保留原有检测与上报代码。[可操作时间探针](../scripts/performance/interaction/README.md)从本轮独有的进程与窗口查询按钮，要求两次满足状态，首显、按钮首次就绪分开。覆盖空闲和分享中的主操作。精确归档预检、原版合成 9 项与辅助操作合成 171 项通过。完整同机测量待运行。部署端未结问题检查未完成。

## 让试算准确解释保护效果

- [合成桌面与真实保护图](rewrite/privacy-trial.md)使用 42 个矩形生成一次确定的输入。在试算允许附图时，Rust 调用生产保护算法，Web 核对 480 个输出通道并展示对应色块。取消、排除、判定失效分别移除旧图。首行提示真实分享是否继续，试算不会改变授权。两端试算的视觉、颜色和辅助文本已检查。
- Electron 134 项、主流程冒烟、115 个渲染场景与 66 次无障碍检查通过。原生版通过 Linux 和 Wine 各 21 项、39 个栅格场景、Linux 与 MSVC 严格 Clippy、格式与诊断契约核验。部署端未结问题检查未完成。

## 从 Windows 可见性走到可操作性

- [三候选同机短测](rewrite/performance-hosted.md#三个候选的短测结果)取回 9 轮、27 个稳态窗口、每段 15 个有效点。三轮收起后的专用工作集中位数为原生 3.08 MiB、Tauri 3.53 MiB、优化后 Electron 44.56 MiB。已存原始点和不确定项。此处只计 7 秒空白配置，未对原版作推断。
- [五方案验收](../scripts/performance/series/README.md)先跑每段 6 秒的 Probe。继承精确进程归属，在独立 Windows runner 核实原版、保留窗口、释放窗口、Tauri 和 Native 的主控件、收起、二次启动及退出。真实点击前用辅助功能验证当前控件，窗口几何与回环服务均单独核实。合成检查通过 PowerShell 220 + 138 + 171 + 67 项与 Node 50 组。长测尚未完成。部署端未结问题检查未完成。

## 托盘显示真实授权上限

- 两套 Rust 窗口和 Electron 现在分辨仅设备状态、标题、保护图、标题与保护图。用授权范围说明可能外发的内容，实际结果仍以每条收据为准。旧客户端可能仍在运行时，哪怕本版已暂停、到期、验证异常或锁屏观察失效也提醒检查旧版。Windows 上 Tauri 更新提示失败时下次重新尝试。
- 本机对照 135 项、Linux 核心 116 项、Wine 核心 122 项、Tauri Linux 8 项与 Wine 7 项、两端严格 Clippy 及诊断契约通过。部署端未结问题检查未完成。

## Windows 构建与计数核验

- [首轮预检](https://github.com/Neko-NF/Neko-Status-Desktop/actions/runs/51659696592)通过 UIA 编译、PerfProc、原版源码核对及隔离 ASAR 构建。新包构建直接调用 Node 时缺少 Windows 的 npm 启动路径，出现 `spawn npm ENOENT`。新增 `npm run compare:next:windows`，沿用 npm 提供的 CLI 路径。本机完成两个 Windows 目录交叉打包，比对 ASAR 只有收起函数不同，两者均无测量管道。
- 加强对零进程残留计数、启动与退出时序、缺少转发、验证或退出回执的拒绝。PowerShell 221 + 138 + 171 + 67 项、Node 50 组通过，另通过 599 行模拟采集到汇总的流程验证。部署端未结问题检查未完成。

## 上报连续性核实

- 在 Windows 长测启动前补上[确认时间分布](../scripts/performance/series/format.md)。共同负载首次收起期间必须出现新确认，长段要求至少 90% 计划确认、无超过 25 秒的观察空窗、无异常密集发送。记录按秒轮询观察到的确认偏移，禁止写入完整请求。系统会话结束未获用户明确退出意图时不允许发送退出事件。
- PowerShell 232 + 138 + 171 + 67 项和 Node 51 组通过。旧探针若缺少间隔证据，仅能判断流程是否成立。部署端未结问题检查未完成。

## 修复不可读配置下的配对风险

- 交叉评审用全合成替身复现，启动时配置无法读取、没有可用备份的情况下，密钥或登录都曾在保存失败前尝试默认服务。现在统一[先核对本机读写状态](rewrite/rust-store.md#先核实本机状态再提交配对请求)，启动时的持久阻断与临时错误、凭据锁定分开。失效输入立即清掉。带可恢复警告时新开表单不预填地址。复测两种凭据路径均未在受阻状态发出请求。原文件与排除规则保留。
- Rust 核心 Linux 120、Wine 127 项，原生窗口各 23 项、41 个栅格状态、两目标严格 Clippy 通过。Electron 主流程冒烟、119 个画面和 70 次无障碍扫描通过，严格 TS 与诊断契约通过。Windows 只读属性用例另由 Windows 构建检查执行。部署端未结问题检查未完成。

## 旧版交接与检测可信度

- Windows Electron 检测只有在进程列表明确到达结尾、句柄正常释放时才继续查启动项。中途读失败、名称结构异常、出错后残留的错误码都不能当作未运行。用模拟故障和隔离 Wine 中的 Windows Node 22.22 / Koffi 3.5.1 验证，32 轮分别观察到遍历结束 18、无效句柄 6。Windows 宿主环境另验。
- 两个界面分开提示仍在运行、启动项可能残留、无法判断。提示重新打开旧版的自动发送风险。首次复看栅格图发现两个返回动作共用一个控件标识，修成“返回上一级”，并对每个 Rust 测试帧检查 egui 报出的控件冲突。
- 原生 Linux 和 Wine 各 23 项、41 个实际渲染状态、双目标严格 Clippy 通过。候选 Electron 本地 142 项通过，Windows 只读属性用例交 Windows 验证。冒烟、121 个画面、72 次自动无障碍检查通过。部署端未结问题检查未完成。

## Windows 同机探针补齐短命进程耗时

- [第二轮](https://github.com/Neko-NF/Neko-Status-Desktop/actions/runs/51660312226)十个会话均完成打开、隐藏、二次唤回和正常退出，8 个合格。旧版默认与共同任务都频繁改变进程集合，6 秒段内只有 3–4 个一致的相邻区间，CPU 覆盖不足。该次失败保留。短段不用于性能结论。
- 第三轮在每个主程序创建后立即加入独立的匿名 Windows 作业对象，保留 PerfProc 进程计数器。按累计耗时差覆盖进入又退出的子进程。逐点核对两套进程集合，拒绝不匹配的内存和相邻 CPU 区间，保持 CPU ≥75%、样本 ≥85%、最大空缺 ≤3 秒及退出清空要求。原始数据仅有计数和比较结果，[格式与局限](../scripts/performance/series/format.md)已更新。
- 本地 PowerShell 238 + 138 + 171 + 67 项检查、55 项 Node 测试通过。Windows 实际作业成员与浏览器子进程归属由后续探针验证。部署端未结问题检查未完成。

## 排除名单拒绝同一对象中的重复名称

- 交叉审查复现了旧版 JSON 后一个同名字段用空数组覆盖先前排除名单。Electron 启动、旧版迁移和写入前统一检查成员名，包括 Unicode 转义。不同对象可使用相同键。识别到重复名称时不从更旧的文件推断授权范围。当前主文件有冲突时保留原文件，不解密、不配对、不写回，备份仅供查看无密钥偏好。
- 无额外运行时依赖。深度上限 128，容器起点和逗号总数上限 65,536，仍保留新配置 128 KiB、旧配置 4 MiB 限额。以普通截断、含转义的合法文件和刻意冲突的主文件、备份、旧文件回归。TS 严格检查、诊断契约、本地 146 项通过，1 项 Windows 限定。部署端未结问题检查未完成。

## Electron 收回授权草稿与发送前复核

- [四组先失败后通过的反例](rewrite/host-review.md#收窗与实际发送之间的顺序)覆盖旧开始请求、慢盘与窗口失效、采集后旧实例出现、向网络移交前锁定。收回草稿不会打断已获准的后台分享，同一设备的暂停、撤回、移除始终保留。
- TS 严格检查通过。本地 155 项通过，1 项 Windows 平台限定。隔离 Electron 原生收窗、销毁、快速重开、合成锁屏与休眠、回环状态转换、退出流程通过。121 张画面和 72 次自动无障碍检查通过。涉及系统账户的真实权限与休眠尚待 Windows 实机验证。部署端未结问题检查未完成。

## Rust 配置结构复核

- 主配置、备份、旧配置共享[结构检查](rewrite/rust-store.md#歧义与普通损坏)。独立审查复现了重复版本号、凭据、排除名单或深层设置可被当作普通损坏或静默覆盖，新测试先失败、修复后通过。配置键名和内容均不进入诊断。
- 34 项隔离存储回归通过，结合下一批授权时序改动，核心 Linux 130 项、Windows GNU 隔离 Wine 137 项和 Linux / MSVC 严格 Clippy 通过。诊断策略已覆盖全部 101 个源文件。部署端未结问题检查未完成。

## 两个 Rust 宿主同时拒绝迟到的授权

- 独立复现显示已配对且未分享时，隐藏、最小化或快速锁定解锁后，旧的开始操作仍可启动分享。另有旧辅助功能节点可勾选重开后的新表单。已在核心和两种窗口分别[复核操作时序](rewrite/rust-service.md#关闭的授权表单不能再次开始)，慢盘写入前复核，保留托盘中的有效分享与同一设备的撤回。
- Linux 核心 130、窗口 24、Tauri 10，Wine 下分别 137、24、9，Tauri JS 桥 7 项，原生栅格 41 个状态，双目标 Clippy、Linux 两版 release 带测量标记构建通过。真实 WebKitGTK 窗口在隔离 X11 里通过验证中收窗与复用、确认后隐藏、释放、恢复、退出和后台重启。取消流程 0 次状态发送，正常流程 3 次确认、1 次退出。此处桌面没有可用托盘服务，下一步独立核验托盘。部署端未结问题检查未完成。

## 五版计量校验通过，固定同机对照

- [探针第三轮](https://github.com/Neko-NF/Neko-Status-Desktop/actions/runs/51663047326)十个会话全部完成并通过覆盖检查，原版四个 6 秒段 CPU 覆盖 99.962%–100%。保留状态变化时的 WebView2 元数据空缺和原版进程数变化提示。短段是对工具的测试，不用于性能挑战。
- 固定 `78e49a5` 的程序源码，提交测量计划后以最终测量提交号为准。在同一台托管 Windows x64 虚拟机轮换原版、重写界面、优化 Electron、WebView2 和纯 Rust。另一台临时机串行执行五个 60 分钟驻留段。详见[计划与阶段口径](../scripts/performance/series/format.md)。不在实机用户会话执行。部署端未结问题检查未完成。

## 隐藏时丢失控制入口

- Electron 宿主对托盘两项更新分别处理，隐藏且失去入口时立即暂停再唤回。无托盘的 Esc 或 Ctrl + W 只请求最小化，窗口关闭键结束进程。浏览器仍在渲染时提示退出语义。没有把菜单更新成功当作所有桌面都能显示托盘的证据。
- 在独立 Xvfb 运行 `npm run verify:next`。155 项通过，1 项 Windows 文件属性留给 Windows。隔离启动真正的 Electron，分别让提示与菜单调用失败，确认仍尝试另一项、零次后续发送、窗口恢复及正常退出。129 张画面、74 次自动无障碍扫描通过。下步验证两种 Rust 宿主的实际菜单、丢失与退出。回退点 `39cc6ea`，部署端未结问题检查未完成。

## 在改托盘前固定失效回归

- 补充 [Linux 私有面板](../scripts/performance/sni/README.md)，仅在合成桌面上使用。`78e49a5` 两个 Rust 候选从实际菜单打开、暂停、退出及两轮短场景可用。隐藏后移除 watcher，两者均在 12 秒中多发一次，窗口未恢复。缺少面板时 Native 的 Esc 丢窗，Tauri 的后台启动无入口。新增夹具 12 项通过。下一步运行 `run.py` 全部五种场景。
- Windows 独立探针仅允许临时托管机。它移除测试自己的通知图标，验证对缺失图标的更新会失败，再定向模拟 Shell 重建并检查可用性与暂停项。升级 Native 的 `tray-icon` 至与 Tauri 同为 0.27.0，使用新菜单回调签名，避免旧版本在移出图标后保留指针跟踪计时器。Linux 24 项通过，MSVC 全目标 Clippy 通过。Windows 结果以本次 CI 为准。
- 独立探针不接触别的图标、系统设置或桌面内容。回退点 `b219fc7`。部署端未结问题检查未完成。

## 导入优先保护最新排除项

- 在 Electron 与 Rust 存储层均先复现三类问题。读取失败、超过 4 MiB、非法 UTF-8 会掩盖更新的排除名单。此时不再换用旧备份或另一账户继续导入，修复后可重试。仍保留可读截断文件回退，并补测当前配置的非法编码写保护。
- `cargo test --locked -p neko-core store` 38 项通过，独立 Electron 存储测试 49 项通过、1 项 Windows 文件属性留待 Windows，严格类型检查通过。下一步核对新配置某个字段损坏时「忘记」操作能否保留独立有效的排除项。回退点 `f3fe9b2`，部署端未结问题检查未完成。

## 托盘失效的两种 Rust 宿主回归

- [私有面板十个用例](rewrite/evidence/tray/sni.json)通过。Native 与 Tauri 分别在 80 和 86 毫秒时观测到自动恢复窗口，失联后 12 秒均未产生新上报。无 watcher 和总线不可用时均能在后台启动后打开窗口。正常收窗 22 秒均确认两次，菜单暂停后 12 秒零发送，分享中退出只有一次退出请求。合成环境的首次观测时间受约 80 毫秒轮询影响。
- 两个宿主的 Linux 和 MSVC Clippy 通过。Native Linux 25 项、Wine 24 项（增加的窗口提示检查待下轮 Wine），Tauri Linux 10 项、Wine 9 项，桥接 7 项，面板工具 12+5 项。新旧 WebKit 的隔离窗口测试都使用真实 SNI 注册。新版通过图像比对、配对中收窗后重试、快捷键停止、渲染进程中断、20 秒后释放重建和后台再启动。
- [托管 Windows 探针](https://github.com/Neko-NF/Neko-Status-Desktop/actions/runs/51666511571/job/159709106310)已确认旧候选接入的新依赖在图标移除后拒绝更新，定向 TaskbarCreated 后恢复。仍待实际 Explorer 重启和用户桌面验收。保留首轮性能测量固定的代码版本，托盘行为更新后另测。回退点 `867a9e6`，部署端未结问题检查未完成。

## 回退版读取保护

- 合成 EBUSY 先复现旧程序以早期备份覆盖有效规则，或把好文件改名隔离。现在只有内容损坏会进入原恢复流程。读取失败阻断会话和写入，启动时在启动服务、队列和窗口前提示并退出。首次迁移历史设置采用独占复制，避免与新建配置竞争时覆盖它。
- `npm run verify` 252 项静态检查和 388 项单测通过。独立复核 `node --test tests/unit/{legacy-session,resilient-json-store,user-data-path}.test.js` 和诊断契约通过。Windows 真实锁文件和异常提示尚待实测。下一步检查共享读取器在退出队列路径的调用。回退点 `75e6669`，部署端未结问题检查未完成。

## 移除本机配对仍保留可核验的排除项

- 在独立引擎重现地址、偏好或额外字段损坏时丢失排除项的情况。修复后可识别的 v1 名单经验证再恢复，主文件完整时不合并备份。新字段、未知根类型、名单无法验证或合并时保留原件。会话读取后和两次替换之间的外部变动也有回归。文件级别的限制见[恢复说明](rewrite/rust-store.md)。
- 本地整合测试含并行中的隔离试用限制。`cargo test --locked -p neko-core --all-targets` Linux 142 项，Windows GNU 在 Wine 下 149 项，双目标 Clippy 通过。`npm run test:next` 167 项通过，读写属性 1 项限 Windows。下一步按真正托管 Windows 的结果复核文件锁。回退点 `1520ef0`，部署端未结问题检查未完成。

## 隔离试用只访问数字回环地址

- 解决试用身份仍能投向真实站点的问题。`NEKO_NEXT_HOME` 须为绝对路径。UI 不预填正式站点，验证和请求构造层分开限制 127.0.0.1、[::1]。拒绝登录、绑定、验证、报告、退出在内的外部目标。关闭试用时更新、自启及前台内容授权。CPU 等本机读数仍使用真实采样，详见[启动说明](rewrite/rust-window.md)。
- Electron 实窗先发现试算保存后测试仍引用旧授权代次，修正测试取当前代次后正确命中地址拒绝。`npm run verify:next` 全流程通过，视觉 129 张及自动扫描 74 次。Rust 核心 142 / 149，Native 26 / 26，Tauri Wine 9 项通过。Linux、MSVC 严格 Clippy 通过，单独的托管机 Shell 探针只由对应工作流执行。回退点 `42ae0e6`，部署端未结问题检查未完成。

## 回退版退出队列

- 旧版队列也使用公共读取器。确保临时失败时不把新消息盖到已有记录上，未授权时不发送，单次会话仅保留一个待清理的确认编号。禁止用旧备份重放已确认事件。跨进程突然中断仍需服务端以 eventId 去重。
- 退出队列新增 11 项行为测试。`npm run verify` 252 项静态检查与 399 项单测通过，原版 `npm run test:smoke` 在独立 Xvfb 启动通过。回退点 `9eb3239`，部署端未结问题检查未完成。
