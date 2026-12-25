# Linux 同机测量归档

工具只接收两套已独立审核的合成桌面数据。每个候选单独归档，保留每一行原始读数、每轮元数据和当时保存的单候选汇总。归档不改写输入、不启动应用、不联网，也不重新判定任何性能目标。

|外部清单|候选|正式轮次|采样行数|ZIP 字节数|
|---|---|---:|---:|---:|
|[baseline.json](baseline.json)|原版 Electron `8334925`|16|1,744|102,347|
|[web.json](web.json)|保留窗口的新版 Electron `eedf5c1`|16|1,751|97,273|

## 从原始记录打包

在 Linux 上以项目根目录为工作目录，使用 Python 标准库。已验证 CPython 3.12.14、zlib 1.3.2。将环境变量 `LAB` 指向已完成的合成实验，`WORK` 指向本用户有独占写权限的独立空目录。路径不含 `..`。每次使用新的输出子目录。

```sh
tool=scripts/performance/archive
python3 -B "$tool/archive.py" pack --manifest "$tool/baseline.json" \
  --samples "$LAB/base2" --summary "$LAB/base2-both.json" --output "$WORK/original"
python3 -B "$tool/archive.py" pack --manifest "$tool/web.json" \
  --samples "$LAB/web2" --summary "$LAB/web2-both.json" --output "$WORK/web"
```

每个输出目录含一个 ZIP 和同名的 `.zip.sha256` 校验文件。ZIP 中的 `samples/` 只含 16 对原始 CSV 和 JSON，`summary.json` 为原始单候选汇总，`manifest.json` 为对应的外部清单。工具固定名称、顺序、时间、权限和压缩级别。归档不包含工作目录、主机用户名、命令行、调试日志、进程号和请求内容。元数据保留原始 UTC 时间、系统版本、显示参数和资源配额。

## 只用归档复核

复核需要独立取得的已审查脚本和清单。将 `BASE_ZIP` 和 `WEB_ZIP` 指向待核对的两个 ZIP。无需解压，不需访问原始目录。下面最后一条命令运行拒绝异常输入和重复打包的测试，`WORK` 须为当前用户所有且权限为 0700 的私有临时目录。测试只在其中建立短期目录。

```sh
tool=scripts/performance/archive
python3 -B "$tool/archive.py" verify --manifest "$tool/baseline.json" --archive "$BASE_ZIP"
python3 -B "$tool/archive.py" verify --manifest "$tool/web.json" --archive "$WEB_ZIP"
python3 -B "$tool/check_archive.py" --work "$WORK" --baseline "$BASE_ZIP" --web "$WEB_ZIP"
```

下列 SHA-256 来自同一工具链的两次独立打包，已逐字节比对。

```text
60cf4a441f20707f5b1ac25bd92385f5d999cd3bf0c6b2b99ff733cfdfda35d6  linux-baseline.zip
c5d23ac094822603f56477e0da030c032f162bbc42a50f7e6fee03a60ebcd599  linux-web.zip
```

成功时输出固定文件名、字节数、SHA-256 和 `integrity=verified verdict=not-assessed`。拒绝时退出码为 1，仅输出固定错误类别。输出目录已存在、原始目录多一个隐藏文件、路径含符号链接、文件有多个硬链接、压缩包夹带其他成员或尾随内容，都会拒绝。文件复制到不同平台时需按二进制保留原始换行。压缩器版本变化也可能使逐字节复核失败，复核时应先确认工具链。

## 证据范围

- [输入策略](evidence.py)固定已审查清单本身的 SHA-256。清单限定每个文件的摘要、实验版本、程序与 ASAR、采集器、回环服务、交互脚本和实验环境。先验信任来自独立审核的实验来源。校验和只能证明字节一致，无法单独证明来源。不可把未经审查的目录自动加入清单。
- [采样检查](linux_rows.py)核对两组的全部正式轮次、稳定段、开合顺序、断线与恢复、进程角色总和及计数。当前实验按计划禁止图片，默认组和共同空闲组禁止上报。异常输入整份拒绝，工具不会删除异常轮次来补齐结果。
- [汇总复核](linux_summary.py)独立重算每个候选的原始 Linux v1 汇总，要求编码后的每个字节与保存的汇总一致。保留原版采样率未知、候选就绪信号可能早于窗口映射、个别进程角色未识别等局限。单候选的 `caveats`、`medianChangePct` 均为空，未作跨版本比较。
- 如需跨候选复核，先分别验证归档，再将验证通过的 `samples/` 分别置于两个独立目录，按 [Linux 测量说明](../../../docs/rewrite/performance-linux.md)使用原统计脚本核对两组数据。工具或环境摘要不同的实验应分别报告。此次共同驻留原版确认 357 次、Web 确认 359 次，指标探测与授权开销也不同，应披露实际节奏和欠缺的观测。
- 此格式不接收未结束的测量、非合成来源、其他候选、SNI 托盘、WebKitGTK 或 Windows 长测。若批准新实验，须单独核对采集来源、数据范围、程序与工具摘要、完整分组和原始文件，再通过代码审查加入清单。不要用新汇总覆盖旧报告。
