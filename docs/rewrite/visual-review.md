# 打开窗台，先看有没有分享截图

**独立复核结论**　保留这版 Web 候选。小窗把“屏幕截图”、上次确认和“暂停分享”放在同一个视野内。最值得保留的改动是让回执和授权分开。撤回截图后，历史里的“保护图已保存”仍然成立。暂停、到期以及验证失效都需要明确写出停发原因，不能让用户靠猫的表情猜测。

本页是对实际渲染和键盘操作的评审，未做用户访谈。图中只有[脱敏夹具](../../tests/next/fixture.ts)与合成画面。使用本地打包的 Web 资源，浏览器路由只允许三个静态文件，没有访问真实服务、采集桌面或发送数据。部署端未结问题检查未完成。

## 当前版本

| 日间 · 520 × 716 | 夜间 · 同一设备、同一回执 |
| --- | --- |
| ![分享设备与标题，截图关闭](evidence/window/read-current-light.png) | ![夜间的同一分享状态](evidence/window/read-current-dark.png) |

两张原图都能读到“允许 2 项”和“屏幕截图　关闭”。新蓝灰色在原图里可直接取样。两张图各有 10,261 个像素精确命中相应的主操作色。按[色值测试](../../tests/next/colors.test.ts)的相对亮度公式复算如下。比值用于纯色对，不能替代对中文细笔画或真实显示器的检查。

| 外观 | 背景 · 正文 · 主操作 | 正文与背景 | 按钮文字与按钮 | 焦点线与背景 |
| --- | --- | ---: | ---: | ---: |
| 日间 | `#FBFBFD` · `#20283C` · `#2F5EBC` | 14.21∶1 | 6.09∶1 | 7.83∶1 |
| 夜间 | `#191D26` · `#F2F4FA` · `#A9C6FF` | 15.34∶1 | 8.01∶1 | 10.65∶1 |

**旧版与新版，1280 × 840。** 两个版本的渲染器、数据和状态不同，下面只比较完成任务需要看哪里。不以旧图的像素约束新版。[旧版复核记录](visual-linux.md)和旧参考图均保留。

| 旧版 `8334925` | Web 候选 |
| --- | --- |
| ![旧版仪表盘有运行、等待上报和自动捕获等分散指示](../../tests/visual/baselines/linux/dashboard-light.png) | ![新版左侧核对权限，右侧看每次确认](evidence/window/read-current-light-1280.png) |

- 旧图同时出现“运行中”“等待上报”和“自动捕获”，单凭这三处不能判断上次送达了什么。新版左列给当前允许项，右列写出具体记录的“截图关闭”。一键暂停后再次分享需要重新核对。
- 初版右列每一行都在强调“已确认”。现在普通记录把发送与收到确认并排写，异常时才将结果置于行首。小窗仍从一条回执进入记录。
- 看不到商标和产品名时，窗沿、猫耳、天色与雨幕仍能辨认这扇窗。装饰开始妨碍操作的界限很具体，短窗同时容不下曲线、警告和三行授权时，曲线应让位。用户还可以读到瞬时读数和单位。

## 从授权到撤回

### 试算回来，实际允许了什么

在 344 × 401 的小窗口里，试算里的勾选与实际授权可以不同。原先滚到名单后，真正的截图开关会移出视口，只剩下“确认并开始”。现在按钮旁始终显示实际项目、排除数量和停止时间。清空名单时会单独说明。基础项关闭后，标题和截图也会取消，风险说明仍保持可读。

| 同一设备与操作 | 改动前 | 复查后 |
| --- | --- | --- |
| 默认未授权 | ![未勾选时风险文字很淡](evidence/window/before-fix/consent-default-light.png) | ![减淡未启用的控件，保留文字对比度](evidence/window/consent-default-light.png) |
| 小窗口用空格允许截图 | ![只看到确认按钮](evidence/window/before-fix/choose-screen-focus-light-344.png) | ![按钮旁写明状态和截图，无排除项，持续至暂停或退出](evidence/window/choose-screen-focus-light-344.png) |

