<p align="center">
  <img src="client/assets/neko.png" width="76" height="76" alt="Neko">
</p>
<h1 align="center">Neko · 窗台</h1>
<p align="center">看一眼电脑的状态。确认刚才分享了什么。开会前，随手按下暂停。</p>
<p align="center">
  <a href="docs/rewrite/walkthrough.md">离线试用</a> ·
  <a href="docs/rewrite/electron.md">使用与迁移</a> ·
  <a href="docs/rewrite/visual-review.md">界面走查</a> ·
  <a href="https://github.com/Neko-NF/Neko-Status-Desktop/pull/5">开发进度</a>
</p>

<p align="center">
  <img src="docs/rewrite/evidence/window/read-current-light.png" width="42%" alt="浅色窗台，正在分享设备状态和应用标题，截图关闭">
  <img src="docs/rewrite/evidence/window/read-current-dark.png" width="42%" alt="深色窗台，同一台电脑的读数、分享范围和上次确认">
</p>

**Neko 2.0.0-alpha.1 · Windows x64 · Electron 40 · 开发预览**

这里是 `rewrite-v2`。安装包里的程序叫 **Neko Next**。预览包尚未签名，正式下载渠道仍提供旧版。想先看看界面，可用浏览器打开[离线演示](docs/rewrite/walkthrough.md)，无需安装或提供任何账号信息。图中的设备和服务均为示例。

## 第一次打开

- **先看本机。** 不登录也能查看 CPU、内存和电源。试算用的是合成桌面，可以放心点开便笺，看看排除名单如何影响标题和图像。
- **核对本次分享。** 配对后仍要亲自确认。可以只选设备状态，也可单独允许应用标题或主屏的 16 × 10 色块图。色块仍可能暴露布局，排除名单只检查前台应用。
- **看看上一条。** 首页同时列出现在允许的内容和上次确认。撤回截图后，上一条仍可能写着“保护图已保存”。断网期间的旧图不会重发。
- **随时暂停。** 在窗口按 `Ctrl + .`，或从托盘选择“暂停分享”。通常点 × 只收窗，分享会继续。退出或重新启动后，要重新确认才会分享。

从 v1 过来请先读[旧版交接与回退](docs/rewrite/electron.md#旧版交接与回退)。旧客户端和活动代理可能各自启动。新版不会接管旧密钥、自动上报或代替你关闭旧代理。需要关注动态、上线提醒、OBS 联动或公告管理时，请先评估[功能取舍](docs/rewrite/product.md)。

## 取得预览包

打开 [PR #5 的检查](https://github.com/Neko-NF/Neko-Status-Desktop/pull/5/checks)，找到成功的 **Desktop interaction** 工作流并查看构建产物。GitHub 下载可能需要登录，保留期为 14 天。

| 文件 | 用法 |
| --- | --- |
| `neko-electron-walkthrough` | 解压后打开里面的 HTML，可体验首次配对、分享、撤回和断线恢复。 |
| `neko-electron-windows-x64` | 解压外层压缩包。EXE 给当前 Windows 用户安装。也可只解压内层 ZIP，运行 `NekoNextElectron.exe`。两种方式共用个人设置。先用同批的 `SHA256SUMS.txt` 核对文件。 |

## 从源码启动

在该分支根目录使用 Node.js 22 和 npm。新版使用 Electron 40，构建它无需 Rust 工具链。

```sh
npm ci
npm start
```

开发版有独立的配置目录，仍能访问真实服务。需要安全地模拟断网时，按[本机试用步骤](docs/rewrite/electron.md#本机试用)启动回环服务。

| 要做的事 | 命令 |
| --- | --- |
| 生成离线 HTML | `node scripts/next.mjs web` 后执行 `node scripts/walkthrough/build.mjs` |
| 构建 Windows 安装版与 ZIP | `npm run build`，输出在 `dist/electron-next/` |
| 核对安装包、ZIP 和包内文件 | `npm run test:packages` |
| 检查类型、契约和两代单元测试 | `npm run verify` |

## 项目索引

[维护入口](docs/rewrite/electron.md) · [设计方向](docs/rewrite/product.md) · [服务端兼容](docs/rewrite/server.md) · [性能实测](docs/rewrite/performance-electron.md) · [变更记录](CHANGELOG.md) · [开发日志](docs/rewrite-progress.md)

[旧版说明](https://github.com/Neko-NF/Neko-Status-Desktop/blob/83349259253ccdaaab290e7cbca887b918c30f71/README.md)保留原有使用方式。后续 Rust 项目从独立的[开发交接手册](https://github.com/Neko-NF/Neko-Status-Desktop-Rust)起步，目前只有文档。
