# 快门方案的界面调研

独立构想之后于 2026-12-24 查阅公开资料。图像观察来自把官方页面引用的图片放到 Chromium 里实际查看。以下是静态图与文档研究，没有安装这些产品、跑性能或访问任何用户账号。

| 来源与实际看到的内容 | 可取之处与在 Neko 的取舍 |
| --- | --- |
| [iStat Menus 7](https://bjango.com/mac/istatmenus/) 的[第一组菜单](https://bjango.com/images/mac/istatmenus7/menus-1.avif)把 CPU 频率、温度、历史柱和每核圆环放在一个窄菜单里。内存占用和压力分别成环。[第二组菜单](https://bjango.com/images/mac/istatmenus7/menus-2.avif)将网络上下行数值放在图的两端，电量与电池健康分别列出。 | 采用窄面板与固定读数位置。内存保留分子分母，CPU 保留当前值。放弃每核图和历史图，以免把单次读数误画成历史，也避免和更重要的隐私状态抢位置。 |
| [Apple 活动监视器](https://support.apple.com/guide/activity-monitor/view-cpu-activity-actmntr43452/26.0/mac/26.0)仅阅读文本。默认版本链接返回 429，版本明确的页面将 CPU Usage、CPU History 和 Dock 入口分开，还解释了 System、User 与 Idle。 | 本机读数明确时间，过期时保留原时间并标出不可用项。托盘只显示分享状态，不用十几像素的小图表达多类资源。需要逐进程历史的人转用系统工具。 |
| [macOS 系统设置](https://support.apple.com/guide/mac-help/change-system-settings-mh15217/mac)的[菜单栏示例](https://ipcdn-web.apple.com/assets/v2/web/40bd24b5-d964-4cb9-8248-1d8bad524aba)左边有搜索及选中项，右边把开关、选项、解释按组排列。下方 Clock 与 Battery 各有自己的专用入口。 | 授权时让字段、示例后果和选择控制紧挨着，截图与缩略图分别决定。仅一个高频任务，无需固定搜索与分类栏，尤其不用隐藏在“菜单栏设置”中的二级菜单承载暂停。 |
| [Linear 改版](https://linear.app/now/how-we-redesigned-the-linear-ui)的[新界面示例](https://webassets.linear.app/images/ornj730p/production/900ab5bbf41d4245dcd32122b80ed523c5a00e2f-2352x1344.png?q=95&auto=format&dpr=2)是导航、收件箱、详情三列。细分隔、选中行底色与统一靠右的时间能在很窄的列表中保留内容宽度。作者说明当时将导航重构搁置。 | 借用基线对齐、时间等宽和少量分隔。移除多列，展开隐私试验时在一处完成检查和确认。异常时重试入口与上次确认放在相邻区域。 |
| [WinUI NavigationView](https://learn.microsoft.com/en-us/windows/apps/develop/ui/controls/navigationview)的[宽度示意图](https://learn.microsoft.com/en-us/windows/apps/develop/ui/controls/images/displaymode-auto.png)从完整侧栏缩到图标，再缩到左上菜单。文档指出返回栈须由应用维护。 | 不套用三级导航。明确保留上一层的焦点与选择状态，窄窗不把“暂停分享”变成猜谜图标。 |
| [Windows Flyout](https://learn.microsoft.com/en-us/windows/apps/develop/ui/controls/dialogs-and-flyouts/flyouts)的[换行示例](https://learn.microsoft.com/en-us/windows/apps/develop/ui/controls/images/flyout-wrapping-text.png)把多行文本置于按钮上方的简单浮层，文档明确指出 Esc、点空白、焦点范围和穿透风险。[Win32 通知区文档](https://learn.microsoft.com/en-us/windows/win32/shell/notification-area)仅阅读文本，描述了溢出区和用户能抑制通知的事实。 | 收起时恢复发起位置，点空白不能顺带同意分享。托盘可能被隐藏，正式版还应支持开始菜单再次启动呼出同一面板。不能靠一次通知交代敏感权限。 |
| [PowerToys Awake](https://learn.microsoft.com/en-us/windows/powertoys/awake)的[设置图](https://learn.microsoft.com/en-us/windows/powertoys/images/awake/awake-settings-menu.png)将总开关和模式分行，暂不可用的 Keep screen on 行仍可见。托盘演示只查看了静止帧。[Peek](https://learn.microsoft.com/en-us/windows/powertoys/peek)的[截图](https://learn.microsoft.com/en-us/windows/powertoys/images/peek/peek.png)中图像占大部分面积，标题栏按钮靠边。文档强调打开时焦点避开可能被空格误触的按钮。 | 在暂停时仍告知哪些授权保留，但不因时间到了自动恢复。呼出时焦点落到标题，Tab 再到操作。合成演练保持小窗大小，不另开首次使用向导。 |

直接结论是让“暂停”和“看清当前发送范围”都在手边，保留时间、字段与目的地的正常阅读顺序。快门的图形只表达边界是否合上，任何状态也都能用文字单独理解。
