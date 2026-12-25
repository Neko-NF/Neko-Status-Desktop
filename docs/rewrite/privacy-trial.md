# 试算时，哪些内容能离开电脑

**试算不会暂停正在进行的分享。** 第一行说明本版本的实际状态。排队、发送、等待重试和限流期间，分享任务都有效。试算里的勾选只改变示例，不能授权或扩大真实分享。两个窗口实现都不读取真实桌面来做试算。

|[未分享，直接点左图](evidence/window/trial-example-light.png)|[已有分享，右上仍能暂停](evidence/native/trial.png)|
|---|---|
|![Web 选择编辑器并查看保护图](evidence/window/trial-example-light.png)|![原生窗口显示分享任务继续](evidence/native/trial.png)|

点任意可见的合成窗口就会把它置顶，也可以用 Tab 移到相应选项，再按空格或回车。重叠处只选最上层窗口。桌面空白、阴影和任务栏没有独立动作。

|场景|同时允许标题和截图的结果|
|---|---|
|编辑器|未排除 `Editor.exe` 时显示「夜航计划.txt · 编辑器」和保护图。色块仍有可能透露配色与布局。|
|[便笺](evidence/native/excluded.png)|固定对应 `Notes.exe`。排除名单中任意位置包含同名文件时，标题和整张保护图都会跳过。|
|[无标题](evidence/native/untitled.png)|`Reader.exe` 可识别，窗口标题为空。未排除时仍可附上保护图。|
|[未识别](evidence/native/unknown-foreground.png)|前台身份未知，即使选择了标题与截图也都会跳过。左侧保留示例桌面，没有窗口被标为前台。|

**排除只看前台程序的文件名。** 同名程序一起生效。前台在另一台显示器时，允许截图仍只处理主屏。规则不能遮住后台或并排显示的内容，命中名单也不取消已授权的设备状态。想避免屏幕信息外发，请关闭截图。

添加这三个示例程序中的一个时，试算会转到对应窗口，文件名大小写不影响结果。其他名称只加入名单，试算没有运行、查询或识别这些程序。分享期间名单只读。从确认页进入时，「采用名单并返回」只带回名单，确认开始时才保存。从未分享状态直接进入时，「保存排除名单」可单独保存。提交前用返回箭头或 Esc 会放弃这页的名单改动。

## 小窗与读屏

|[344 × 401](evidence/native/trial-small.png)|[610 × 401](evidence/native/trial-short.png)|
|---|---|
|![最小窗把试算结论提到示例与图之间](evidence/native/trial-small.png)|![矮宽窗显示结论、两图和底部按钮](evidence/native/trial-short.png)|

在短窗里，结论紧接四个选择按钮。较高的窗口把结论放在双图下方。可见控件留在同一顺序。AccessKit 和网页分别提供一个礼貌播报区域，包含示例身份和具体结论。网页在等待新结果时清空右图，完成后才解除忙碌标志。先前请求晚到不会恢复旧图。正在处理或已有成功结果时，重复选择当前窗口不会再次发起请求。失败时可重选该项。自动化覆盖可访问树和真实键盘操作，尚未用 Windows 讲述人核对出声效果。

## 图像如何核对

[合成桌面](../../client/assets/trial.json)使用 42 个不透明矩形，画面大小为 160 × 100。每项依次记录左边、顶部、宽、高和 RGB 三通道。选择轮廓只用于操作反馈，不参与保护图。画面不含用户内容或机器标识。

[原生窗口](../../native/desktop/window/src/desk/scene.rs)在编译期嵌入数组，按 BGRA 顺序填入合成像素。[选择函数](../../native/desktop/core/src/privacy.rs)允许附图时才生成对应的 16 × 10 保护图。首次使用时由 `protect` 产生真实 PNG，解码并检查尺寸与位深。缓存至多包含三种窗口顺序及各自的保护图，每次改变选择都会重新判定。生成失败时不会回退到源图。

[Web 窗口](../../client/web/trial.ts)以 SVG 矩形展示同一输入，使用与[主进程](../../client/host/privacy.ts)相同的[纯色块计算](../../client/shared/mosaic.ts)。实际截图的构造、校验和发送留在主进程。既有 `private` 预览请求仍可模拟首条排除规则，不改变四个固定场景的含义。

[Web 测试](../../tests/next/privacy-trial.test.ts)从实际生成的 SVG 还原像素，逐通道核对生产 PNG。[原生测试](../../native/desktop/window/src/desk/tests.rs)核对相同的输入与输出，并检查缓存不会留下上一幅结果。下表为 FNV-1a 32 位回归值，比较的是像素，不受 PNG 压缩方式影响。

|前景|输入 BGRA|保护图 RGB|
|---|---|---|
|编辑器|`6be3d3dc`|`89fb8f65`|
|便笺|`1649e44f`|`31ef48e5`|
|阅读器|`bbc86cdb`|`30b9e265`|

```sh
npm run test:next
npm run test:visual:next
cargo test --locked --manifest-path native/desktop/Cargo.toml -p neko-native --all-targets
```

上述测试只检查本机选择和合成画面，不能证明真实屏幕采集、服务器接收或删除。部署端未结问题检查未完成。
