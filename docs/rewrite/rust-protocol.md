# Rust 桌面协议

[业务适配器](../../native/desktop/core/src/protocol.rs) 与 [HTTP 传输](../../native/desktop/core/src/protocol/http.rs) 逐次发送固定请求。界面没有通用 HTTP 命令。每次报告须由引擎在同一授权下依次执行预检、采集、发送。适配器不排队，不保存配对信息，不启动后台重试任务。撤回时丢弃对应的 future，可以阻止后续请求，已经交给网络的字节无法收回。

对照 [TypeScript 参考实现](../../client/host/protocol.ts) 和 [server-import 的实测协议](server.md)。**部署端未结问题检查未完成**，持有服务端源码，无法在部署机运行问题查询。此模块没有新增诊断上报。

## 一轮通信

|用户操作|固定接口|成功与保护条件|
|---|---|---|
|输入密钥，或准备一次报告|`GET /api/device/validate`|密钥只放在 Bearer 头。查询串只含编码后的指纹。要求 `success` 和 `valid` 均为真，且指纹匹配，或明确返回匹配为假且 `boundFingerprint` 为 null。缺字段、警告、接管提示均中止。系统读不到指纹时不发起配对、预检和报告。|
|输入账号|`POST /api/auth/login`、`/api/auth/device-key`、`/api/auth/logout`|只用本次会话交换设备密钥。有合法刷新凭据时，换钥成功、失败或会话内容不完整均尝试注销。取消立刻停止后续操作，超时、取消或断网时不能保证远端会话已注销。|
|分享|`POST /api/v2/status/report`|只生成既有 V2 表单。`deviceFingerprint` 固定为空串，规避预检后绑定变化触发的接管和历史删除。协议没有原子条件写入，预检与实际写入之间仍有时间差。CPU、内存、窗口标识和排除名单不进入报告。|
|明确退出|`POST /api/v2/status/lifecycle`|事件使用本次运行的会话、独立 UUID、毫秒 UTC 时间和既有来源名。回执携带事件编号时必须匹配。隐藏和停发不调用退出。|

仅当 `title` 为 `shared` 时传入获准的标题和程序名，否则为“隐身模式”和空程序名。仅当 `screen` 为 `mosaic` 且存在 [保护模块](../../native/desktop/core/src/privacy.rs) 生成的专有类型时，才附加 16 × 10 色块 PNG。普通字节、文件路径和单独的勾选状态都不能构造该类型。

状态成功和附件保存分开判定。未附图记为 `none`，上传明确成功且无错误才记为 `stored`，上传失败或随附错误记为 `failed`，缺少证据记为 `unknown`。服务端在相同应用的下一次无图报告后仍可能保留上一张图。

## 连接与错误

- 服务地址仅允许显式选择的 HTTPS 源和回环 HTTP。关闭自动重定向、引用来源、自动重试与隐式代理。必须经企业代理联网的环境可能需要额外配置支持。普通请求限时 8 秒，退出及注销各限时 1.2 秒。
- 需要单一 JSON 内容类型，按声明长度及实际流量双重限制 96 KiB，解析完整 UTF-8 对象。状态成功需 2xx 和明确的 `success=true`，出现 `ok=false` 或 `accepted=false` 时仍不确认。
- 401、403 与明确的设备凭据失效转为拒绝。429 转为限流，5xx 转为离线。两者解析 `Retry-After` 秒数或 HTTP 日期，最多等待一天。收到重定向、截断或无法识别的正文均不确认。
- 错误只返回类别和可选的重试秒数。原始响应、平台报错、登录信息不进入界面或日志。主动清理接收缓冲区和已识别的凭据字符串，HTTP、TLS 与系统自身维护的临时内存不在此保证内。

## 重跑边界测试

```sh
cargo test --locked --manifest-path native/desktop/Cargo.toml -p neko-core --lib protocol::
cargo clippy --locked --manifest-path native/desktop/Cargo.toml -p neko-core --lib --tests -- -D warnings
```

[隔离测试](../../native/desktop/core/src/protocol/tests.rs) 逐项检查请求头、固定路径、表单和 JSON 字段。用私有回环端口构造冲突、拒绝、重定向到第二个端口、异常 MIME、分块超长、断流、超时、换钥中途取消等情况。测试使用合成设备和纯色像素，不读取当前桌面。真实路由的隔离联调另见 [运行方法](server.md) 与 [Rust 客户端夹具](../../native/desktop/core/examples/live.rs)。

2026-12-24 UTC，Rust 1.101.0。在 Debian 13 x64 本机和 Windows GNU x64 交叉构建的隔离 Wine 环境各通过 15 项测试。Linux 与 Windows MSVC x64 目标的库和测试均通过严格 Clippy。上述结果不覆盖 Windows 实机、生产 TLS、企业代理或实际账号。
