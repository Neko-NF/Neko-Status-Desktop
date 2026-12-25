# 哪些信息值得占住屏幕

2026-12-24 UTC 直接访问下列官方页面与页面引用的图例。用文档核实产品行为，用图例判断密度与层级。没有真人访谈、使用率或竞品资源实测。外部图像不放入代码和发行包。另见 A 的[托盘研究](../explorations/daily/research.md)及 B 的[隐私与送达研究](../explorations/incident/research.md)。

|实际查看的来源|观察|在 Neko 中采用与舍弃|
|---|---|---|
|[Apple HIG · Layout](https://developer.apple.com/design/human-interface-guidelines/layout)（文档结构化文本）和 [WWDC25 356](https://developer.apple.com/videos/play/wwdc2025/356/)（英文文字稿）|内容与上层导航有不同的职责。紧凑的桌面检查器可以用小圆角矩形，醒目操作才用更强的形状。外观变化还要照顾增强对比。|常驻信息由基线、位置和间距表达。把试验材质的预算让给可辨认的分享边界与键盘焦点，正文实色，避免用透明叠层和动效遮住权限。|
|[macOS 系统设置](https://support.apple.com/guide/mac-help/change-system-settings-mh15217/mac)，菜单栏设置图|左侧选中项与右侧标题同名，右侧选项末端对齐，帮助文字留在对应分组内。Clock 与 Battery 只在需要时进入专用选项。|授权范围直接写到对应控件旁，条件未满足时说明缘由。不搬用长分类树、交通灯窗控或平行的两处设置。|
|[Apple 活动监视器](https://support.apple.com/guide/activity-monitor/view-cpu-activity-actmntr43452/26.0/mac/26.0)（只读文本）|当前 CPU、CPU 历史与 Dock 图标是三种不同的查看需求。|本地当前值附时间。历史不能把断档插成零。托盘优先传达分享状态，CPU 不需要在 16 像素里滚动。|
|[iStat Menus](https://bjango.com/mac/istatmenus/) 的实际产品拼图、[Stats](https://github.com/exelban/stats) 开源版菜单与弹出窗图|iStat 的上传和下载分别在图轴上下，内存压力和内存用量分开。Stats 的单项、合并面板使用相同单位和对齐，顶部是当前值，中间是历史，下方是细分。|把同单位的趋势放到数字附近，不用两套独立轴、每核彩环、进程排名或在后台维护无用图形。CPU 明示百分比，内存给出已用和总量。|
|[Linear UI 重构](https://linear.app/now/how-we-redesigned-the-linear-ui)文章、倒 L 形结构标注与亮暗对照图|导航与工具栏属于一层，内容列表和详情共享大块连续表面。作者将主题归纳为基色、强调和对比。|持续可用的操作放在固定位置。先按阅读顺序组织，再做窄屏折叠。避免引入其适合大型协作产品的工作区、收件箱与三级详情。|
|[Windows NavigationView](https://learn.microsoft.com/en-us/windows/apps/develop/ui/controls/navigationview) 自动适配与 minimal 图、[通知区说明](https://learn.microsoft.com/en-us/windows/win32/shell/notification-area)（文字）|宽窗的展开侧栏收至窄栏，再收至左上菜单，主要内容区始终存在。图标可能进入系统溢出区。|保持常用操作文字可见，次要入口允许收起。保留 Windows 原生窗框、Esc 返回和重复启动唤回，不让托盘成为唯一入口。|
|[PowerToys Awake](https://learn.microsoft.com/en-us/windows/powertoys/awake) 官方设置图|顶行有文字状态和总开关，下方模式调整与受限项分开，禁用时仍能看到当前值。|暂停是直接操作。让人仍能看见已停止的项目和未撤回的偏好。避免将下一次授权隐藏在禁用开关的外观中。|
|[GlassWire](https://www.glasswire.com/features/) Time Machine 图例|双端标记与浅色遮罩表达选中的时间范围，未选区仍保留上下文。|可以选择过去的一次收据，但保留当前暂停能力。历史使用有限条数的分类标记，避免显示设备标识、标题或图像。|
|[Tauri WebView 版本](https://v2.tauri.app/reference/webview-versions/)和 [WebView2 性能建议](https://learn.microsoft.com/en-us/microsoft-edge/webview2/concepts/performance)（只读文本）|Windows 依赖系统 WebView2。一个控件也会有多个浏览器进程，隐藏后的挂起为尽力而为。|不把控制器移出主进程当作内存节省。按需创建、收起后释放视图。对照按进程树测量，单列冷启动与重新打开开销。|

## 最小试验的边界

最小可行句子曾是「正在分享　暂停」。这句文字无法回答截图是否获准、发往哪里、最后一次确认时间，也不能让断网的人区分本机仍在运行与请求已经成功。三项信息必须在正常和异常时都能找到。另一个极端是把每份状态、标题和屏幕复制进回放，这会引入新的敏感缓存。保留类别和时间，内容只用合成样例说明。产品依据来自实际的 multipart 字段、失败语义、代理的独立授权和原型对照，其余偏好是假设。
