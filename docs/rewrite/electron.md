# Neko Next 使用与维护

[回到首页](../../README.md) · [试用窗台](walkthrough.md) · [版本记录](../../CHANGELOG.md)

`rewrite-v2` 的首选试用版本是 **Electron v2，Windows x64**。版本号取自 [client/version.json](../../client/version.json)。根目录 [package.json](../../package.json) 的 1.x 版本及旧打包配置供回退线使用。当前是开发预览，尚未替换正式版。

## 开始前

只想体验操作时，请使用[单文件演示](walkthrough.md)。准备连接自己的服务时，先确认旧版和独立活动代理已经停发。如果旧版可能在开启时自动分享，请先[处理旧版启动项](#旧版交接与回退)。

[PR 检查](https://github.com/Neko-NF/Neko-Status-Desktop/pull/5/checks)中的 **Desktop interaction** 会把预览版放入 `neko-electron-windows-x64`。解压最外层后，在该目录内使用 PowerShell 核对同批文件。

```powershell
Get-FileHash -Algorithm SHA256 -Path .\NekoNext-Electron-*-win-x64.*
Get-Content -LiteralPath .\SHA256SUMS.txt
```

核对文件名和全部 64 位十六进制字符。**散列可以检查文件是否一致，不能证明发布者身份。** 开发包未签名，遇到来源不明或系统策略拦截时请停下，改用离线演示。不同机器、不同批次构建的摘要可能不同。

| 选择 | 打开方式 | 更新和移除 |
| --- | --- | --- |
| 安装版 EXE | 为当前用户安装。开始菜单打开 Neko Next，默认位于 `%LOCALAPPDATA%\Programs\Neko Next Electron`。安装完成不会自动开始分享。 | 先从托盘退出。文件清单发生变化时，按提示从 Windows“已安装的应用”卸载原版后重新安装。卸载保留个人设置。 |
| ZIP 免安装版 | 把内层 ZIP 完整解压到新目录，打开 `NekoNextElectron.exe`。请保留同目录下的运行库与 `resources`。 | 移动或更换目录前先在原程序关闭登录启动并退出。旧目录可留作回退。避免覆盖安装版目录。 |

两种包共用当前 Windows 账户的配置。只需选一种。执行“设置 → 版本与更新 → 检查更新”才会查询 GitHub 的匹配版本。Electron 提供手动下载入口与本地文件比对，不上传所选文件，也不会执行它。未发布 v2 时可能找不到可用更新。

## 一次分享的起止

1. **只看本机。** 每 5 秒采样一次 CPU、内存和电源，最多保留 60 个点。CPU 和内存不会写进状态报告。未登录也能打开“隐私试算”，用合成桌面试选应用。试算中的标题与截图开关不授予实际权限。
2. **连接服务。** 核对完整地址。可用设备密钥或账号换取密钥。真实配对会访问服务，验证请求含设备指纹，可能进入服务日志。用账号配对时服务还可能创建或绑定设备。在 Windows 可选择加密保存密钥，登录密码不保存。配对后仍未开始分享。
3. **核对分享范围。** 每次开始前重新勾选，先选设备状态。标题可能暴露文档名。截图只发主屏 16 × 10 色块，仍能暴露布局。排除名单只检查前台程序，无法单独遮盖旁边或后台的窗口。命中排除时整张保护图和标题都跳过。保存名单失败后，再开启敏感项需重新核对。
4. **确认开始。** 看一眼按钮上方的真实范围、排除数和结束条件。可以选 15、30、60 分钟或持续到暂停和退出。默认发送间隔 10 秒。5 分钟间隔可能使网页短暂显示离线。遇到网络异常或服务要求等待会延后。授权先到期时，不再安排那次重试。
5. **核对回执。** 点击底部最近一次确认，查看本次运行最近 12 条记录。确认状态、标题是否发出、图像是否保存分别判定。“本次未发状态”可能已经做过身份验证。“结果未知”表示数据可能已经到达。重连先发新的基础状态，不补发旧图片或标题。
6. **停发。** 可单独撤回标题或截图，也可暂停全部。已经交给网络的内容无法保证收回。暂停、到期和重启不会自动恢复分享。要移除本机密钥，请在“设置 → 管理配对”操作。要吊销密钥或删除远端记录，请到对应服务处理。

**网页和电脑显示不同怎么办？** 服务端的设备页与小组件使用不同的在线时间窗，停止后可能仍有旧图或在线标记。锁屏或长时间无操作可显示为离开。协议中的亮屏字段固定为 `on`，未取得电源值时使用 0 和 false，充电标记对应外接电源。不要据此判断真实亮屏、充电或电池状态。详见[协议与回执](receipt-contract.md)。

## 窗口与托盘

| 操作 | 结果 |
| --- | --- |
| `Ctrl + Enter` | 打开配对或范围确认。还需亲自勾选、确认。 |
| `Ctrl + .` | 在应用内快速暂停。窗口在后台时，可用托盘菜单暂停。 |
| `Ctrl + ,` | 打开设置，可选跟随系统、浅色、深色、减少动态效果。 |
| `Esc`、`Ctrl + W` 或 × | Esc 先返回上一级。托盘正常时收起首页，授权仍有效。隐藏约 20 秒后释放窗口，重新打开时重建。 |
| `Ctrl + Q` 或“退出 Neko” | 退出程序，保留个人设置。 |

托盘猫睁眼、带杏色标记表示仍有分享授权，包括等待服务时。是否送达要看回执。若托盘不可用，× 会退出，此时可最小化。若运行中系统菜单失效，程序尝试暂停并显示窗口。登录启动只在后台启动程序。检测不到锁屏状态时会阻止配对和分享，请检查包是否完整并重新启动。

## 旧版交接与回退

旧版、活动代理和 v2 的开机启动彼此独立。旧代理可能在旧主窗关闭后继续工作。

1. 先弄清旧版是否自动分享。有疑问时先断网，在旧客户端关闭自动上报、活动代理与各自的登录启动，再分别退出。恢复网络前确认它们已停止。新版只检测，无法保证系统范围的停发。
2. 备份旧版配置。已打包的 v2 会在 `%APPDATA%` 下的 `neko-status-desktop`、`NekoStatus`、`Neko Status`、`neko_status` 中查找 `neko-config.json` 及备份。打开“设置 → 旧版交接”核对来源与差异。预览不会改写旧文件。
3. 可导入外观、支持的间隔和有效的应用排除规则。预览后再确认，合并后的排除名单最多 64 项。旧服务器地址、密钥、开启的分享、活动、直播和诊断授权均不继承。需要重新配对。
4. 切回时，在 v2 暂停、关闭登录启动，按需移除本机配对，从托盘退出。保留两个版本各自的配置。切回旧版前仍按第一步检查旧版自动上报与代理。切回软件不会撤销已发内容。

| 资料 | 位置及恢复方式 |
| --- | --- |
| v2 安装版与 ZIP | `%APPDATA%\Neko Next Electron\profile.v1.json`。同目录的 `.bak` 用于恢复偏好，不能据此恢复可信服务地址或密钥。 |
| 开发版 | `%APPDATA%\Neko Next Electron Dev`。仅在其 `legacy` 子目录查找用于演练的旧配置。 |
| 配置受阻 | 退出后完整备份资料夹，检查权限、磁盘空间、其他进程和配置版本。重新打开后核对服务与排除项。保留旧文件，切勿把凭据、配置或真实截图贴到公开问题中。 |
| 安装中断 | 保留安装目录和同级 `Neko Next Electron.setup`，先完整备份。若有用户文件、重定向目录或异常安装标记，按安装器提示处理，避免手工合并目录。 |

[稳定版起点 v1.4.1](https://github.com/Neko-NF/Neko-Status-Desktop/tree/588560c) · [旧版调查基线 8334925](https://github.com/Neko-NF/Neko-Status-Desktop/tree/83349259253ccdaaab290e7cbca887b918c30f71) · [分流前封存点 4057b52](https://github.com/Neko-NF/Neko-Status-Desktop/tree/4057b5276e3133fbdc9a66c758db78b2bf1c9efd)。要对照代码，可从项目根执行 `git worktree add --detach ../neko-baseline 8334925`。本分支保留 `npm run start:legacy` 和 `npm run build:legacy`，启动前同样检查旧授权，旧版打包另需 Rust 工具链。

## 本机试用

用普通 Windows 账户，从托盘退出原有实例。在仓库根目录执行 `npm ci` 后，用两个 PowerShell 窗口操作。第一个窗口运行以下命令，记下生成的本机地址和测试密钥。

```powershell
node tests/next/server.mjs 0
```

在第二个窗口中使用全新的临时配置并启动。

```powershell
$env:NEKO_NEXT_HOME = Join-Path $env:TEMP ([guid]::NewGuid().ToString())
npm start
```

确认客户端写着“隔离试用”。仅使用刚才的回环地址与测试密钥。隔离模式使用合成设备身份，停用真实标题、截图与更新。先配对，在第一个终端输入 `counts`，此时没有状态上报。再只选设备状态并开始。用 `offline` 模拟接收后断线，输入 `online` 恢复，客户端重试后核对前后两条回执。完成后暂停并退出应用，在服务窗口输入 `quit`。关闭第二个终端，隔离环境变量随之失效。

## 维护入口

- **可运行的参考点**　[6bfd67c](https://github.com/Neko-NF/Neko-Status-Desktop/tree/6bfd67c82d3629b7d83fe64d16fef0ff2aac8290) 的 [Windows 检查](https://github.com/Neko-NF/Neko-Status-Desktop/actions/runs/51790254841)通过 408 项旧版和 221 项新版单元测试。此版[界面检查](https://github.com/Neko-NF/Neko-Status-Desktop/actions/runs/51790254823)覆盖 145 张设备及任务画面和 90 次无障碍扫描。交互模拟只能覆盖已定义的情形。
- **窗口与后台**　[窗口](../../client/web/app.ts)通过[预加载桥](../../client/host/preload.ts)送出[结构化命令](../../client/shared/model.ts)。[主进程](../../client/host/main.ts)负责托盘、锁屏和单实例。[引擎](../../client/host/engine.ts)持有授权、计时器与在途请求，窗口销毁不会清空期限。不会将密码、密钥或完整图片放回状态快照。
- **一次发送**　[本地存储](../../client/host/store.ts)检查配置是否仍有效。[协议](../../client/host/protocol.ts)验证设备后，[隐私判断](../../client/host/privacy.ts)与 [Windows 适配器](../../client/host/windows.ts)仅取允许的内容。暂停、撤回、锁屏和超时均可让先前操作失效。详见[真实路由联调](server.md)和[独立复核](host-review.md)。
- **工程边界**　[构建入口](../../scripts/next.mjs)只为 Electron v2 打包所需依赖，不启动旧 Rust 活动代理，也不依赖外部 WebView。原仓库的早期跨端实验保留作参考。[Rust 交接仓库](https://github.com/Neko-NF/Neko-Status-Desktop-Rust)仅包含技术手册。旧版功能变动、依赖和代价见[能力清单](capability-audit.md)与[产品取舍](product.md)。
- **定位证据**　[视觉对照](visual-review.md) · [托盘菜单存活对象](tray-retention.md) · [Windows 测量](performance-electron.md) · [打包流程](../../.github/workflows/window.yml) · [开发日志](../rewrite-progress.md)。Windows 临时账户能验证安装、同版更新、卸载、登录项读写、键盘和进程恢复。真实 Explorer 托盘点击、多屏切换、睡眠唤醒、系统重启登录、签名跨版本升级及生产部署仍需对应环境。
