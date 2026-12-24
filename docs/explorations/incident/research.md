# B · 先问证据能支持哪句话

独立草案见 [concept.md](concept.md)。以下是草案之后查阅的官方资料，访问日为 2026-12-24。通过 curl 读取公开页面，逐一查看页面引用的原图或图示。没有运行这些产品、进行访谈或测量真人任务成绩。图像不收入仓库。

| 官方样本与实际查看的材料 | 我在图中看到了什么 | 取舍与落点 |
|---|---|---|
| [Windows Process Monitor](https://learn.microsoft.com/en-us/sysinternals/downloads/procmon) 的[主窗口](https://learn.microsoft.com/en-us/sysinternals/downloads/media/procmon/procmon-main.png)和[事件属性](https://learn.microsoft.com/en-us/sysinternals/downloads/media/procmon/procmon-proc.png) | 以蓝色横行选中某个 ReadFile，时间、进程、操作、路径和结果沿列对齐。属性窗里有事件、进程、栈三页和前后箭头。 | 保留逐次选中与前后移动，转为按列拨看。用同屏三行内容核对取代第二重窗口。丢掉路径、命令行、标题等可识别数据和要求记忆的工具栏。|
| [Grafana State timeline](https://grafana.com/docs/grafana/latest/panels-visualizations/visualizations/state-timeline/) 的[空值示例](https://grafana.com/static/img/docs/state-timeline-panel/state-timeline-with-null-values.png) | 两行服务器共享时间轴。色块内直接写 Up、Down、Warning，空值留出背景色。 | 把设备、标题与画面放在同一列核对。按离散事件排布，不能用连续色带暗示两次请求之间也一直得到服务器确认。空值要写「未采集」或「结果未知」，避免看成正常。|
| [Little Snitch](https://www.obdev.at/products/littlesnitch/index.html) 的[连接提醒](https://www.obdev.at/Images/littlesnitch/overview-image-alert-mode.png)和[监控窗](https://www.obdev.at/Images/littlesnitch/network-monitor-main.png) | 提醒写出应用和域名，可按时长、连接范围允许或拒绝。监控窗把连接树、地图、规则并排，选择 Spotify 会关联多处信息。 | 将明确的目的域名和当前操作范围放在一起。只关联一次上报的类别与证据，省略地图和每次联网询问。离线时仍可暂停、撤回，授权到恢复生效前再次显示目的地。|
| [Windows NavigationView](https://learn.microsoft.com/en-us/windows/apps/develop/ui/controls/navigationview) 的[自适应示意图](https://learn.microsoft.com/en-us/windows/apps/develop/ui/controls/images/displaymode-auto.png) | 同一内容区由宽到窄，左侧从展开变成窄条，最终只留下菜单入口。这里看到的是布局示意，未实测原生控件。 | 只保留一个工作面，无需常驻导航。随着宽度减小先压缩可见历史，再把辅助说明换行，不能把立即暂停和截图状态藏进菜单。|
| [Apple 设置中的 App 隐私报告](https://support.apple.com/en-us/102188) 的[总览](https://cdsassets.apple.com/live/7WUAS350/images/ios/ios-26-iphone-16-pro-settings-privacy-and-security-app-privacy-report-overview.png)和[网络详情](https://cdsassets.apple.com/live/7WUAS350/images/ios/ios-26-iphone-16-pro-settings-privacy-and-security-app-privacy-report-network-activity-music.png) | 资料与感应器访问记录按应用显示相对时间；网络活动另列。详情把应用直接联系的域名与其他内容联系的域名分开。文字说明启用后才收集，关闭会清除设备上的报告。 | 分清本机访问与联网结果。这里没有一周访问统计的需要，只留会话内几个类别标记。把「现在的规则」放在历史之外，避免反推过去。|
| [Signal 发送与送达说明](https://support.signal.org/hc/en-us/articles/360007320751-How-do-I-know-if-my-message-was-delivered-or-read) 和其四张[发送中](https://support.signal.org/hc/article_attachments/360008146052/message_status_sending.png)、[已发出](https://support.signal.org/hc/article_attachments/360008185271/message_status_sent.png)、[已送达](https://support.signal.org/hc/article_attachments/360008146012/message_status_delivered.png)、[已读](https://support.signal.org/hc/article_attachments/360008146032/message_status_read.png)图标 | 虚线圆、单勾圆、空心双勾圆、填充双勾圆依次表示四个阶段，说明中明确分开服务接收、对方设备送达与已读。未看到完整会话页。 | 采用区分证据强度的做法，始终写出文字。Neko 最多显示整批请求确认，不能从成功响应推出逐项已展示或有人看过。|

另一个曾尝试的 [OneDrive 暂停说明地址](https://support.microsoft.com/en-us/office/how-to-pause-and-resume-sync-in-onedrive-2152bfa4-a2be-4d3e-9f68-aa0eb0fed51d) 返回 HTTP 404，不作设计依据。

## 用现行协议约束原型

- 在基线 `8334925` 的 `src/main/api-service.js` 中，`reportStatusV2` 将设备凭据、指纹、版本、会话、在线及电源等信息与可选的截图、图标打成一份请求。CPU 与内存不在这份请求里。按类别展示的是本机打包时能证明的范围。HTTP 5xx 甚至可能已被上游处理，超时或中断不能据此显示「没有送达」。
- 在同一基线的 `src/main/status-service.js`，标题保护会替换标题并移除进程名、图标和音乐。截图模糊异常分支曾允许继续带原图上报。这里坚持失败即去掉原图，并让用户能看出哪一次被拦截。服务端无须提供新端点，真正交付仍依赖采集、请求和权限变更边界的工程验证。
- 合成走查可演示许可变更的预期影响。已发出的请求不受本机撤回控制。把「下一次允许」写清楚，比把整张历史清单重新标绿更重要。