[交互复查](../../tests/next/consent.mjs)覆盖 320、344、520 和 930 像素宽的窗口。先选截图，在试算里反过来只选标题，加入一个合成应用并返回。实际授权仍保留截图。再切换 15 分钟、取消基础项、重新只选标题，检查发出的范围、截止时间和试算采用的名单。屏幕阅读器可从按钮说明读取同一份摘要。

静态图片比对时，将读数的墙钟和单调时钟都固定在合成快照时刻，避免机器调度改变趋势线横坐标。逐像素阈值仍为零。综合交互、过期、回拨、窗口和性能走查使用独立的时钟路径。

### 勾选与单项撤回

| 第一次核对 | 勾选设备和截图 |
| --- | --- |
| ![三项均未选，确认并开始禁用](evidence/window/consent-default-light.png) | ![只选设备和主屏保护图，标题仍未选](evidence/window/consent-selected-light.png) |

选择只改变草稿。这里仍没有发出开始命令。[隐私试算](evidence/window/trial-example-light.png)用合成桌面并排显示可发送内容。即使是 16 × 10 的保护图，也可能泄露配色和布局。排除规则只看前台程序，不能保护其他并排窗口。[深色撤回页](evidence/window/withdraw-choice-dark.png)写清了撤回单项和全部停发的区别。

下面两组均在 344 × 401 操作。第一组从已配对、未分享开始，用 Ctrl + Enter 核对，Tab 移到设备、截图，分别按空格。另一张为断网时启用系统强制颜色，打开窗口后按一次 Tab。

| 截图选择的焦点与范围说明 | 强制颜色下的重试焦点 |
| --- | --- |
| ![截图勾选框带焦点框，文本说明主屏和风险](evidence/window/choose-screen-focus-light-344.png) | ![强制颜色去掉插画，键盘焦点停在现在重试](evidence/window/retry-contrast-light-344.png) |

第二组从允许标题和保护图开始。Tab 到“查看与撤回”，Enter 打开页面，再用 Tab 到截图对应的“撤回”。滚动后焦点框连同“只允许主屏 16 × 10 保护图”可见。按 Enter 后该行变为“关闭”，底部有操作结果。

| 撤回前 | 只撤回截图后 |
| --- | --- |
| ![键盘选中屏幕截图对应的撤回按钮](evidence/window/withdraw-screen-focus-light-344.png) | ![截图关闭，标题仍可撤回](evidence/window/withdraw-screen-done-light-344.png) |

| 单撤截图后按 Esc 返回 | 从同一起点按 Ctrl + . 暂停全部 |
| --- | --- |
| ![分享仍在继续，截图关闭，标题允许](evidence/window/review-remaining-light-344.png) | ![已暂停，三项均关闭，历史确认仍保留](evidence/window/pause-by-key-light-344.png) |

左图的夹具仍是 `confirmed`，`scope.title=true`、`scope.screen=false`。右图进入 `paused`，按 Ctrl + Enter 后三项核对框都未选中，“确认并开始”禁用。两图底部仍有上次确认时间和“保护图已保存”。这条记录只能说明过去，不能用来推断现在还在发图。若只扫底部仍可能误读，应保留上面的明确授权行。

## 断网、重连和分项失败

| 中断 · 360 × 440 | 同一窗口按 Tab、Enter 重试 |
| --- | --- |
| ![显示最后确认时间及本次未知](evidence/window/service-unreachable-light-360.png) | ![恢复后确认了设备状态，截图重连跳过](evidence/window/reconnect-safely-light-360.png) |

左图把 14:32:08 的旧确认标为过期，同时写“本次结果未知”。右图的新确认时间是 14:35:20，授权行仍是“仅 16 × 10 色块”，这一笔回执明确写“截图重连跳过”。夹具中新记录的标题和截图均标为 `retry`，上一条仍为 `unknown`。这里只验证呈现与命令，不能由此推断真实网络的去重、队列或服务端保存行为。

