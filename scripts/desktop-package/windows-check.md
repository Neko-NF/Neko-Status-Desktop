# 在一次性 Windows runner 验证评审包

这些步骤只适用于 GitHub 托管的临时 Windows x64 作业。不要从开发机、个人账户或复用的自托管 runner 运行。脚本要求 PowerShell 7.4+、Python 3.11+、Rust MSVC x64 和 Windows SDK。两个脚本都会检查托管环境，未提供绕过开关。完整构建前置条件见[Windows 打包说明](../../docs/rewrite/rust-package.md)。

## 接入现有作业

先检出仓库根目录并准备 Python、Rust 和 Cargo 缓存。两个产品使用独立作业，或者在同一作业中串行执行。构建后须先关闭同名窗口测试进程。不要并行占用同一个当前用户的安装目录、登录项和配置文件。

```yaml
- name: Prepare NSIS tools for this job
  shell: pwsh
  run: ./scripts/desktop-package/fetch-nsis.ps1

# Build the release executable and prepare the local Cargo graph first.
- name: Package unsigned native candidate
  shell: pwsh
  run: python scripts/desktop-package/build.py --runtime native --exe native/desktop/target/release/NekoNextNative.exe

- name: Check native per-user installation
  shell: pwsh
  run: ./scripts/desktop-package/verify.ps1 -Runtime Native -Directory dist/desktop-package
```

`fetch-nsis.ps1` 必须独立成一步。`GITHUB_PATH` 在后续步骤生效。Tauri 构建前还要运行 `node scripts/next.mjs web`，按[宿主说明](../../docs/rewrite/tauri.md)编译。其余步骤可使用下列命令。

```powershell
python scripts/desktop-package/build.py --runtime tauri --exe native/desktop/tauri/target/release/NekoNextTauri.exe
pwsh -NoProfile -File scripts/desktop-package/verify.ps1 -Runtime Tauri -Directory dist/desktop-package
```

两个产品都需要核心测试依赖。可在构建前运行 `cargo fetch --locked --manifest-path native/desktop/Cargo.toml`，包括单独使用 Tauri 工作区的作业。

[安装识别验收](../../native/desktop/core/src/update/installation/tests.rs)在升级及两份程序都退出之后、插入测试用的额外文件之前运行。脚本以 `cargo test --frozen` 精确选择仅适用于一次性主机的只读测试，核对成功标记，避免没有运行用例也被当作通过。要求 NSIS 安装副本符合当前用户的系统路径与收据，ZIP 副本与其内容相同且文件标识不同。把运行路径换为 ZIP 后，新识别和已有句柄复核都要拒绝。它不进入在线更新，不授予安装权限，不调用签名验证。此处不覆盖运行时映像占用或正式签名。

测试工作流使用工作区默认 `target/release` 路径，要求安装版及免安装版主程序与同一作业的构建逐字节一致。脚本在临时目录内解压经核对的平铺 ZIP，分别用合成配置启动中文路径下的便携程序和已安装程序，执行[收起、模拟锁定与休眠、再次启动、退出](../native/window-smoke.ps1)，再核对两代配置。旧版测试夹具不启动。脚本不上传产物，不请求管理员权限。只在可信代码的无凭据作业中运行，使用最小仓库读取权限。校验清单和安装包由同一作业生成，不能作为接收陌生二进制的依据。

## 固定的 NSIS 工具

