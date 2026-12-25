# Rust 客户端更新与回退

[更新器入口](../../native/desktop/core/src/update.rs)只响应用户手动操作。检查、下载、安装和回退分别调用，启动及托盘驻留期间不轮询。正式通路仅供 Windows x64 对应产品，测试构建和设置了 `NEKO_NEXT_HOME` 的进程禁用真实更新。界面只收到阶段、版本、错误分类和能否回退，不能传入网址、文件名、签名要求或命令行。

**部署端未结问题检查未完成**。本地只有桌面工作树和服务端源码，无法查询部署机上的问题清单。此模块无诊断上报，未发布版本或部署更新。

## 先确定哪份程序正在运行

**免安装副本只检查匹配的 ZIP 版本。** 即使同一账户也有已安装的同名客户端，便携副本也不会接管它的缓存、更新或回退。版本提示不会赋予任何安装权限。关闭分享并退出全部副本后，核对[项目发布页](https://github.com/Neko-NF/Neko-Status-Desktop/releases)及摘要，解压到新目录再启动。原目录可用于回退。两个副本共享的设置需要单独备份，换程序不会撤销已有偏好。当前分支没有发布正式更新。

|打开的副本|手动检查时可见的内容|允许的下一步|
|---|---|---|
|[原生便携版](evidence/native/manual-update.png)与 Tauri 便携版|当前通道、同产品较新的 `win-x64.zip` 版本，或明确未找到|重新检查或自行核对发布页。没有应用内下载、安装或回退|
|未签名、位置或内容无法复核的安装版|与便携版相同的手动提示|保留原目录，核对来源后再选用合适的安装包。不能靠一份收据启用自动更新|
|能确认位置、内容和签名的安装版|同产品安装包和经重新校验的回退资格|下载验证，再独立确认交接。正在分享时先停发|
|[Electron 对照版](../../client/host/update.ts)|只查 `NekoNext-Electron-<版本>-win-x64.zip`|只手动换版。退出前的交接验证仅在显式注入的测试平台中运行|

[安装识别](../../native/desktop/core/src/update/installation.rs)从 Windows 已知文件夹取当前用户本地应用目录，要求进程路径精确匹配安装助手的目标。先检查路径，再锁定目录并比对 `.neko-package` 的产品、版本及所有成员。拒绝多余文件、改名、重解析点、硬链接、摘要变化和不完整收据。路径别名可能使合法副本降为手动模式。安装收据只证明本地布局一致，还必须验证运行映像的系统签名和版本资源。

每次操作独立取得只读句柄。下载发布、安装、回退前重查目录与文件身份。当前版本、产品、可执行名称和受信发布目录从代码产生。检查返回手动模式就丢弃之前的计划。安装验证期间即使发现目录变动，也不会退回到直接执行文件。详情见[识别测试](../../native/desktop/core/src/update/installation/tests.rs)与[托管安装检查](../../scripts/desktop-package/windows-check.md)。

## 哪些安装包可以使用

|产品|运行程序|产品名|唯一接受的安装包|独立缓存目录|
|---|---|---|---|---|
|原生|`NekoNextNative.exe`|`Neko Next Native`|`NekoNext-Native-<版本>-win-x64.exe`|`native-updates`|
|Tauri|`NekoNextTauri.exe`|`Neko Next Tauri`|`NekoNext-Tauri-<版本>-win-x64.exe`|`tauri-updates`|

- [版本筛选](../../native/desktop/core/src/update/catalog.rs)只读 `Neko-NF/Neko-Status-Desktop` 的公开发布目录。稳定通道接受正式版，Beta 也接受测试版，Nightly 再加入日期真实存在的每日版。开发机可以运行 Alpha，下载端忽略 Alpha。须有精确的 `v` 标签、预发布标记、唯一的已上传文件、官方完整 URL、字节数和 SHA-256。最高候选的来源缺失或含糊时中止。
- [下载器](../../native/desktop/core/src/update/feed.rs)限制 HTTPS、无认证、无隐式代理、无自动重试。目录取最近 30 项，限 2 MiB，拒绝跳转。安装包上限 512 MiB，最多手动跟随一次 GitHub 发布资产跳转，仅放行 `release-assets.githubusercontent.com` 和 `objects.githubusercontent.com` 的发布文件路径。检查声明长度和实际流量。
- [缓存](../../native/desktop/core/src/update/cache.rs)先写随机独占临时文件。写入完成后同步到磁盘，重新打开并分块计算摘要，签名校验通过才改名。安装与回退前再验证一次。Windows 锁住沿途目录，拒绝重解析点、非普通文件和硬链接，从最终摘要复核到创建进程一直持有禁止改写和删除的文件句柄。
- [Windows 签名校验](../../native/desktop/core/src/update/windows.rs)直接调用 `WinVerifyTrust`，禁用 UI，要求系统信任并启用证书吊销检查。Windows 可能为此向证书服务发起请求。运行程序和安装包须有相同的已验证叶证书，且中立版本资源中的所有产品名和产品版本都须精确匹配对应产品和完整版本号，包括 `-beta.N` 等后缀。未签名构建、变更签名证书或缺失元数据均会阻止安装，换证需另行安排受信分发。

## 退出与恢复

进行交接前由宿主停止冲突操作。只有最后的同步交接函数可以通过完整路径启动安装程序，不经过 shell。成功后立即关闭后续启动权，宿主协调退出。写入交接记录失败时不重复启动。记录只含来源版本、目标版本和目标安装包摘要，不能指定执行路径。

回退要求本次运行版本与记录目标相同，目标摘要匹配当前公开目录，且来源恰好是该通道中低于当前版本的最近一个可用发布。只允许使用已有的、复验合格的本地安装包。缺少历史安装包、跨版本跳升、退出了原通道或发布移出目录，都可能使回退不可用。安装程序是否实际完成升级仍要在下一次运行中确认。

放弃请求、切换通道或退出会使未完成的操作失去交接权。Windows 正在进行的同步证书核验无法瞬间中断，工作线程返回后释放句柄、清理临时文件，不会启动安装。断电或进程被强制终止可能留下临时文件，新检查不会选择这些残片。没有改写旧客户端的数据或回退目录。

## 验证

2026-12-24 UTC，Rust 1.101.0。Linux x64 通过 19 项，Windows GNU x64 交叉构建后在隔离 Wine 通过 20 项。两者共用[版本样本](../../tests/next/updates.json)，[故障回归](../../native/desktop/core/src/update/tests.rs)覆盖无效来源、越界跳转、断流、超时、取消、陈旧计划、换包、回退标记伪造与交接失败。Linux 与 Windows MSVC x64 目标的库和测试均通过严格 Clippy。

Wine 试验曾发现只请求读取属性的目录句柄挡不住重命名。补上 `FILE_LIST_DIRECTORY` 后，缓存目录在锁定期间不能改名，释放后可改名。交接测试也在同一时点验证了写入及改名安装包会被拒绝。签名结果与进程启动使用替身，未联网下载、修改证书存储或执行真实安装包。Windows 实机有效签名、吊销失败、UAC、安装后重启和跨版本恢复仍需隔离验收。

```sh
cargo test --locked --manifest-path native/desktop/Cargo.toml -p neko-core --lib update::
cargo clippy --locked --manifest-path native/desktop/Cargo.toml -p neko-core --lib --tests -- -D warnings
```

另用 MinGW 和已配置 GNU 目标执行器的隔离 Wine 回读[无入口点的版本资源](../../native/desktop/core/src/update/version-fixture.rc)。下面的命令假设 Wine 把 Linux 文件系统根挂载为 Z 盘。实测入口点为 0，读得 `Neko Next Native`、`2.3.4-beta.5`。这个步骤读取文件元数据，不加载或运行资源库。

```sh
probe="$(mktemp -d)"
x86_64-w64-mingw32-windres -O coff -i native/desktop/core/src/update/version-fixture.rc -o "$probe/fixture.res"
x86_64-w64-mingw32-ld -shared --entry 0 -o "$probe/neko-version-fixture.dll" "$probe/fixture.res"
x86_64-w64-mingw32-objdump -p "$probe/neko-version-fixture.dll" | grep AddressOfEntryPoint
export NEKO_TEST_VERSION_FIXTURE="Z:$(printf '%s' "$probe/neko-version-fixture.dll" | sed 's|/|\\|g')"
cargo test --locked --manifest-path native/desktop/Cargo.toml -p neko-core --lib \
  --target x86_64-pc-windows-gnu update:: -- --nocapture
```
