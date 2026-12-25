# Windows 用户安装包与便携版

[构建脚本](../../scripts/desktop-package/build.py)只在本地写入评审产物。不会签名、上传、发布、部署或执行输入的应用。**部署端未结问题检查未完成**，本地没有可供查询的部署机问题清单。安装助手不收集诊断。

|构建目标|主程序|安装位置|产物前缀|
|---|---|---|---|
|`native`|`NekoNextNative.exe`|`%LOCALAPPDATA%\Programs\Neko Next Native`|`NekoNext-Native-<版本>-win-x64`|
|`tauri`|`NekoNextTauri.exe`|`%LOCALAPPDATA%\Programs\Neko Next Tauri`|`NekoNext-Tauri-<版本>-win-x64`|

[检查更新](rust-update.md)会区分正在运行的副本。免安装包不会使用已安装版本的升级或回退缓存。即使是同一份已签名的主程序，也要核对安装位置、收据和所有成员。未签名评审包只可查询相应的便携包版本。

两者以 [client/version.json](../../client/version.json) 为准。默认输出到 `dist/desktop-package`。每种构建包含 `.exe` 当前用户安装包、`.zip` 免安装包、`.sha256` 两个包的摘要和 `.json` 构建清单。清单记录主程序摘要、目标架构、依赖计数、许可覆盖和安装助手工具链。相同输入的 ZIP 使用固定顺序和时间，安装包不承诺逐字节可复现。

## 从本地构建

Windows 10 或 11 x64，Python 3.11+ 标准库、Rust 2024 稳定工具链、MSVC x64 与 Windows SDK、支持 `Target amd64-unicode` 的 NSIS 3.11+。构建脚本先找 PATH 中的 `makensis`，再检查两个 Program Files 目录下的 NSIS。预装好工具后无需管理员权限。Tauri 需先按[宿主说明](tauri.md)准备本地 Web 资源与构建依赖。

以下命令从仓库根目录运行。首次准备 Cargo 缓存可联网，打包使用锁定的离线依赖图。已有两个 release 程序及完整缓存时直接运行最后两行。

```powershell
cargo fetch --locked --target x86_64-pc-windows-msvc --manifest-path native/desktop/Cargo.toml
cargo fetch --locked --target x86_64-pc-windows-msvc --manifest-path native/desktop/tauri/Cargo.toml
cargo build --locked --release --manifest-path native/desktop/Cargo.toml -p neko-native
node scripts/next.mjs web
cargo build --locked --release --manifest-path native/desktop/tauri/Cargo.toml -p neko-webview
python scripts/desktop-package/build.py --runtime native --exe native/desktop/target/release/NekoNextNative.exe
python scripts/desktop-package/build.py --runtime tauri --exe native/desktop/tauri/target/release/NekoNextTauri.exe
```

- `--exe` 接受含空格和中文的路径。省略时使用 `CARGO_TARGET_DIR` 或对应工作区的 `target` 目录，搜索 `release` 和 `<目标三元组>/release`。多个候选必须明确选取。`--out` 可指定本地输出目录。
- Windows 默认 `--target x86_64-pc-windows-msvc`。在 Linux 上交叉构建 Native 需要同一套 Python、NSIS、`x86_64-pc-windows-gnu` Rust 目标和 MinGW，默认使用 GNU 目标。Cargo 跨平台读取元数据时还可能需要预缓存另一 Windows 目标的依赖。
- Tauri 实际交付需用 MSVC 构建。锁定版本 `webview2-com-sys 0.39.1` 在 MSVC 静态链接 WebView2 加载器，在 GNU 导入 `WebView2Loader.dll`。打包脚本会拒绝缺少配套 DLL 的单文件程序。运行 Tauri 仍需本机安装 WebView2，安装器只读取本机注册信息并在交互模式提示缺失，不下载运行时。
- [PE 检查](../../scripts/desktop-package/pe.py)不加载程序，验证 AMD64 PE32+ 入口、非 DLL、所有语言表的 `ProductName` 和 `ProductVersion`，并排除已知外置依赖。它分别检查输入程序、复制后的程序及最终安装器。输出前复读 NSIS CRC 和 ZIP 内容。其他动态加载依赖及真实启动兼容性还要在目标机验证。
- 便携 ZIP 仅包含主程序、`README.txt`、`LICENSE.txt`、`THIRD-PARTY-NOTICES.txt`，Native 另含 `FONT-LICENSE.txt`。解压后直接启动。免安装和安装模式都使用当前用户的 `%APPDATA%\Neko Next Rust`，不把配置、设备密钥或日志打进包。

