# 颜色决定

按用户要求，取消早期原型的绿色主题。下面是新前端同一时刻的实际合成渲染，设备、回执、曲线、排版和窗口大小完全相同。左为雾蓝与杏日，中为暖纸与暮霞，右为石墨和晴蓝。候选内置左侧一套，支持浅色、深色、跟随系统和系统强制颜色。

![同一分享场景的浅色比较](evidence/color/colors-light.png)
![同一分享场景的深色比较](evidence/color/colors-dark.png)

## 采用左侧

希望不看图标也认得出这扇窗。日光落在猫耳间，深色改用有星点的夜空。山脊和猫的明暗差让轮廓在低亮度下依然清楚。杏色用在天体和第二条曲线。右侧的蓝色主按钮比左侧更醒目，阅读下方状态时容易先看到操作。中间的夕暮色与离线时的雨幕接近，降低了切换时的辨识度。这些是评审判断，未作用户偏好统计。

- 浅色大面积用近白 `#FBFBFD`，文字 `#20283C`，主操作 `#2F5EBC`。深色大面积用 `#191D26`，文字 `#F2F4FA`，主操作用浅蓝 `#A9C6FF` 和深字。连同托盘图标、原生窗底、试算中的合成桌面一起调整。旧版和归档原型保留历史原貌。
- CPU 和内存分别标名称、读数与单位。禁用、撤回、过期和回执结果均有文字。截图选择、实际送达和图片保存不能共用一个状态点。强制颜色下去除风景，沿用系统文字、选择和边框。
- [样式表](../../client/web/style.css) 是 Web 色值来源。[自动检查](../../tests/next/colors.test.ts)按 WCAG 相对亮度核验两种外观，正文至少 4.5∶1，图线、输入边框和键盘焦点至少 3∶1。数字检查无法证明所有真实显示器、系统颜色和读屏体验都合格。

## 复查来源

与[独立色彩评审](palette-review.md)并行检查，时间为 2026-12-24 UTC。评审稿提供候选色值，最终实装以上文为准。仅保留自制渲染。

|来源及实际看到的内容|用于产品的决定|
|---|---|
|[Windows 应用的颜色](https://learn.microsoft.com/en-us/windows/apps/design/signature-experiences/color)，实际查看深浅控件两张图。深色把主操作调亮、字色调深。浅色在选择、焦点和主操作上重复使用同一个蓝。|深浅分开配前景与背景。次要图标、工具栏和长段正文用低彩中性色。|
|[Fluent 2 Color](https://fluent2.microsoft.design/color) 正文及中性层次示意图。图中同一层级的内容共享白底，极少靠彩色区块划分。|窗景承载品牌，以下是连续内容，弹出记录在宽窗使用相邻的浅灰面。|
|[Apple 颜色指南](https://developer.apple.com/design/human-interface-guidelines/color)和[深色模式](https://developer.apple.com/design/human-interface-guidelines/dark-mode)文本及备忘录深浅选区图。黑、白背景里强调色保持同一作用，删除操作有独立红色。|品牌色不作为成功回执，危险操作保留红字并明确写出动作。夜景单独调色，不反转明暗。|
|[Things](https://culturedcode.com/things/) 的桌面、平板、手机与手表组合图。主要区域接近白色，只在动作和层级上少量使用蓝色。|正文用字重和间距分级，蓝色集中于许可项与当前主操作。|
|[GitHub Primer](https://primer.style/product/getting-started/foundations/color-usage/)、[Atlassian](https://atlassian.design/foundations/color/) 和 [Linear](https://linear.app/now/how-we-redesigned-the-linear-ui) 的色彩说明。Primer 按背景台阶区分前景与边界，Atlassian 将中性、强调和语义分开，Linear 单独控制对比。|单独验证文本、图线、边框和各自底色，调低彩度不降低可读性。|
|[Material 3](https://m3.material.io/styles/color/roles) 在本轮直接访问中只读到入口页标题。|未将其当作已经观察的图例或对照证据。|
