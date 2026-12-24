# Neko 下一代桌面端 · 工作记录

唯一进度入口。工作分支 `work/neko-next`，从干净的 `origin/main` / `v1.5.0-beta.3` / `83349259253ccdaaab290e7cbca887b918c30f71` 创建。未推送、未发布。回退可在独立目录执行 `git worktree add --detach ../neko-baseline 8334925`，避免覆盖本地改动。旧版仅供对照，历史目录 `_archive_electron_v1` 不参与运行。

## 2026-12-24 UTC · 入口核查

- 部署端未结问题检查未完成。此工作区没有已授权的部署服务器本机访问，未执行 `npm run diagnostics:issues -- list`。纳入、延期、无关的 ID 均未知，未标记解决。取得部署端本机访问后先执行该只读命令，分类补充回归，实际部署及回归前保持开放。
- 仅见远端 main。GitHub Actions 该 SHA 的 push 记录中 CI、Release 成功，Sync Personal Repository 两次失败。未触发同步。
- Debian 13 x64，Node 24.22.3、npm 11.19.1。CI 指定 Node 22。当前无 Windows 交互桌面、Rust stable MSVC 或生产凭据。Git HTTPS 可读。仅使用隔离配置、本地服务与合成内容。
- 根规则要求诊断贡献门禁。schema 和同意策略均为 v1。保持默认关闭，无新增采集类别。开始基线检查及相互独立的设计探索。

下一步在同一 SHA 核验 `npm ci`、`npm run verify`、`npm run test:smoke`、`npm run test:visual`、`npm run build:zip`，区分平台差异。恢复工作先核对 `git status -sb`、`git log -5 --oneline` 和实际文件。

## 基线实测与探索

[基线、清单与复现](rewrite/baseline.md) · [官方参考与取舍](rewrite/research.md) · [方向 C](explorations/lease/concept.md)

- 代理 npm 安装与原版 npm verify、Xvfb 冒烟通过。3,011 条视觉断言含 52 个仅缺 Linux 基准的失败。未修改 Windows 金图。原生 ZIP 命令不支持本机组合，MinGW 代理加 electron-builder 的对照 ZIP 通过压缩完整性检查。
- 原代理在 Windows 目标通过编译，隔离 Wine 10 执行测试为 54 通过、SSE 取消失败 1 项、已有真实通知手工项 1 项。严格 Clippy 有 1 个过时切片写法。Wine 不能替代 Windows。验证手段限于合成材料与环回地址。
- 独立 A 与 B 已先写概念再调研，C 的定时分享草图实测日常、离线、到期、重新授权与暂停。下一步对照两条完整路径，先写隐私与取消的失败断言。切换前维持原始默认构建。

## 产品选择与第一批安全修复

- [产品决定](rewrite/product.md) · [能力与实验排查](rewrite/capability-audit.md) · [独立评审](rewrite/independent-review.md)。A、B 两套可操作原型在 `6bfcc4b`，C 为 `94bd60f`。两套 verify.py 在独立目录复跑均通过，评审另找出竞态、授权与焦点反例，正式链路增加回归。
- 原版先以 `d88ddb8` 复现 13 项失败，`1aec184` 修复过滤失败、暂停后重启、旧采集和响应。13 项与新增 3 项真实环回 HTTP 回归均通过。旧隐身设置改为保留保护，非法偏好停止截图。原来「启动一律关闭保护」的断言改为防止重启扩大分享。依赖旧 UI 的更新、诊断与代理仍只用于回退。
- 下一步先锁定类型、运输字段与脱敏夹具，在独立新入口完成全链路，跑 `npm run test:next`。在新前端通过检查后再推进 Windows Rust 候选，默认构建不切换。