## 安装、覆盖与卸载

[安装界面](../../scripts/desktop-package/setup.nsi)使用简体中文，`RequestExecutionLevel user`。不启动客户端，不开启开机启动，不请求更新，也不下载组件。开始菜单只创建一个与产品同名的入口。卸载入口位于 Windows 已安装应用。准备彻底清除设备密钥时，先在「管理配对」中选择「移除本机配对」。卸载保留当前配置与历史客户端数据。

旧版启动时可能自动上报，某些版本在手动停止后仍有延迟请求。导入偏好无需启动旧版。若要打开旧版整理设置，请先暂停并退出新版，断开网络，再关闭旧版的自动上报、关注动态和自动启动。从托盘退出旧版和活动代理，核实相关进程已停止再恢复网络。已送出的内容不会随退出而撤回。

1. [安装助手](../../scripts/desktop-package/helper.rs)只接受固定的安装与卸载动作。NSIS 忽略 `/D`，助手另从当前用户的系统目录推导目标。两套宿主可并存，安装时共用会话互斥量。另一个安装事务会立即被拒绝，遇到运行中的客户端会等待最多六秒供更新交接。
2. [文件检查](../../scripts/desktop-package/windows.rs)逐层锁定本地固定盘的目录，拒绝重解析点，并核对句柄返回的最终规范路径。受管文件只接受普通单链接文件。覆盖前对主程序、许可文件、收据和卸载器逐项检查占用。遇到陌生目录、不完整收据、变动的受管文件或未知恢复目录会停止，不清空目录。
3. 安装器强制 NSIS CRC。助手在同一父目录暂存新版本，用 Windows BCrypt 流式核对嵌入的 SHA-256，并在写入收据后重读文件。切换前把新旧收据的摘要和原有菜单、卸载登记是否存在写入 `.<产品键>-transaction` 并刷盘。旧目录先改名为 `.<产品键>-previous`，再将 `.<产品键>-pending` 移到正式位置。
4. 重跑先核对现场。新文件就位、菜单和全部九项卸载登记都正确时才完成提交。其余可恢复的情况先把新文件移回暂存目录，恢复旧文件和登记，再恢复菜单。原先不存在的入口保持缺省。只有再次验证三者一致，才清理事务标记和多余目录。若恢复过程中再次退出，下次仍可据此判断进度。
5. [注册表操作](../../scripts/desktop-package/registry.rs)只写 HKCU。卸载仅删除与收据逐字节一致的开始菜单快捷方式，及名称、字段类型、内容和字段数都吻合且没有子项的产品卸载记录。`Run\NekoNextRust` 仅当类型为 `REG_SZ`、内容为带引号的同一完整路径加 ` --background` 时移除。其他产品、不同路径和参数、扩展字符串及旧客户端入口保留。
6. 卸载助手核对同一版本的载荷摘要，只逐个删除收据覆盖的指定文件，目录为空时才移除。用户添加的文件会留下。若 Windows 或用户改写快捷方式，即使目标看似相同也会保留，覆盖安装前需检查冲突入口。首次安装在登记时中断，直接卸载也会先恢复并确认已移除本次安装。

### 意外退出后

请先从托盘退出应用，再重跑同一产品的安装包。保留应用目录、备份、暂存文件和事务标记。恢复遵循三条边界。

