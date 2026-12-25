# 窗台的颜色

这份评审给[产品方案](product.md)提供两套候选色。优先试 **雾蓝与杏日**。主窗的浅灰纸面只在边缘微微偏蓝，蓝色实心按钮指向下一步。暖杏色留给窗外的太阳，窗台上的猫靠明暗轮廓识别。深色模式改成夜空，面板和输入区仍有层次。另一套 **暖纸与暮霞** 用更接近纸张的暖灰、海军蓝和低饱和玫瑰色。两套都不以绿色或青绿色表达品牌、连接或成功。

这里只列建议值和可复核的计算。最终颜色、渲染及平台验收以[开发记录](../rewrite-progress.md)为准。未进行真人偏好测试。部署端未结问题检查未完成，无法据此判断是否有相关问题。

## 先看实际窗口

下表各项都成功读取了官方页面、图例或公开主题文件。观察对象有桌面原生应用、跨平台应用和系统规范，单张图片只代表所示版本和状态。外部图例和字体不随项目分发。

|来源|实际看到的处理|在窗台上的取舍|
|---|---|---|
|[Windows 应用颜色](https://learn.microsoft.com/en-us/windows/apps/design/signature-experiences/color) · [浅色图](https://learn.microsoft.com/en-us/windows/apps/design/signature-experiences/images/color_light_controls_940.png) · [深色图](https://learn.microsoft.com/en-us/windows/apps/design/signature-experiences/images/color_dark_controls_940.png)|按钮、输入焦点、已选复选框和滑块有色。浅色图的主按钮是深蓝白字，深色图改成亮蓝黑字。|按钮文字和填充成对换色。次要按钮、常规行和静态标题不抢主操作的蓝色。深色版不照搬偏青的示例蓝。|
|[Fluent 2](https://fluent2.microsoft.design/color)|把中性色、共享色和品牌色分工。明暗背景上的同一组色样会改变亮度和饱和度。图例以一个有色按钮强调优先级。|用中性色拉开层级。保留单一强调动作和必要告警，舍弃成排的彩色状态标。|
|[Apple HIG 颜色](https://developer.apple.com/tutorials/data/design/human-interface-guidelines/color.json) · [强调色选择器](https://developer.apple.com/tutorials/images/com.apple.HIG/colors-accent-colors-picker-multicolor@2x.png) · [正确示例](https://developer.apple.com/tutorials/images/com.apple.HIG/colors-liquid-glass-usage-correct@2x.png) · [反例](https://developer.apple.com/tutorials/images/com.apple.HIG/colors-liquid-glass-usage-incorrect@2x.png)|macOS 允许个人选择强调色。移动端图例只给确认按钮着色，反例把关闭和分享也涂蓝。浅色、深色和两种增强对比的备忘录图例中，金色按钮上的勾形会切换前景色。|借鉴色彩与操作的对应关系。不要照搬玻璃材质或把系统色值当成常量。高对比时尊重用户系统色，即使用户的强调色为绿色。|
|[1Password Windows](https://support.1password.com/getting-started-windows/) · [Mac](https://support.1password.com/getting-started-mac/) · [快速访问](https://support.1password.com/img/windows/quick-access-apps-windows.png) · [深色窗口](https://support.1password.com/img/windows/dark-mode-windows.png)|主窗中灰蓝选中底保留黑字，新增按钮为亮蓝。快速访问把强蓝集中给正在操作的一行。深色窗口的蓝灰导航区和中性内容区有明显区分。|核对分享范围时保留文字清晰度，只给勾选和焦点上色。小窗不用三栏布局，不把所有已授权行都铺成深蓝。|
|[Things](https://culturedcode.com/things/) · [官方多端图](https://culturedcode.com/things/2024-01-20/images/whatsnew-collage-io60.png)|Mac 白底清单靠短蓝标题、浅灰辅助字和局部彩色符号划分层级。|设备名、读数和时间靠文字层次排列。小字号的辅助字仍要满足对比度，避免过浅的灰。|
|[Bear](https://bear.app/) · [Mac 编辑器](https://bear.app/images/home/hero_mac.jpg)|炭灰导航区与白色编辑区形成大块明暗区别，红色落在窄选中线、光标和链接上。|品牌辨识度可以来自很少的颜色。红色在本产品已有失败语义，日常装饰不沿用它。|
|[iStat Menus](https://bjango.com/mac/istatmenus/) · [处理器和内存](https://bjango.com/images/mac/istatmenus7/menus-1.avif) · [网络和电量](https://bjango.com/images/mac/istatmenus7/menus-2.avif)|深色菜单中，亮色读数紧靠小图；柱形用蓝与灰分层，环形图将数值写入中央。|把名称、数值、单位放在趋势旁。只保留两条短趋势，不引入多个仪表盘，也不把官网宣传图背景搬进应用。|
|[VS Code 主题设置](https://code.visualstudio.com/docs/configure/themes) · [浅色主题文件](https://raw.githubusercontent.com/microsoft/vscode/main/extensions/theme-defaults/themes/light_modern.json) · [深色主题文件](https://raw.githubusercontent.com/microsoft/vscode/main/extensions/theme-defaults/themes/dark_modern.json)|公开源码中浅色编辑区为白，侧区为 `#F8F8F8`，主按钮和焦点为 `#005FB8`。深色分别为 `#1F1F1F`、`#181818` 和 `#0078D4`。设置窗口把深浅与高对比分开。|沿用按用途成对定义的方式。高对比交给系统，普通暗色按钮选择更亮的蓝配墨字，不沿用编辑器的高密度分区。|
|[ActivityWatch](https://activitywatch.net/) · [汇总](https://activitywatch.net/img/screenshots/web/v0.14.0_activity-day-full.webp) · [时间轴](https://activitywatch.net/img/screenshots/web/v0.14.0_timeline.webp)|开源项目的 Web 汇总视图把时长直接写在横条内，时间轴按来源分行。青绿色面积很大。|借鉴分行和直标。窄窗的读数要放在曲线外，避免被极短的图形挤掉。舍弃多色类别、绿色和密集图阵。|
|[Apple HIG 图表](https://developer.apple.com/tutorials/data/design/human-interface-guidelines/charts.json) · [Datawrapper 配色指南](https://www.datawrapper.de/blog/colors-for-data-vis-style-guides)|前者讨论量程、网格密度与辅助功能标签，后者分开处理类别、强调和不代表数据的灰色。|CPU 和内存各用固定百分比量程。短趋势不铺密网格，悬停和颜色都不能是得知当前数值的唯一方式。|

**面积也值得量。** 对上面两张 Windows 控件原图逐像素统计，每张有 940 × 640 个像素。浅图中完全不透明的 `#F9F9F9` 有 378,477 个，占 62.9%，`#005FB8` 有 8,300 个，占 1.38%。深图中 `#202020` 有 358,981 个，占 59.7%，`#60CDFF` 有 8,454 个，占 1.41%。统计只计精确匹配，不含色阶和抗锯齿。这个结果说明了这两张图里的强调色有多克制，不能把 1.4% 当成所有产品的目标。窗景可以比按钮大，但应明显更淡。

**访问边界。** [Apple 支持的外观设置页](https://support.apple.com/guide/mac-help/change-appearance-settings-mchlp1225/mac)返回 429，[Figma 帮助页](https://help.figma.com/hc/en-us/articles/5576781786647-Change-your-theme-in-Figma)连接失败，[GitHub Desktop 主题旧路径](https://docs.github.com/en/desktop/configuring-and-customizing-github-desktop/customizing-github-desktop/setting-a-theme-for-github-desktop)返回 404，均未用作依据。Apple 的颜色和图表资料取自官方 HIG 文档数据，图例取自同一文档引用的 tutorials 图片目录。

## 两套候选值

下表为 sRGB 十六进制实色，省略井号。内层底用于核对区或输入区。外层底只用于窗口边缘或主内容外的背景，不必为每一行造一个色块。必要边线用于识别可操作控件，普通分隔可更轻。

|用途|雾蓝 · 浅|雾蓝 · 深|暖纸 · 浅|暖纸 · 深|
|---|---|---|---|---|
|窗口主面|FBFBFD|191D26|FCFAF7|211F23|
|内层底|F0F3F9|222939|F3F0EA|2D2A2F|
|外层底|F2F4F8|141821|F1EEEA|1B191E|
|正文和数值|202739|F2F4FA|28272D|F4F1EE|
|辅助字和时间|596479|B6C0D4|635F66|C9C0BE|
|必要边线|7A859A|818FA8|827E86|948D96|
|主操作、焦点和勾选|2D57B8|A9C6FF|364460|CFD7EC|
|主操作悬停|254C9D|C4D7FF|283650|DCE4F6|
|主操作按下|1F418D|8DAFEE|222D45|B6C4E1|
|主按钮文字、选中勾形|FFFFFF|152E59|FFFFFF|242E44|
|CPU 曲线|3565C8|8EBAFF|4B6093|9AB4EC|
|内存曲线|986032|E9AD78|935170|E0A5C0|
|待确认文字和底色|884A0E / FFF1D8|FFD18A / 402E1B|834B12 / FFF1DF|FFC883 / 402D20|
|失败文字和底色|AB343B / FCECEF|FFABB0 / 442429|A53545 / FBEAEE|FEAAB3 / 422527|

**雾蓝与杏日** 与 Windows 主操作的色彩习惯接近，也能把太阳从蓝调远景里单独提出来。浅色窗景由天到近景分别取 `EEF3FC`、`D2E2FE`、`A2BCE5`、`567DBA`、`314E80`，猫为 `1B2946`，太阳和暖边取 `FFB469`、`ED865A`。夜景让浅蓝的天光落在猫身后，天空、天光、远景、近景和猫可依次取 `263750`、`95ACD3`、`5D77A3`、`364866`、`101828`，月面取 `FFE0B2`。内存线与告警同属暖调，告警务必有图标和明确文字，切勿用一颗暖色小点。

**暖纸与暮霞** 的操作更接近深色墨印，玫瑰色内存线也与橙色提醒拉开距离。浅色近天、霞光、远景、近景和猫取 `F5EDE9`、`FFD7BD`、`D7ACAB`、`856E7A`、`292C40`，日面取 `FFF0C3`。夜景改成 `342C3B`、`C59AA4`、`876B80`、`594559`、`1B1A26`，月面取 `F9DFC4`。代价是深色按钮更像静态标题，需要用明确的形状和焦点框表达可操作性。暖粉只给插图和趋势，避免使整个窗口呈现警告气氛。

两套窗景都按景深分块，文字和操作放在实色背景上。帘子合拢时要有可见的几何变化。离线时不能用自动合帘伪装成用户主动暂停。窗口随系统切换深浅时，不改变任何授权和接收记录。

## 把配色落实到状态

- 初次打开显示「仅本机」和下一步。未开始及已暂停都使用普通文字，配合不同说明。暂停是安全的常规动作，不染红。
- 勾选、焦点、允许分享只反映本机决定。收据用正文和真实确认时间。网络中断保留最后一次确认，另起一行说明此次结果未知。拒绝或验证失败才用错误色。
- CPU 和内存分别有名称、数值和曲线。不给数值染色，不将两线重叠。灰度下曲线仍可依靠行位置辨认。缺样断开并给出文字，不画成归零。
- 主按钮外的键盘焦点环与按钮之间留出一圈底色。必要边界不靠阴影。高对比时用系统前景、背景、选中及选中文字色，并保留勾形、标签和焦点框。托盘单色轮廓用停发符号区分状态，不能只换图标颜色。

## 对比度复核

采用 [WCAG 2.2 文字](https://www.w3.org/WAI/WCAG22/Understanding/contrast-minimum.html)和[非文字](https://www.w3.org/WAI/WCAG22/Understanding/non-text-contrast.html)作为本次验算基线。普通文字至少 4.5∶1，识别控件、状态和图形所必需的对比至少 3∶1。各项先按未舍入比值判定。下面显示两位小数，比值均相对于 1。

|检查项|雾蓝 · 浅|雾蓝 · 深|暖纸 · 浅|暖纸 · 深|
|---|---:|---:|---:|---:|
|正文在主面、内层、外层三者中的最小值|13.39|13.22|12.80|12.58|
|辅助字在三种底色中的最小值|5.36|7.95|5.41|7.93|
|必要边线在三种底色中的最小值|3.34|4.45|3.44|4.39|
|主按钮平时的文字|6.63|7.79|9.76|9.41|
|主按钮平时、悬停、按下三态的文字最小值|6.63|6.06|9.76|7.73|
|待确认文字对专用底色|6.21|9.07|6.34|8.57|
|失败文字对专用底色|5.59|7.65|5.67|7.61|
|两条实线对各自 12% 同色填充，在三种底色中的最小值|3.99|5.76|4.25|5.34|

计算时将每个 sRGB 通道归一为 `c`。当 `c ≤ 0.04045` 用 `c / 12.92`，其余用 `((c + 0.055) / 1.055)^2.4`。线性亮度为 `0.2126R + 0.7152G + 0.0722B`。比值为 `(较亮值 + 0.05) / (较暗值 + 0.05)`。曲线的可选填充先在 sRGB 通道中按 `0.12 × 线色 + 0.88 × 底色` 合成并取整，再比较实线和填充。

这些计算覆盖候选色块。字体抗锯齿、控件透明度、折线实际厚度和系统高对比设置仍需在运行窗口核对。建议用同一组合成数据切换浅色、深色、高对比和灰度，依次查看未连接、允许分享但尚未确认、已确认、断线、暂停五种状态。在 100%、125%、150% 和 200% 缩放下，先检查能否一眼找到暂停、最近确认时间及截屏权限，再判断插图是否抢眼。