| 夜间断网 | 跨日回执 · 360 × 581 |
| --- | --- |
| ![夜间保留重试时间、最后确认和未知结果](evidence/window/service-unreachable-dark.png) | ![跨日确认包含日期，未知结果独占第二行](evidence/window/overnight-light-581.png) |

[手动暂停](evidence/window/stopped-light.png)和[到时停发](evidence/window/time-ended-light.png)都要求核对分享范围。[验证已失效](evidence/window/authorization-rejected-light.png)引导处理配对。三种状态都显示“全部关闭”，不能用“正在重试”概括。

下图同一笔记录既有状态确认又有图像报错。对照[服务端的写入顺序](receipt-contract.md)发现，[初版](evidence/window/image-not-saved-dark-1040.png)暗示图片没有保存，超出了回执可以证明的范围。现在右侧明确标注“保护图可能已保留”，底部标记“保护图处理异常”。

![宽窗夜间显示状态送达、图像处理异常及上一笔记录](evidence/window/image-error-dark-1040.png)

| 新一轮授权 | 预检未通过 | 低频率提示 |
| --- | --- | --- |
| ![准备发送且上轮确认仍可查](evidence/window/prior-ack-light.png) | ![预检时中断明确尚未发送状态](evidence/window/no-delivery-dark.png) | ![开始之前说明五分钟间隔可能导致网页短暂离线](evidence/window/slow-consent-light.png) |

## 两轮前后原图

以下是历史阶段，不作为当前预期值。每对采用同一份夹具、浅色、相同尺寸、1 倍缩放和减少动态效果。来自连续三次 `pass1`、`pass2`、`pass3` 的 PNG 和同期 `geometry.json`。每轮左侧是修正前，右侧是复拍。数字为原尺寸四通道中至少一个通道不同的像素数。

### 第一轮，恢复暂停键和最后确认

| 初次运行 | 第一次复拍 |
| --- | --- |
| ![长设备名导致底部操作超窗](evidence/window/pass1/long-name.png) | ![设备名省略后暂停键可见，长地址仍挤掉截图行](evidence/window/pass2/long-name.png) |
| ![断网时底部没有上次确认](evidence/window/pass1/service-unreachable.png) | ![紧凑布局显示过期和未知结果](evidence/window/pass2/service-unreachable.png) |

- 超长设备名，360 × 440，差异 51,040 像素。页面滚动宽度从 1,523 收到 360，底部操作右缘从约 1,523 回到 360。现在能暂停，但长地址占了四行，仍无法直接回答截图是否开启。
- 断网，同尺寸，差异 38,612 像素。保留 CPU 和内存数字，缩小头部和空隙。内容区额外滚动高度从 28 降到 0，旧确认和未知结果都可见。

### 第二轮，先回答截图是否开启

| 第一次复拍 | 第二次复拍 |
| --- | --- |
| ![四行地址占用了分享范围的位置](evidence/window/pass2/long-name.png) | ![把截图移到前面，地址下半部仍需滚动](evidence/window/pass3/long-name.png) |
| ![旧版警告和趋势图把截图行挤出视口](evidence/window/pass2/conflicting-application.png) | ![保留数字和警告，截图行可见](evidence/window/pass3/conflicting-application.png) |

- 长地址，360 × 440，差异 12,521 像素。截图行移到最前。“关闭”可见，但内容区仍多出 36 像素。后续改成可展开的地址，[当前折叠态](evidence/window/long-name-light-360.png)无额外滚动，较第二次复拍再变动 3,706 像素。
- 旧版仍配置自启，400 × 600，差异 15,523 像素。移除该尺寸警告下的曲线，保留数值，内容区额外滚动高度从 46 降到 0。“当前没有分享任何数据”的表述仍然太宽，下节单独验证运行中的旧代理。