- 只有事务标记与收据相符、原来没有卸载登记且新菜单已写入时，才可清理从建键到逐项写完之间的未完成登记。已写的字段必须严格吻合安装顺序、类型和值，且不能有子项。开始菜单临时文件 `.<产品键>-menu.tmp` 也必须与相应收据的摘要吻合。
- 对旧助手留下的无标记现场，可从两份完整收据和相符的完整入口恢复。只有陌生登记或缺少来源证据的残缺键时会停止。请先核实归属，避免直接删除用户的菜单和注册信息。
- 文件系统与注册表之间没有联合原子提交。暂存还未写完、标记损坏、备份不完整或删除文件中途断电时，助手可能保留残件并拒绝继续。此次验证通过进程退出模拟提交与回滚中断，未模拟硬件断电、文件系统故障或 Windows 缓存丢失。

`/S` 可用于无人值守评审。安装助手返回 `10` 表示占用，`11` 表示归属或内容不符，`12` 表示暂存摘要错误，`13` 表示文件操作失败，`14` 表示注册表失败，`15` 表示需检查恢复现场，`16` 表示路径不支持。NSIS 自身可能更早拒绝损坏的安装包。卸载器会从临时副本继续操作，验证时应等待产物消失。

这些检查用于避免误覆盖和传输损坏，不能把同一用户可修改的目录或本地校验文件变成签名信任根。正式交付前仍需复核发行授权、许可证和签名。在授权签名后要重新计算最终文件摘要。应用内[更新与回退](rust-update.md)另有官方目录、同产品、同版本、同一受信签名证书等要求，本地无签名安装包不会通过该检查。

## 许可与来源

- 根目录 [package.json](../../package.json) 声明 `NF Team` 与 `ISC`。仓库未提供独立版权年份和权利人声明，[LICENSE.txt](../../scripts/desktop-package/LICENSE.txt)保留 ISC 模板占位符，不推断版权人。正式分发前应请项目权利人核定完整声明。
- [清单生成器](../../scripts/desktop-package/notices.py)运行 `cargo metadata --locked --offline --filter-platform`，从当前宿主遍历非 dev 依赖，包含构建依赖。它记录包名、版本、许可证、来源及原文文件摘要。相同正文合并，额外收录 `epaint_default_fonts` 的字体声明。
- 没有随 crate 发布的部分原文取自[补充清单](../../scripts/desktop-package/notices/sources.json)所列源版本。构建时将版本对应的 `.cargo_vcs_info.json` 提交号与清单核对。`selectors` 使用 Mozilla 官方 MPL 2.0 标准正文，本地副本来自 Debian `common-licenses`。NSIS 的 zlib 文字摘自 Debian `nsis` 的 copyright 文件。Rust 标准库版权信息取自构建工具链的 `COPYRIGHT-library.html` 并转为纯文本。Native 嵌入字体的 [OFL 许可](../../native/desktop/window/assets/FONT-LICENSE.txt)独立分发。
- MSVC 目标此次检查覆盖 Native 248 个第三方包、198 组正文，Tauri 300 个包、224 组正文，没有仅含元数据的包。依赖变化后以产物清单为准。公开分发前应检查 `metadataOnly`、`rustLibraryNoticeIncluded`、应用和安装助手的实际编译器版本、MPL 源码可获取性及 Microsoft WebView2 SDK 再分发条款。该清单不构成法律审核结论。

## 复测记录

2026-12-24 UTC，Linux x64、Rust 1.101.0、NSIS 3.11、MinGW、Wine 10。以下两条命令都不会运行待交付客户程序。

```sh
python3 scripts/desktop-package/test_package.py
python3 scripts/desktop-package/lab.py
```

第一条完成 10 项构建单测，无 MinGW 时自动跳过 4 项资源夹具检查。第二条仅支持安装了 `wine64` 或 `wine`、`wineserver`、`xvfb-run`、`xauth`、MinGW 和 Rust Windows GNU 目标的 Linux 环境。它自行建立一次性 HOME、Wine 前缀和显示屏，退出时关闭私有服务并回收整个临时目录。只构建和安装本地编译的无业务逻辑同名夹具，不启动桌面程序。运行结果写入 `dist/desktop-lab/verification.json`。

