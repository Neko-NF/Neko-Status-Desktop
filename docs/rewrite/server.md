# 真实服务端路由联调

使用用户指定的 [server-import 分支](https://git.koirin.com:39520/NF/nekostatus/src/branch/server-import/) 和提交 `1d1303e3d6e12f9e059f58ad296c8f060de29916`。下述结果来自原始 Next.js 路由和临时数据库。服务端克隆的 Git 工作区在验证结束后仍干净，未部署、推送或修改其受控文件。

**部署端未结问题检查未完成。** 本次只有源码，缺少部署机本地访问。开放问题 ID、生产版本和部署配置均未知，未运行生产诊断命令，未标记任何问题已解决。数据库中的 0 条诊断报告只描述本次合成会话。

## 可以信任哪些证据

|实际服务端代码|本地实测与影响|
|---|---|
|`app/api/auth/{login,device-key,logout}/route.ts`、`lib/desktop-auth.ts`|合成账号登录后，使用访问凭据取回同指纹、同用户的状态设备密钥。退出登录后，库中没有仍有效的刷新会话。这里结束的是账号会话，状态设备密钥仍可独立使用。|
|`app/api/device/validate/route.ts`、`app/api/v2/status/report/route.ts`|验证时通过 Bearer 携带设备密钥，查询参数携带设备指纹。同一设备通过，未绑定密钥可验证，已绑定另一指纹的密钥收到 403 和 `KEY_REVOKED`。后者没有进入上报。两条预埋的历史记录都在，未绑定设备的指纹仍为空。源码中带冲突指纹的上报会触发接管并删除历史。客户端发送前核对绑定，报告体中的可选指纹为空，避免预检后绑定变化触发接管。没有对真实设备进行冲突操作。|
|`app/api/v2/status/report/route.ts`|接收 16 × 10 色块 PNG 后，接口回复状态成功和附件已上传。第二次以相同应用名、相隔不到 10 分钟、不附图片上报时，仍能在设备记录、最新状态 JSON 与磁盘中找到上一份保护图。因此应明确区分停发、发过和服务端留存。该条件下会更新同一行，不能用新增行数当上报次数。|
|相同路由，额外故障探针|隔离库另一次运行先传一段合成的无效文件，观察到 `success=true`、`screenshot.uploaded=false` 和非空 `screenshot.error` 同时成立。随后传保护图和同应用无图上报，库复核仍通过。该探针只验证服务端语义，客户端不提供发送任意文件的入口。|
|`app/api/v2/status/lifecycle/route.ts`、`docs/api/desktop-resilience-v2.md`|退出事件使用 `client_exit`、`user_requested`、`tray` 和同一运行会话。服务端写入一条，运行会话与最后一次状态一致。停发和收回窗口不会自动删除远端历史。|

登录前后的密钥价值、图像保存以及退出都是独立结果。服务端读取已有指纹的分支与接管写分支由两次 HTTP 调用隔开，服务端没有提供原子条件写入。即使禁止自动接管，预检与报告之间的授权变化仍有时间差。本机无法收回已发出的网络包，也不能推断传输中断时服务端一定没有处理。

## 如何重跑

Linux x64、非 root 用户、Node 24、npm、Git、tar、MariaDB 11 的 `mariadb-install-db` / `mariadbd` / `mariadb`，约需 1.2 GiB 临时空间。使用全新的开发目录和已安装桌面项目依赖的工作树。服务端只取锁定提交，不能用现有生产目录或已有库。首次安装 npm 依赖和生成 Prisma 引擎需要包源访问。环境变量 `NEKO_MARIA_PREFIX` 指向同时含 `bin`、`sbin` 和 `share` 的工具前缀，默认 `/usr`。MariaDB 只监听私有 Unix socket，无需运行系统服务。

```sh
git clone --depth 1 --single-branch --branch server-import https://git.koirin.com:39520/NF/nekostatus.git ../neko-service-test-src
export NEKO_SERVICE_SRC="$(cd ../neko-service-test-src && pwd)"
git -C "$NEKO_SERVICE_SRC" rev-parse HEAD
node --test scripts/integration/observe.test.mjs
node_modules/.bin/esbuild tests/next/live.ts --bundle --platform=node \
  --define:NEKO_VERSION="$(node -p 'JSON.stringify(require("./client/version.json").version)')" \
  --outfile=dist/isolated/live.cjs
node scripts/integration/run.mjs -- node --test dist/isolated/live.cjs
```

若分支后续更新，浅克隆中可能没有上述提交。应从同一受信仓库获取该固定提交再运行，禁止自动改用最新代码。使用 Debian 13 x64 的私有二进制时，可在另一个**空目录**下载发行版校验过的工具包，解压，不执行系统安装脚本。依赖列表取决于机器已有的运行库。

```sh
apt-get download mariadb-server-core mariadb-client-core libaio1t64 liburing2
for deb in ./*.deb; do dpkg-deb --extract "$deb" local; done
export NEKO_MARIA_PREFIX="$PWD/local/usr"
```

[启动器](../../scripts/integration/run.mjs) 对固定提交执行 `git archive`，在临时目录用 `npm ci --ignore-scripts` 准备依赖，显式生成 Prisma 客户端。只对脚本自己刚创建的空白库执行 `prisma db push`。Next.js 使用 `dev --webpack -H 127.0.0.1`，关闭遥测，限制其内置 fetch 的目标，避免 npm 版本探测。该限制作用于本次 Next.js 的 fetch，不提供系统级网络沙箱。先确认真实数据库就绪，再用 OPTIONS 预热指定路由。

[环回观察器](../../scripts/integration/observe.mjs) 仅转发六个固定接口到本次启动的 Next 进程，统计服务端实际响应，不伪造任何业务返回。[夹具](../../scripts/integration/fixture.mjs) 每次新建随机身份、会话密钥和三台合成设备。`--` 后只运行受信的本地测试命令。子进程通过临时 `NEKO_LIVE` 环境变量获得合成输入，拿不到数据库连接串或签名密钥。不要打印环境变量。控制台只输出阶段、计数和断言布尔值。结束时自动停止进程并回收本轮目录。已实测正常退出及在就绪后收到 SIGTERM 两条路径。断电和强制 SIGKILL 不能保证执行 finally，应使用可整体销毁的测试环境。

## 2026-12-24 UTC 的结果

- Debian 13 x64、Node 24.22.3、Next 16.1.1 webpack、Prisma 5.22.0、MariaDB 11.8.9。桌面 [TypeScript 适配器测试](../../tests/next/live.ts) 联调通过。匹配校验 3 次，冲突 1 次，未绑定 1 次，登录、换钥、注销各 1 次，报告 2 次，含图 1 次，随后无图 1 次，退出 1 次，接管 0 次。
- DB 与文件检查 8/8 通过，覆盖刷新凭据注销、冲突历史、未绑定状态、报告持久化、状态载荷无密钥、同应用旧图保留、退出会话一致、诊断仍关闭。观察器独立测试 4/4 通过。中断演练确认临时根目录为空，未残留测试服务进程。
- 服务端原始 `tsc --noEmit --incremental false` 通过。`node --test tests/*.test.mjs` 为 53 通过、1 失败。`activity-production-e2e-harness.test.mjs` 中的 `explicit local overrides and execution secret guards are enforced` 对 Windows 盘符路径使用当前平台的绝对路径判定，在 Linux 抛出 `Activity snapshot root must be an absolute path`。另用 Linux 绝对路径单独验证选项解析通过，未修改原断言，未执行线上 E2E。
- 以上不覆盖生产 TLS、代理、真实账号、已有 MySQL 数据迁移、生产反向代理、服务端部署、Windows 真机权限和性能。未触碰服务端已有数据库、运维回滚构建、用户配置或现场凭据。

## Rust 适配器的等价检查

在仓库根目录设好 `NEKO_SERVICE_SRC`、`NEKO_MARIA_PREFIX`，未改动默认 Cargo 输出路径时可运行以下命令。

```sh
cargo build --locked --manifest-path native/desktop/Cargo.toml -p neko-core --example live
node scripts/integration/run.mjs -- native/desktop/target/debug/examples/live
```

[联调驱动](../../native/desktop/core/examples/live.rs)只接收父进程的合成身份，限制目标为明确的 `127.0.0.1` 端口。未设置时不能运行。原生 HTTP 客户端和 Node 比较客户端分别使用新库和新文件目录。2026 年 12 月 24 日 UTC，Rust 适配器封装前与拆分后各跑一次，观察到每轮三次匹配验证、一次冲突拒绝、一次未绑定验证、一次登录换钥及注销、两次上报、一次保护图、一次随后无图上报和一次明确退出。接管 0 次。

两次各有八项存储断言通过，覆盖配对、冲突历史未变、原未绑定设备未被接管、上报记录、状态中无明文密钥、无图更新仍保留保护图、退出仅影响对应会话和无诊断。每轮结束删除临时库。没有生产账号或生产网络，不能据此推定部署中的版本和留存情况。
