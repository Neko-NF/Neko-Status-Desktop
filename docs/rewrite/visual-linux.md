# Linux 旧版视觉证据复核

**最终参考**　[Linux 原始 PNG](../../tests/visual/baselines/linux) 来自隔离的 `8334925` 渲染器。修复夹具后，逐对复核了全部 52 张图，最大差异为 0.0928%。[原图和对照图散列](evidence/legacy-linux/reviewed.json) 已纳入自动检查。该组图只用于旧版回退路径，未约束新版界面设计。[Windows 参考](../../tests/visual/baselines/win32) 未改动。部署端未结问题检查未完成。

**历史问题**　先前的两轮只有 50 对通过，分享长列表的浅色与深色都发生了服务状态切换，差异超过 6%。以下保留失败证据和修正过程。旧夹具的两轮结果没有用作参考图。

## 范围

- A 取自 `8334925`（`v1.5.0-beta.3`）首次 Linux 合成图，B 取自采用 `ecd4215` 内容区校验的 `rewrite-v2` 复测。两轮的活动页面、测试 preload 与像素判定相同。两轮均使用测试账号、模拟 IPC 和窗口内部合成帧，未连接生产服务、采集真实桌面或上传截图。
- 同一 Debian 13 环境，Node 24.22.3、Electron 40.8.0、Xvfb 2560×1600、96 DPI，关闭 GPU 并固定设备缩放因子为 1。52 对均为 1280×840。原版执行 3,011 项断言，复测 3,024 项，各有 52 项仅因缺失 `baselines/linux` 失败。下方是另行比对的结果。原版测试记录见[基线](baseline.md)。
- [只读比对工具](../../scripts/visual-proof/compare.cjs) 依据 Windows 参考文件名核对场景全集，使用 Electron `nativeImage.toBitmap()` 解码 Linux 原图。每像素四通道中最大绝对差值超过 24 才计入，单图不超过 1% 即最多 10,752 个像素。无缩放、遮罩、区域豁免或阈值修改。Windows 图片仅供核查场景意图。
- [逐图证据](evidence/legacy-linux/pairs.json) 保留原始 PNG 的 SHA-256、任意差异像素 `any`、超过通道阈值的像素 `changed`、含端点的边界 `[x0, y0, x1, y1]`、比例和判定。17 对的 `changed` 为零，其中 1 对的 PNG 完全相同。

## 看到了什么

全部 52 对按场景检查了深浅配对缩图，并回看了有差异的局部原图。下表的两列数字为各主题的 `changed`，每组首行链接到该组的合成图。组内从上至下按表格顺序，左至右依次为浅色 A、浅色 B、深色 A、深色 B。JPEG 仅便于查看，比较始终使用原始 PNG。

| 场景 | 浅色 | 深色 |
| --- | ---: | ---: |
| [`dashboard`](evidence/legacy-linux/pages.jpg) | 789 | 395 |
| `console` | 220 | 97 |
| `device-status` | 60 | 48 |
| `screenshot` | 0 | 52 |
| `services` | 0 | 0 |
| `activity` | 60 | 52 |
| [`stream`](evidence/legacy-linux/more.jpg) | 0 | 60 |
| `update` | 52 | 60 |
| `settings` | 0 | 60 |
| `about` | 60 | 60 |
| `announcement` | 60 | 60 |
| `ui-lab` | 52 | 52 |
| [`activity-healthy`](evidence/legacy-linux/health.jpg) | 0 | 0 |
| `activity-error` | 0 | 44 |
| `activity-long` | 0 | 0 |
| `activity-share-long` | 72,258 | 73,111 |
| `activity-people-long` | 0 | 52 |
| [`announcement-cold`](evidence/legacy-linux/notices.jpg) | 60 | 56 |
| `announcement-empty` | 60 | 52 |
| `announcement-error` | 0 | 0 |
| `announcement-long` | 0 | 0 |
| `announcement-delete` | 0 | 0 |
| [`quiet-dashboard`](evidence/legacy-linux/quiet.jpg) | 684 | 503 |
| `quiet-activity-share` | 60 | 52 |
| `quiet-settings` | 52 | 48 |
| `quiet-ui-lab` | 52 | 52 |

- 27 对的超阈值区域仅落在设备名称前的呼吸指示点，最多 60 个像素。另 6 对涉及控制台初始化时刻、仪表盘或简洁布局图表的实时时标。复核图表坐标、文本位置和布局相同。通过组的最大变化为 `dashboard-light` 的 789 个像素，即 0.0734%。
- 两张 `activity-share-long` 在 A 为绿色「运行正常」，B 为红色「需要处理」，多出修复操作并向下推移控件。浅色变化 6.7204%，深色 6.7998%。这是业务状态差异，不应当作绘制噪声。
- Windows 原参考中，标准布局的长关注列表、长分享列表、长用户列表均为红色错误卡，简洁布局的长分享为绿色正常卡。A 的标准布局三项依次为红、绿、绿，B 为红、红、绿。即使两轮 Linux 用户列表吻合，也仍需确认该场景对应的服务状态。深色交互测试会保留此前选中的「关注者与黑名单」页签，浅色独立窗口初始为接收提醒页签。