本次[隔离演练](../../scripts/desktop-package/lab.py)通过 91 项检查。

|检查范围|数量|验证内容|
|---|---:|---|
|首次安装中断|22|目录就位、临时菜单、替换菜单、创建登记键、九个登记字段、提交及回滚|
|覆盖升级中断|24|除上述场景外，包含旧目录改名、回滚菜单临时文件|
|再次退出与归属核对|18|恢复途中再次中断、旧助手现场、缺失或被改写的入口、陌生子键、收据与事务标记不一致、卸载未完成的首次安装|
|常规安装与卸载|27|中文及空格路径、重装、拒绝自选目录、载荷损坏、链接和硬链接、客户端与安装器互斥、文件占用、菜单被锁、双产品并存、严格卸载及两代配置保留|

断点用例用单独编译的 Native 安装助手，在实际文件或登记变更后结束进程，再启动新进程。第二个进程在下一次暂存前停止，以便单独检查恢复结果。该夹具只在私有 Wine 标记吻合时工作。为保证两代菜单按字节可区分，测试给新菜单副本添加了合成标记，不打开快捷方式。正常安装演练使用 NSIS 生成的原始快捷方式。正式助手没有断点控制开关，测试夹具不会进入安装包或便携包。

另用带真实版本资源的 Native 窗口探针副本和合成 Tauri 程序验证本地构建命令，静态检查实际 GNU Tauri 探针正确拒绝缺少外置加载器的输入。安装助手通过 GNU 与 MSVC 目标的 Clippy 严格检查和 x64 COFF 目标文件编译，核对两个产品正式目标文件均未包含测试环境变量。MSVC 目标文件未在 Linux 上链接或执行。

尚未在实体 Windows 上完成安装、实际 MSVC Tauri 的 WebView2 启动、生产证书签名或在线升级。Wine 的符号链接测试不能代替 Windows NTFS 联接点及企业重定向目录验证。

## 完整程序与安装夹具的界线

- [91 项 Wine 结果](evidence/package/wine-fixtures.json)仅使用无业务逻辑程序，覆盖安装事务中断和配置保留。实际 `41f3842` GNU 版另以 release 构建，7,329,792 字节，打出 4,033,763 字节的免安装 ZIP 和 5,159,846 字节的当前用户安装包。检查两个文件的 SHA-256 与 ZIP 解压完整性，248 个第三方包均有许可正文。数字只描述该次交叉编译，后续版本以随包清单为准。
- [托管 Windows 检查](../../scripts/desktop-package/windows-check.md)使用 MSVC 独立构建两种宿主。和纯 Wine 实验分开，在核对可执行文件后用合成输入分别从便携目录和实际安装目录启动，模拟收起、会话事件、二次唤醒、退出，再卸载并核实两代配置。测试需要临时虚拟机。通过后工作流保留七天未签名评审文件，无正式发布。

### 一次性 Windows 登录入口验证

[安装验证](../../scripts/desktop-package/verify.ps1)先确认安装、升级、独立启动和便携测试期间没有自动登记。仅 Native 进入[正向检查](../../scripts/desktop-package/verify-startup.ps1)。它要求当前任务的安装文件与本轮 release 程序摘要相同，锁定被测文件，使用全新的用户及数据目录。在隔离的 GitHub 托管机上通过真实开关启用登录项，核对程序路径、参数和注册表原始类型。程序不会接触已有配置，也不配对。助手不从注册表获取要启动的命令。

再用已验证文件的固定路径传入 `--background`，确认事件窗与托盘窗存在而没有主窗口。再次启动后核对仅本机、没有分享，通过同一开关关闭和重新启用。卸载后检查该条目已清理，其他应用与配置应保持不变。本项只验证登记、入口、唤回与卸载清理，用户实际注销重登和 Windows 启动应用策略需要单独验收。

[Windows 临时作业 159725782168](https://github.com/Neko-NF/Neko-Status-Desktop/actions/runs/51671400040/job/159725782168) 在 `c4abc29` 上通过上述 Native 正向操作，输出中包含 `startup-toggle` 和 `uninstall-startup`。