### 独立复查后的修正

| 发现问题 · 344 × 401 | 同场景修正后 |
| --- | --- |
| ![旧代理仍在运行却声称只在本机，主键连接服务](evidence/window/before-fix/check-running-agent.png) | ![本版本未分享，旧代理仍运行，主键检查旧版](evidence/window/check-running-agent-light-344.png) |
| ![展开地址后收起键被底部回执遮挡](evidence/window/before-fix/expand-address.png) | ![完整地址与收起键同时可见](evidence/window/expand-address-light-344.png) |
| ![暂停提示挤掉标题行的底部](evidence/window/before-fix/pause-by-key.png) | ![暂停时三行全部可见](evidence/window/pause-by-key-light-344.png) |

- 在 `old` 场景设 `previous=running`。旧版是独立进程，原先“只在本机”和点击后“旧版或活动代理仍在运行”互相冲突。现在首页只承诺本版本未分享，主键是“检查旧版”。含头部收紧共变动 33,176 像素。
- 展开完整地址后，焦点所在按钮下沿从 329 回到 313，内容区下沿为 316。Enter 收起后下沿为 306。差异 27,052 像素集中在可滚动内容区。
- 原来的暂停提示占了 42 像素，标题行下沿在 279，内容区下沿只有 274。曾试过把提示压到 32 像素，三行读全了，按钮却仍会在光标下移动。最终保留顶部“已暂停／不会自动恢复分享”和已有的读屏状态通知，拿掉底部重复提示。内容区下沿回到 316，地址也能读全。差异 26,040 像素。

### 相邻高度的回归

| 360 × 421 · 原来 | 360 × 421 · 当前 |
| --- | --- |
| ![刚超过短窗断点，底部提示挤掉标题行](evidence/window/before-fix/pause-at-breakpoint.png) | ![暂停状态写在原位置，标题和服务地址都能读全](evidence/window/pause-by-key-light-421.png) |

360 × 420 通过后把高度增加 1 像素，反而裁掉了标题行底部的 9.28 像素。上图两帧相差 30,714 像素。为避免按单个断点修补，逐个检查了 401 至 700 的整数高度，窗口宽度取 344、360 和 520。下表是调整前后实际测量的范围。三种宽度处于同一组异常高度，行框超出滚动区就记为不完整。

| 场景 | 调整前 `e2ee054` 三行中至少一行不完整的高度 | 当前 |
| --- | --- | --- |
| 旧代理运行中 | 421–429 | 无 |
| 已暂停 | 421–430、541–542、580–593、601–633、686–700 | 无 |

另走完“验证已失效 → 处理配对 → 移除本机配对”，保留[带有成功提示的原图](evidence/window/unpair-confirmed-light-421.png)。这里仍需要一次明确确认。短窗在提示出现时压缩留白，部分高度暂时隐藏曲线，数字与授权都保留。暂停操作无需这个处理。

## 复核与重跑

**回执复核**　针对旧存档的 26 项中有 19 项发生变化，逐图复核了截图行顺序、分辨率、授权说明、固定暂停、试算与确认时间。保留[此前的跨日图](evidence/window/before-fix/overnight-light-581.png)和图像失败旧图作为历史对照。补三项关键意图后，独立复拍 29 张当前图，像素和原始 PNG 字节均一致。另核对 11 组历史变化。

**布局复核**　此前的 1800 组告知布局和 900 组暂停前后比较均通过。暂停时两枚按钮、回执和曲线没有位移或尺寸变化。三行授权距离可视边界的最小余量分别为旧版警告 2.86、移除配对 4.72、暂停 9.19 像素。