## 复现状态差异

`tests/visual/visual-preload.js` 原有的 `setScenario` 每次切换场景都会将 `activityRevision` 清零。页面的 `applyActivitySnapshot` 会忽略修订号小于或等于已接收版本的响应。显式的 `AGENT_MISSING` 会立即进入需要处理状态。切至下一个场景后，第一条健康响应可能仍被当作旧响应丢弃。页面路由和定时轮询均可能引发额外读取。

[最小重演](../../scripts/visual-proof/replay.cjs) 在 Node VM 里载入当时的实际测试 preload 和活动页面，仅挂载状态卡。相同场景多读取一次，结果即可从红变绿。此实验确认了触发条件，但没有记录两轮历史截图时的精确轮询序列。

| 操作 | 返回值或修订号 | 卡片状态 |
| --- | --- | --- |
| 健康 | 1 | `healthy` |
| 明确错误 | AGENT_MISSING | `needs_action` |
| 关注长列表 | 1 | `needs_action` |
| 分享长列表 | 1 | `needs_action` |
| 不切换场景，再读一次 | 2 | `healthy` |

## 夹具修正

- 在同一窗口内保持修订号单调增长。本地代理故障和列表长度由两个独立条件控制。正常重演中，错误后的两张快照依次返回 3、4，均显示正常。开启模拟故障时再读仍为 `needs_action`。保留 Windows 参考中的标准长列表故障、简洁布局正常分享，以及两个窗口各自选中的标签。
- 等待先前的公告通知队列自然排空，再检查活动页，不隐藏通知。每个关键场景增加服务状态、已选标签与可见面板、四个列表数量的断言。共新增 36 项。
- 第一次复跑，三处断言在旧行退场期间读到额外行。用 `8334925` 的页面定向检查，切至用户面板后，隐藏分享面板的旧行仍处于 `running`，动画时间为 0。该次额外等待 317 毫秒才移除。改为等待真实 DOM 中不再存在 `data-activity-leaving="true"` 后再计数，沿用 15 秒上限，超时仍会失败。

## 原版复拍与逐项审核

从 Git 导出 `8334925`，逐字节核对其中 82 个文件，包括渲染器、共享模块、资源、清单和原测试入口。仅替换两个测试文件，内容来自 `47ad640`。分别在该隔离目录和开发分支运行修正后的夹具。两次均完成 3,060 项断言，其中 3,008 项通过，余下 52 项提示缺少 Linux 参考图。

同一份 `8334925` 页面在[修正夹具前后的直接对照](evidence/legacy-linux/fixture-deltas.json)中，4 项超过 1%。浅、深色长分享分别为 6.7204%、6.7998%，长用户列表分别为 8.2846%、7.9330%。这四张均由错误场景后偶发恢复的绿色正常卡，变为明确模拟故障的红色卡，与 Windows 参考中的服务状态相符。其余 48 项均在原阈值内。

人工逐对复核了新旧渲染器的 52 组截图。24 对没有像素超过通道阈值，22 对仅设备名旁的状态指示点有变化，其余 6 对包含时钟或图表时标变化。最大变化为仪表盘浅色的 998 个像素。下表记录的是此次复核的变化像素数，和上方历史失败现场分开统计。[修正后的活动页](evidence/legacy-linux/health-fixed.jpg) 按下表的五个关键状态从上到下排列，每行从左至右依次为原版浅色、开发版浅色、原版深色、开发版深色。

| 场景 | 浅色 | 深色 | 人工核对结果 |
| --- | ---: | ---: | --- |
| `dashboard` | 998 | 968 | 图表、快捷开关和最近事件一致，时轴有变化 |
| `console` | 93 | 142 | 四条初始化日志和命令输入框位置一致，启动时刻有变化 |
| `device-status` | 76 | 0 | 电池为 78%，指标和历史表格未移位 |
| `screenshot` | 60 | 60 | 合成截图为空，占位与右侧历史栏均可见 |
| `services` | 0 | 0 | 服务状态行、自动化与启动项两栏对齐 |
| `activity` | 0 | 52 | 服务正常，初始接收面板与开关一致 |
| `stream` | 0 | 60 | 未连接占位、连接操作及服务器设置可见 |
| `update` | 88 | 0 | 夹具版本、更新渠道和发布记录位置相同 |
| `settings` | 0 | 0 | 账号、双列设置和主题色选项一致 |
| `about` | 52 | 60 | 品牌图、版本与技术栈分栏一致 |
| `announcement` | 60 | 60 | 列表、选中公告、详情与搜索区一致 |
| `ui-lab` | 0 | 60 | 预览壳、指标和三条曲线一致 |
| `activity-healthy` | 56 | 60 | 绿色正常卡。浅色为接收面板，深色保留用户面板 |
| `activity-error` | 52 | 60 | 红色故障卡与修复操作可见，先前的公告提示已退出 |
| `activity-long` | 0 | 60 | 红色故障卡，12 项关注、9 项关注者 |
| `activity-share-long` | 0 | 0 | 红色故障卡，分享标签选中，24 项应用 |
| `activity-people-long` | 40 | 0 | 红色故障卡，18 项关注者和 14 项黑名单 |
| `announcement-cold` | 60 | 0 | 首次读取后可见列表与详情，未覆盖加载动画 |
| `announcement-empty` | 0 | 0 | 列表与详情均为空，布局保留 |
| `announcement-error` | 0 | 0 | 离线失败提示、重试操作和空详情可见 |
| `announcement-long` | 0 | 0 | 长标题换行、详情可见，上一条错误通知仍在屏幕顶端 |
| `announcement-delete` | 0 | 0 | 遮罩、居中的删除确认与取消操作可见 |
| `quiet-dashboard` | 413 | 355 | 简洁布局取消网格，指标和快捷操作位置一致 |
| `quiet-activity-share` | 0 | 0 | 正常卡、分享面板与 24 项应用一致 |
| `quiet-settings` | 52 | 60 | 双列偏好设置与主题选项一致 |
| `quiet-ui-lab` | 60 | 52 | 简洁预览壳和曲线一致 |