[Windows Server 2025 镜像清单](https://github.com/actions/runner-images/blob/main/images/windows/Windows2025-Readme.md)在本次检查时未列出 NSIS，[2022 镜像](https://github.com/actions/runner-images/blob/main/images/windows/Windows2022-Readme.md)列的是 3.10。为保持 x64 安装器与本地测试一致，[fetch-nsis.ps1](fetch-nsis.ps1)仅在工具准备阶段下载以下两个公开档案。

|档案|字节|SHA-256|
|---|---:|---|
|[NSIS 3.11 ZIP](https://github.com/tauri-apps/binary-releases/releases/download/nsis-3.11/nsis-3.11.zip)|2361546|`c7d27f780ddb6cffb4730138cd1591e841f4b7edb155856901cdf5f214394fa1`|
|[Debian nsis-common 3.11-1](https://deb.debian.org/debian/pool/main/n/nsis/nsis-common_3.11-1_all.deb)|1168188|`103a3284c1a5356efa0aba90fdfc391c3cde8e7df8726377cef0f98471584047`|

- [GitHub 发布元数据](https://api.github.com/repos/tauri-apps/binary-releases/releases/tags/nsis-3.11)中的资产 `317051073` 给出了 ZIP 大小和摘要，说明指向 [NSIS 原始 3.11 ZIP](https://sourceforge.net/projects/nsis/files/NSIS%203/3.11/nsis-3.11.zip/download)。已检查 441 项及 CRC。编译器支持 `amd64-unicode`，原 ZIP 只含 x86 安装引导程序，单独加入 PATH 无法生成此处要求的 x64 产物。
- Debian 包与本地演练用 `nsis-common 3.11-1` 字节摘要相同。仅读取其 `data.tar.xz` 内的 `Stubs/zlib-amd64-unicode`、`Stubs/zlib_solid-amd64-unicode`、`Plugins/amd64-unicode/System.dll`、`Plugins/amd64-unicode/nsDialogs.dll`。每项单独核对固定摘要和 AMD64 文件头。没有运行包管理脚本。
- 下载器在读取前后分别核对档案摘要，按清单检查编译器、引导程序、MUI2 和简体中文资源，再把 `RUNNER_TEMP` 下独有的 `Bin` 路径追加至本次作业的 `GITHUB_PATH`。不执行下载的程序，不写机器 PATH，不安装软件。实际编译发生在后续构建步骤。缺包、摘要变化或目录不符会停止，不回落到未锁定的版本。更换版本需同时审核两份来源与各组件摘要，并重新演练。

## 黑盒检查与边界

[verify.ps1](verify.ps1)要求全新的用户安装目录、恢复目录、事务标记位置、当前用户卸载项、开始菜单和两代配置目录。已发现 `Run\NekoNextRust`、正在运行的同名应用或非空测试位置会中止。它不写入登录项，不修改现有配置，也不主动结束桌面客户程序。

1. 校验版本、产品名、x64 入口、清单与摘要。逐项读取便携 ZIP，拒绝目录、额外成员和重复名称。校验主程序和许可文件，安装后再核对每个实际文件的摘要与收据。
2. 检查安装包及安装后的程序都无内嵌签名表，Windows Authenticode 返回 `NotSigned` 且没有签名证书。对已签名或签名损坏的输入会拒绝。本步骤专用于未签名评审包，不关闭应用内的签名校验。
3. [fixtures.py](fixtures.py)用 Windows SDK `rc.exe` 和 `rustc` 编译同名的 `0.0.0-alpha.1` 无业务逻辑夹具，并在 `RUNNER_TEMP` 内构建旧安装包。先安装夹具，再持有旧程序读锁，预期新版返回 `10` 并保留旧版本。随后锁定开始菜单快捷方式，预期新版在交换目录后因无法替换入口返回 `13`，旧程序、收据、菜单和卸载记录保持原样。
4. 顺序升级、同版重装、手动运行合成旧包、再次升级。此过程测试安装器对旧版本的处理，不访问线上更新目录，不代替应用内回退策略验证。每一步都检查用户注册信息、菜单、两代配置、登录项、事务标记、临时快捷方式及残留目录。
5. 最后运行本次安装产生的 `Uninstall.exe /S`，等待临时副本处理完成。验证本产品的入口与受管文件已删除，额外文件及两代配置保留。仅清理脚本创建且内容未变的占位文件和本次临时目录。安装失败时不递归删除用户应用目录，交由一次性作业回收。

2026-12-24 UTC 在 Linux 上用 PowerShell 7.4.19 解析了两个脚本。真实固定归档通过脚本内 Python 的解包与静态校验，没有运行下载的 Windows 工具。已用本机安装的 NSIS、合成程序和一次性 Wine 前缀演练用户安装路径。另建独立工具目录，核对上述四个 amd64 组件的摘要并仅保留这四项 amd64 文件，重新编译安装包后，[91 项隔离检查](../../docs/rewrite/rust-package.md#复测记录)再次全部通过。PowerShell 语法检查和 Wine 演练无法证明真实 Windows MSVC 测试已经通过，须以对应 GitHub 作业为准。
