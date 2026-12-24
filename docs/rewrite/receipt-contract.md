# 状态回执、设备接管与退出事件

**停发和送达是两个独立判断。** 如果上报响应声称发生了设备接管，客户端立即停止继续分享并要求重新配对。本次记录标为“结果未知”。发过保护图时，图像结果同样保持未知。上次可信确认时间不变，不自动重试，不把这次请求描述为“被拒绝”或“图片未保存”。

本页核对 [server-import 的固定提交 1d1303e3](https://git.koirin.com:39520/NF/nekostatus/src/commit/1d1303e3d6e12f9e059f58ad296c8f060de29916/) 和两套新版客户端。另见[原始路由与临时数据库联调](server.md)。本次只读取本地服务端源码并运行隔离环回测试，未向任何外部服务发请求。部署端未结问题检查未完成，实际生产版本、配置和问题 ID 未知。

## 服务端写入顺序

以下行号相对于上述提交的 `app/api/`。

|路由|可核对的行为|客户端边界|
|---|---|---|
|`auth/login/route.ts` 17–65，`auth/logout/route.ts` 4–11|登录建立临时桌面会话，注销撤销刷新凭据。|换取设备密钥后尽力结束账号会话。注销与退出事件彼此独立。|
|`auth/device-key/route.ts` 27–72|同一用户、指纹及状态用途匹配时复用已有密钥。创建新设备时，传入的平台名直接入库，缺省值为 Windows。|根据实际宿主传 Windows、Linux 或 macOS。不会追改已存在的设备。|
|`device/validate/route.ts` 46–64、93–101、111–167|HTTP 200 也可能返回 `valid:false`。绑定指纹冲突返回 403，即使正文包含 `valid:true`。尚未绑定时应答为 `fingerprintMatch:false` 且 `boundFingerprint:null`。|验证使用 Bearer 和本机指纹。只有指纹匹配或明确未绑定时才通过。缺少绑定字段不等同于显式空值，警告和接管要求会阻止采集。|
|`v2/status/report/route.ts` 125–163|非空指纹不一致时会清除旧状态及使用历史并重绑。|通过预检后，报告体的可选指纹仍为空，避免在两次请求间意外触发接管。预检和写入之间没有原子保证。|
|同一路由 245–325、381–390、464–504|先写图像文件，之后更新关联记录，再写状态。只有在状态写入后才返回 `success:true` 和可能的 `takeover.occurred:true`。图像数据库更新失败时，文件可能已经写入。|接管声明与本客户端发送的空指纹相矛盾。即使响应声称图像上传成功，也不能据此确认归属，不再复用当前绑定。|
|`v2/status/lifecycle/route.ts` 9–55|合法退出事件按事件 ID 去重，新增和已存在两条路径均返回提交的 `eventId`。|退出成功必须回显本次完整 ID。缺失、空值、类型错误、旧事件 ID 一律视为未确认。去重不会让匹配的回执失效。|

## 如何解释历史

- 验证、登录、换钥、上报和退出的正向结果都必须包含布尔值 `success:true`。兼容字段 `ok`、`accepted` 可以省略，存在时必须同样为布尔真。字符串、数字、空值、数组和对象都不能作为肯定回执。
- 预检失败时尚未发送报告，不创建新的送达记录。明确的 HTTP 401、403 或带 `DEVICE_CREDENTIAL_INVALID` 的 404 会停发。若拒绝的是已经发出的上报，本条可标记为拒绝。HTTP 429 仍按限流处理。
- 遇到接管回执时，TypeScript 的 `ReportTakeover` 保留停发原因，发送引擎单独将历史标为未知。Rust 的会话读取 `ReportReceipt::Takeover`，调用既有的 `halt` 中断待确认记录。公开的一次性 `send` 仍返回凭据不可继续使用的错误供既有调用方处理。该错误不能证明服务端未写入。
- 正常状态确认和图像确认分开。没传图时记为无图。传图且服务端明确报告 `uploaded:true` 并无错误才记为已保存，缺少明确结果记为未知。图像处理错误不推翻独立的状态确认，也不能证明服务端没有留下文件。相同应用后续不传图时，服务端仍可能保留旧图。
- 一般的未确认回复仍遵循原有延迟与基础状态重试逻辑，不能重放旧图片或标题。设备接管进入停发分支，不安排此类重试。共享 IPC 模型和持久化格式保持不变。

## 回归

[TypeScript 协议测试](../../tests/next/protocol.test.ts) 在真实环回夹具收到合成图片后改写应答，复现“已处理后声称接管”。[引擎测试](../../tests/next/engine.test.ts) 区分显式拒绝与接管，断言上次确认不变、当次截图未知、无再次采集或发送、托盘提示为“设备验证异常，已停发”。

[Rust 协议测试](../../native/desktop/core/src/protocol/tests.rs) 校验 multipart 的空指纹与保护图字节、异常布尔值和退出回执。[实际后台线程测试](../../native/desktop/core/src/service/tests.rs) 使用环回连接检查接管后无自动重试，[会话测试](../../native/desktop/core/src/session/tests.rs) 用合成选择验证图像状态及后续计时。所有测试均无需桌面内容或真实凭据。

```sh
node_modules/.bin/tsc -p client/tsconfig.json --noEmit
node scripts/next.mjs test
cargo test --offline --locked --manifest-path native/desktop/Cargo.toml -p neko-core --lib
cargo clippy --offline --locked --manifest-path native/desktop/Cargo.toml -p neko-core --all-targets -- -D warnings
```