在仓库根目录安装锁定依赖后，使用与采集时相同的环境重跑。采集环境是 Debian 13、Node 24.22.3 和无头 Chromium 156.0.8078.79。中文使用 Noto Sans CJK SC。候选存档使用 `zh-CN`、亚洲上海时区、1 倍设备缩放和减少动态效果。若 Chromium 路径不同，可设置 `CHROMIUM`。

```sh
node scripts/next.mjs web
node scripts/visual-review/check.mjs
node scripts/visual-review/check-permission-rows.mjs
```

- [逐图检查](../../scripts/visual-review/check.mjs)沿用[用户意图清单](../../tests/next/intents.json)和[离线浏览器夹具](../../tests/next/browser.mjs)。每次在 `dist/visual-review/run-*` 生成候选图与 `review.json`。历史组只量化设计变更。当前组在相同画布里逐像素比较 RGBA，尺寸不同或任一像素不同均失败，报告给出变化像素数和含端点的边界。没有遮罩、放宽阈值或批量更新选项。
- [连续高度检查](../../scripts/visual-review/check-permission-rows.mjs)固定浏览器时钟，防止提示在扫描中自行消失。真实走完夹具的操作，依次检查 1,800 组旧版警告和移除配对提示，并比较 900 组暂停前后的回执、两枚按钮与两张曲线的坐标、尺寸。它同时检查三行授权、状态文字、告知、地址截断和横向溢出。
- 另外在 520 × 716 的正常夹具连续注入 24 个相隔 5 秒的读数，CPU 在 0% 和 100% 间交替，已用内存在 4 和 16 GiB 间交替。两张曲线、截图行、主按钮和回执的边界未移动。这里只测布局稳定性，不测帧率或长期资源消耗。
- [完整视觉套件](../../tests/next/visual.mjs)还检查缩放、强制颜色和语义。独立基准只保存选定的原图，未改旧版 Linux、Windows 参考图。不同字体或引擎也会产生像素差异，须先查看实际图再判断原因。尚未验证真实 Windows 缩放、屏幕阅读器的听感或服务端行为。

## 配对之前与异常之后

|设备密钥|账号交换|可能已送达|夜间停发|
|---|---|---|---|
|![设备密钥](evidence/window/connection-key-light.png)|![账号交换](evidence/window/connection-login-light.png)|![设备警告](evidence/window/binding-change-light.png)|![深色设备警告](evidence/window/binding-change-dark.png)|

- 账号配对先交代发送的字段，验证后仍需单独确认范围。超过边界的地址、用户名、密钥和程序名不能取前缀提交。特地在一个完整、可解析的 255 字符地址后再粘贴域名后缀，断言不会派发配对。多行粘贴拒绝后必须重新输入，防止意外使用旧地址。
- [没有送达证据](evidence/window/authorization-rejected-light.png)和可能已经收到内容的停发提示分开。[旧版本仍可能运行](evidence/window/old-light-344.png)时，文案限定在本版本。移除保存密钥遇到存储错误时，停发并说明磁盘记录可能还在，引导检查目录和重试，不能以成功状态或普通授权过期覆盖。
- 复拍 111 个场景，自动无障碍扫描 62 次。另以合成桥模拟持久化失败与过长输入，并从独立新配置启动真实 Electron 进行回环冒烟。原生窗口复测在[同一套用户任务](rust-window.md)下另行执行。

## 旧偏好交接中的两次点击

|首次测量|修订后|确认内容|
|---|---|---|
|![第一轮预览入口在页脚](evidence/window/before-fix/migration-light.png)|![第二轮入口跟随旧设置说明](evidence/window/migration-light.png)|![当前值和导入结果分栏显示](evidence/window/migration-preview-light.png)|

第一轮把“预览导入偏好”放在底部。进入核对页后，同一位置会出现“确认导入”或“不再提示”。重复单击有可能提交原本只想查看的改动。第二轮将预览入口放在旧设置说明内。小窗实测检查了原点击点与新按钮的位置，重放第二次点击并断言没有 `migrate` 命令。确认页上方列出本机和导入后的三个结果，未改变的值直接标为“不变”。对非主文件来源额外要求核对，超出 64 项时不提供导入。

