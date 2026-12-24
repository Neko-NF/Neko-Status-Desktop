# Linux 私有托盘实验

`run.py` 通过 SNI 和 DBusMenu 操作程序自己的托盘。它不需要观测版构建，不设置渲染选项，也不读窗口标题或像素。`measure.py` 另行复用 Linux 和 WebKit 的观测版测量流程。两者都需要实际的 Linux 可执行文件，不会联网下载依赖。

## 启动条件

在仓库根目录运行。已验证的环境是 Linux x86-64、合并式 `/usr`、Python 3.13 和系统 PyGObject（Gio、GLib）。需要允许非特权用户名字空间、嵌套 unshare，安装支持 `--ro-bind-data` 的 bubblewrap、dbus-daemon、ip、hostname、setpriv、Node、Xvfb、xauth、xdpyinfo、libX11 和 libXtst。可选 GTK 覆盖层还需要 bubblewrap 支持 `--ro-overlay`。运行单元测试无需启动显示服务或总线。

```bash
sni=scripts/performance/sni
/usr/bin/python3 -IB "$sni/test_sni.py" -v
/usr/bin/python3 -IB "$sni/run.py" native "$NATIVE" --case controls
/usr/bin/python3 -IB "$sni/run.py" tauri "$TAURI" --case loss
```

`NATIVE`、`TAURI` 分别指向可信构建的 `NekoNextNative`、`NekoNextTauri`。系统缺 WebKitGTK 4.1 或 GLES 时，可在 Tauri 命令后加 `--gtk-runtime "$GTK"` 和 `--gles "$LIBGLES"`。`GTK` 是只读的合并层目录，或包含 `runtime/` 与 `local/usr/` 两个目录的解包工具集。`LIBGLES` 是 libGLESv2.so.2 的路径。这些库也必须来自可信来源。

## 行为判定

所有配对都用私有环回地址和合成密钥，经实际界面核对、授权仅设备状态。服务端必须收到确认，图像计数必须为零。有托盘的用例检查注册者的可执行文件、PID 名字空间和唯一总线名，再读取菜单。状态和暂停项的可用性要同时正确。兼容旧版的“截图关闭”文案时，结果另记 `legacyScopeLabel`。菜单项标识在每次操作前重新解析。

| `--case` | 通过条件 |
| --- | --- |
| `controls` | 收窗保持 22 秒，至少两次新确认。Native 经 SNI Activate、Tauri 经“打开 Neko”恢复。再次收窗后菜单暂停变灰，12 秒没有上报，再从菜单打开并退出，无退出请求。 |
| `exit` | 分享中收窗，从菜单退出，进程正常结束且恰有一次退出请求。 |
| `loss` | 分享中收窗，释放 watcher 的知名总线名并确认已无所有者。12 秒内自动显窗，期间无新上报，Esc 和 Ctrl+W 后在无窗口管理器的 Xvfb 仍能操作，X 退出且没有退出请求。依靠二次启动才能恢复记作失败。 |
| `absent` | 总线可用、watcher 缺席，`--background` 必须主动显窗。配对上报后 Esc 和 Ctrl+W 不得困住用户。X 退出且恰有一次退出请求。 |
| `no-bus` | 应用只收到私有临时目录内一个不存在的总线地址，其他判定同 `absent`。 |

命令用退出码标识结果，正常返回的 JSON 含二进制摘要和匿名计数。X11 只核对主窗口映射和几何状态。最小化请求需要真实窗口管理器配合，这里仅验证在请求被忽略时仍有可操作窗口。此实验无法代表真实桌面扩展、Wayland、系统休眠或 Windows Explorer。

## 独立复测

测量使用启用了 `bench` 功能的 release 程序。指定真实源码提交、运行时版本和全新的输出目录。脚本只暴露空白暂存目录，验证成功后再用同目录硬链接写出 CSV 和 JSON，拒绝覆盖已有结果。原版无托盘数据和本系列的驱动摘要不同，须分别汇总。

```bash
/usr/bin/python3 -IB "$sni/measure.py" native "$NATIVE" "$OUT_NATIVE" \
  --revision "$SHA" --runtime "$NATIVE_RUNTIME" --scenario probe
/usr/bin/python3 -IB "$sni/measure.py" tauri "$TAURI" "$OUT_TAURI" \
  --revision "$SHA" --runtime "$WEBKIT_RUNTIME" --scenario short
```

支持 `--group common|default`、`--round 1..100` 和 `--period 1..5`。原有的 `probe` 仅预检。汇总器读取 `short`、`cycles`、`reconnect` 以及 `idle` 5 分钟、`active` 10 分钟、`tray` 15 分钟、`resident` 60 分钟。持续场景沿用原有预热和采样规则。完整系列的重复次序见相邻的 `linux/series.sh` 与 `webkit/series.sh`，实际启动时调用本目录的 `measure.py`。长测仍用二次启动唤回，直接托盘操作由 `run.py` 单独验收。

```bash
/usr/bin/python3 -B scripts/performance/linux/summary.py "$OUT_NATIVE"
/usr/bin/python3 -B scripts/performance/webkit/report.py "$OUT_TAURI"
```

- 只在客户端及其唤回进程启动时注入私有会话地址。Tauri 长测复用 `webkit/measure.py` 的 Xvfb 设置，关闭 DMA-BUF 和合成模式，具体记录在 `renderSettings`。行为测试没有这些覆盖项。
- 在原始 ready 样本后与最终样本后分别核对菜单。额外等待在 `sni.postReadyCheckMs` 和 `sni.postRunCheckMs`，不调整冷启动时间。稳定采样期间 watcher 不轮询。前后两次核验无法排除两次之间短暂失联。
- `sni.excludedSupport` 记录外层 Python 面板进程和 dbus-daemon 的起止私有驻留与 PSS，以及包围整个内部命令的 CPU 增量。CPU 分母是单个逻辑核的墙钟时长，仅计各进程自己的 user 和 system ticks。零增量可能低于时钟分辨率。两次内存读数不能用于推算峰值。该字段不含 bwrap 和 unshare 监督进程。
- 客户端仍按内部 PID 空间的原有进程组统计。此环境没有暴露宿主 cgroup 挂载，主机组指标为空。程序目录只装入指定可执行文件，包体大小口径仅覆盖该文件。Linux 私有驻留与 Windows Private Bytes 口径不同。

## 隔离与回退

外层 bubblewrap 创建新的网络、PID、IPC、UTS 和挂载环境，使用独立 tmpfs、合成身份、私有 Unix 套接字和禁止服务激活的会话总线。系统总线地址指向私有空目录。内层再隔离进程、网络与 IPC，仅启用环回并丢弃能力。原驱动的显示编号位于新建的临时文件系统与独立网络名字空间中，与外部的同编号显示无连接。脚本不继承宿主的桌面、会话地址、账户目录或代理。

停止命令后，私有挂载、会话和 Xvfb 随测试环境释放。无需更改系统配置。若要回到无托盘的历史实验，直接使用原有入口并另选结果目录。两种实验的托盘可用性和失效行为不同，不应把无托盘场景当成长期驻留通过的证据。
