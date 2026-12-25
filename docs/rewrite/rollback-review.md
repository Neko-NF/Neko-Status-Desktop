# 旧版回退路径独立复核

范围为 `8334925` 之后的旧 Electron 客户端与 `native/presence-agent`。对照用户提供的 [server-import 分支](https://git.koirin.com:39520/NF/nekostatus/src/branch/server-import/) `1d1303e`。部署端未结问题检查未完成。源码无法代替部署机器上的问题清单，本次未标记问题解决。

回退前先停发并核实旧代理已经退出。在 Windows 确认遮挡和代理退出行为前，建议关闭活动快照。下列测试覆盖旧客户端的指定路径，不能据此批准新宿主发布。

## 真实反例

独立评审编写 [20 条回退测试](../../tests/unit/rollback-review.test.js)，由另一位开发者修复实现。测试使用隔离的主进程模块、假时钟、内存配置、模拟凭据库与合成像素。没有读取实际账号、窗口内容或上传真实数据。前 11 条在修复前 10 失败、1 正向对照通过，`cfb6c00` 后 11 条通过。下一组 6 条在 `83d57f4` 失败。末组 3 条在早期身份写入与退出消息队列建立时复现启动异常。

|影响|复现与审查定位|验收条件|
|---|---|---|
|严重 · 接管可能清除原设备历史|同一设备在 `ipc/api.ipc.js` 和 `status-service.js` 使用不同指纹。服务端 `app/api/v2/status/report/route.ts` 在收到冲突的非空指纹时清理该设备先前状态及应用历史。|使用注册时同一指纹预检，冲突时停在采集前。提交状态时不请求重新绑定，避免预检后发生绑定竞争时清理历史。|
|严重 · 焦点切换或配置损坏导致原图外发|状态服务在读取电池、媒体等内容前观察前台窗口，采集完成时窗口可能已经切换。非法规则可能转为空列表。|用一次合成切换及三组异常规则断言原始画面绝不进入上报。只有匹配关系确定且策略允许时才可沿用旧行为。|
|严重 · 活动快照继续沿用旧隐私规则|修改排除规则只取消整屏上报，独立活动代理仍有自己的配置副本。|同步规则到活跃代理。收紧规则而同步失败时必须请求停发，告知失败。损坏的列表必须阻止快照。|
|高 · 保存空白表单会擦除密文|先写入设备凭据或含令牌的更新源，临时关闭凭据库，将读到的隐藏值原样写回。|普通表单保存不能静默擦除磁盘密文，重新解锁后原值仍可读。注销或明确忘记有单独路径。|
|高 · 并发刷新使账号被迫退出|启动和个人资料同时请求 `auth:me`。服务端 `lib/desktop-auth.ts` 遇到已轮换刷新凭据重用会撤销同族会话。|同一代会话并发读只触发一次刷新，各调用得到同账号的结果，不能将结果复用于不同会话。|
|高 · 回退到旧文件时无法进入主窗口|活动功能已开启，尚无安装 ID。分别模拟可写磁盘配锁定凭据库，以及只读磁盘配可用凭据库。|控制器须等 `app.whenReady()` 后再读旧文件，身份写入失败时仍可进入本地功能，不以临时身份对外注册，原文件不变。退出消息队列只读时必须返回失败。|
|中 · 状态成功掩盖图片失败|服务端允许 `success=true` 与非空 `screenshot.error` 同时出现。甚至 `uploaded=true` 也可能伴有数据库更新失败。|状态与图片分列。只有明确上传、无错误才确认图片，缺字段时保持未知。|
|中 · 连接测试误报成功|另用临时回环服务向 `api-service.js` 的旧 `/api/v1/auth/ping` 返回 404 和 500 HTML，两者都得到 `ok:true`，首次配置页会直接据此保存地址。|旧探测路径返回 404 后改查 `/api/health`，确认 `success=true` 和 `data.status=alive`。其他错误、无关 HTML 和未知状态都拒绝，见 [传输测试](../../tests/unit/report-transport.test.js)。|

## 代理与退出

- 异步 WinHTTP 由同一所有者发起和关闭。逐项核对 `winhttp.rs` 中注册的上下文、头部、请求体、读缓冲区及取消。上下文交给 WinHTTP 的一个引用仅在最终 `HANDLE_CLOSING` 释放。旧同步读与另一线程并发关句柄的路径已移除。合成 HTTP 测试覆盖取消后迟到响应和上下文释放。
- 独立发现非 SSE 的单次读取超时不足以限制持续小流量响应，队列可能积压。`668b26e` 增加全程预算、限制采样通道容量为 32，管道退出时也会处理阻塞的回写。查看了 `pipe.rs` 及 `main.rs`，回收四个工作线程后才交还互斥锁。退场请求由一个原子状态所有者发起。
- 旧代理的 `snapshot.rs` 已复核窗口句柄、PID、矩形，并拒绝不完整位图。其屏幕矩形复制仍包含 `CAPTUREBLT`，无法证明覆盖层、透明窗口或遮挡内容已隔离。使用旧版回退时建议关掉活动快照。新候选不接入此链路。
- 模拟代理测试能证明隐私同步失败时发起撤销或关停。此前即使管道不可达、身份清理失败，`performRevoke` 仍生成已停用的本地状态。此次复核推动控制器单独回传本地清理结果，未获明确成功时调用关停兜底。真机仍需检查代理互斥锁释放和后续无新请求。
- 旧身份表单清理原本指向不存在的元素。已核对 `index.html` 的 `configApiKeyInput` 与改动后的清理逻辑。静态核对不代表 Windows 凭据库和读屏体验已实测。

## 复跑

```sh
node --test tests/unit/rollback-review.test.js
node --test tests/unit/legacy-session.test.js tests/unit/report-privacy.test.js tests/unit/report-transport.test.js
cargo test --manifest-path native/presence-agent/Cargo.toml --locked --target x86_64-pc-windows-gnu -- --test-threads=3
cargo fmt --manifest-path native/presence-agent/Cargo.toml --all --check
cargo clippy --manifest-path native/presence-agent/Cargo.toml --target x86_64-pc-windows-msvc --all-targets --locked -- -D warnings
```

与实现修复合并验证时，Node.js 24.22.3 独立回退测试 20 条、会话与上报测试 62 条全部通过，联合执行 82 条同样通过，无跳过。格式检查与 MSVC 目标 Clippy 通过。

GNU 目标配隔离 Wine 10 独立复跑 `b0ff799` 为 65 通过。`668b26e` 增加慢响应预算测试后为 66 通过，均 0 失败、1 个已有真实通知手工项未执行。保留 `winrt-notification 0.5.1` 上游未来兼容警告。Windows 真机还应覆盖系统代理、TLS、异常断电后的 DPAPI、命名管道客户端卡住、托盘交接和混合 DPI 遮挡。不可从这些测试推断真实网络已经撤回远端已收到的内容。