|Rust 原生，展开名单|Rust 原生，历史备份|Web，历史备份|
|---|---|---|
|![展开两个新增应用](evidence/native/import-expanded.png)|![备份的额外核对](evidence/native/import-backup.png)|![辅助技术可读的勾选](evidence/window/migration-other-dark.png)|

[最小窗](evidence/native/import-short.png)使用同一滚动区。程序名只有手动展开才可见。返回、重新读取和收起窗口均不会继承上一轮勾选。页面使用合成名称，主备切换、同长度修改与重放拒绝见[迁移验证](rust-store.md)。

### 备份来源与小窗

|调整前|调整后|原生重新核对|
|---|---|---|
|![原表格遮住名单入口](evidence/window/before-fix/migration-other-dark-344.png)|![紧凑行距下整行入口可见](evidence/window/migration-other-dark-344.png)|![原生窗口的备份提醒和独立取消按钮](evidence/native/review-other-backup.png)|

344 × 401 下，首版 Web 名单入口下沿为 392.8，超过正文下沿 336。缩短警示、调小表头与数值行间距后下沿为 306.1。原生窗口同步减小短窗表格的行高。此前跳过后重新打开，两个“返回”共用标识，真实光栅测试报告控件冲突。修订后取消按钮单独命名，新增回归对主设置、备份及历史备份检查完整命中区。

## 采样已经停了，曲线还在走吗

|停更一分钟，`1307d03`|同一输入，修复后|
|---|---|
|![旧值已过期但仍有实心端点](evidence/window/before-fix/data-stale-light.png)|![曲线与端点一同过期](evidence/window/data-stale-light.png)|

本机采样与服务确认各有自己的时限。5 秒采样按实际时间定位，超过 15 秒、最后读数晚于快照或系统时钟回拨时，屏幕和可访问树不再提供旧的当前值。恢复后从最近一次时间顺序正常的区间绘制，只保留 5 分钟以内的读数。CPU 本次缺测就让线在该处断开。后台没有添加绘图定时器。

Rust [常规窗](evidence/native/stale.png)与[最小窗](evidence/native/stale-small.png)另用跨天序列检查。小窗把日期与时刻分行，给数值留出空间。另验收了浏览器时钟回退且宿主重复旧状态的场景，以及原生辅助功能树不再朗读两条旧摘要。

## 隐私试算的键盘路径

|[原试算](evidence/window/before-fix/trial-example-light.png)|[可点击窗口](evidence/window/trial-example-light.png)|
|---|---|
|![旧示例](evidence/window/before-fix/trial-example-light.png)|![切换前台程序，查看实际色块](evidence/window/trial-example-light.png)|

最小和矮宽窗口遇到的风险相同。焦点在便笺时，直接用键盘切换，原图、试算结果和应用身份都应该在滚动区内。[344 × 401](evidence/window/trial-focus-344.png) 与 [610 × 401](evidence/window/trial-focus-610.png) 各留一帧，覆盖两种排版。两种窗口都另有不依赖图片的可见性检查和独立的[规则回归](privacy-trial.md)。

首次比对在 344 宽捕获到 28 个圆角像素不一致。[同版 Chromium 的重复试验](https://github.com/Neko-NF/Neko-Status-Desktop/actions/runs/51689835992)中，两种宽度在默认渲染下各跑 10 次，分别出现 6∶4 和 8∶2 的两种图，每次立刻再截一张也没有消除差异。关闭局部重绘后，两种宽度各自的 10 张图完全一致。只在逐像素工具使用整帧绘制，应用、综合交互和无障碍走查保持默认行为。[重新核对](https://github.com/Neko-NF/Neko-Status-Desktop/actions/runs/51690134292)时两次运行各通过 36 张当前帧和 16 组历史比较，像素阈值为零。