另一次开发版重复测试中，`announcement-long-dark` 顶部的错误通知在渲染时已退出，变化 2,952 个像素（0.2746%），标题和详情一致。公告错误场景本身仍覆盖了通知，未遮盖或忽略这一区域。首次加载的合成帧已经显示内容，不能证明加载动画的视觉效果。

### 来源与防误更新

- 每个已审查文件从原版独立归档直接复制，仅去掉文件名中的 `.actual`。52 张共 18,531,447 字节，约 17.67 MiB。既有测试可以直接读取 PNG，发布包的 `build.files` 不包含测试目录。未使用批量更新命令。
- [复核清单](evidence/legacy-linux/reviewed.json) 中 `before` 为存档原版 PNG 的 SHA-256，`after` 为同夹具下的开发版 SHA-256。[完整性测试](../../scripts/visual-proof/references.test.cjs) 核对全量文件名、每张图尺寸和来源散列。旧版 Windows 目录的 Git 树仍为 `4418e42f97414d232d6e160d1679794ea0ba92bc`。
- Chromium 字体探针显示简体中文字形来自 Noto Sans CJK SC，正文西文来自 Noto Sans，按钮西文和控制台等宽字形分别使用 Liberation Sans 和 Liberation Mono。复测机安装了 Debian 13 的 `fonts-noto-cjk`、`fonts-noto-core`、`fonts-liberation`。其他发行版的字体、DPI 或光栅化差异需独立排查。

## 复核命令

从开发仓库根目录执行，先安装锁定的依赖并启动上文规格的独立 Xvfb。前两条命令分别校验来源和运行完整视觉门禁。最后一条仅用于比较两轮独立抓取，将 `FIRST`、`SECOND` 指向两个完整的 `*.actual.png` 归档目录。历史失败目录仅存在于本机，仓库提供摘要与缩图。

```sh
node --test scripts/visual-proof/*.test.cjs
npm run test:visual
node scripts/visual-proof/replay.cjs
node scripts/visual-proof/compare.cjs "$FIRST" "$SECOND" > /tmp/neko-visual-pairs.json
```

工具在缺图、意外尺寸、两次指向同一目录或任一场景超限时返回非零。对历史 A、B 复核会输出 52 项数据、2 项超限，退出码为 1。工具没有接受或写入基准的路径。

要复跑独立的原版渲染器，在临时目录中使用原提交的页面、共享 IPC、资源和入口。先保留原始夹具进行最小重演，再从指定提交导出两个测试文件。复核时两版本锁定的 Electron 40.8.0、Chart.js 4.5.1 和 Phosphor Web 2.1.2 完整性散列相同。

```sh
root=$PWD
old=$(mktemp -d)
git archive 83349259253ccdaaab290e7cbca887b918c30f71 -- \
  assets src/renderer src/shared package.json package-lock.json \
  tests/visual/visual-preload.js tests/visual/electron-visual-app.js \
  tests/visual/run-visual-tests.js | tar -x -C "$old"
ln -s "$root/node_modules" "$old/node_modules"
(cd "$old" && node "$root/scripts/visual-proof/replay.cjs")
fixture=47ad6401e21c7ebb4a9e420af4001550edc8e432
for file in visual-preload.js electron-visual-app.js
do
  git show "$fixture:tests/visual/$file" > "$old/tests/visual/$file"
done
(cd "$old" && npm run test:visual)
```

隔离目录不包含 Linux 参考文件。最后一条命令会以非零退出码保留全部合成帧。必须查看报告并确认失败只涉及 52 项缺失的 Linux 参考。若有其他错误，先单独处理，不能用两组截图的像素比较替代。原版档案位于 `$old/tests/visual/artifacts`。要重做表中开发版对照，在另一空目录重复同样步骤，导出源码时使用 `47ad640`，保留同一夹具和显示环境。
