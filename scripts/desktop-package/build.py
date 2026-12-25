"""Build one local, unsigned x64 ZIP and per-user NSIS installer. No publishing."""

from __future__ import annotations

import argparse
from dataclasses import dataclass
from datetime import date
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
from zipfile import ZipFile, ZipInfo, ZIP_DEFLATED
import zlib

sys.dont_write_bytecode = True
from notices import collect
from pe import inspect, require

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
DESKTOP = ROOT / "native" / "desktop"
DEFAULT_OUT = ROOT / "dist" / "desktop-package"
TARGET = "x86_64-pc-windows-" + ("msvc" if os.name == "nt" else "gnu")
TARGETS = ("x86_64-pc-windows-msvc", "x86_64-pc-windows-gnu")


@dataclass(frozen=True)
class Product:
    label: str
    package: str
    workspace: Path

    @property
    def name(self):
        return "Neko Next " + self.label

    @property
    def key(self):
        return "NekoNext" + self.label

    @property
    def exe(self):
        return self.key + ".exe"

    def find(self, target):
        directory = Path(os.environ.get("CARGO_TARGET_DIR", self.workspace / "target"))
        candidates = [path / "release" / self.exe for path in (directory, directory / target)]
        matches = [p for p in candidates if p.is_file()]
        require(len(matches) == 1, "Pass --exe for an explicit x64 release build")
        return matches[0]


PRODUCTS = {
    "native": Product("Native", "neko-native", DESKTOP),
    "tauri": Product("Tauri", "neko-webview", DESKTOP / "tauri"),
}


def version_numbers(version):
    match = re.fullmatch(
        r"(0|[1-9][0-9]{0,4})\.(0|[1-9][0-9]{0,4})\.(0|[1-9][0-9]{0,4})"
        r"(?:-(?:alpha|beta|nightly)\.[1-9][0-9]{0,7})?", version)
    require(match and max(map(int, match.groups())) <= 65535, "Invalid package version")
    if "-nightly." in version:
        stamp = version.split("-nightly.")[1]
        require(len(stamp) == 8, "Expected nightly.YYYYMMDD")
        date(int(stamp[:4]), int(stamp[4:6]), int(stamp[6:]))
    return ".".join(match.groups()) + ".0"


def sha(file):
    with file.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def compiler():
    direct = shutil.which("makensis")
    if direct:
        return direct
    for folder in ("ProgramFiles(x86)", "ProgramFiles"):
        if os.environ.get(folder):
            path = Path(os.environ[folder]) / "NSIS" / "makensis.exe"
            if path.is_file():
                return str(path)
    raise RuntimeError("NSIS 3.11+ with amd64-unicode is required")


def how_to(product, version):
    runtime = ("需要本机预装 Microsoft Edge WebView2 运行时。缺少时请从 Microsoft 获取运行时后再打开。"
               if product.label == "Tauri" else "原生界面无需安装 WebView2。")
    return f"""{product.name}  {version}

Windows 10/11 x64。{runtime}
便携包请完整解压至个人文件夹，双击 {product.exe}。请勿从压缩软件内直接运行。
安装包仅写入当前用户目录，创建开始菜单入口。安装完成后由你打开，不自动登录、启动或分享。
第一次打开只在本地查看。确认分享范围后才会上报，暂停不会删除服务端历史。
请先退出其他版本。收起窗口会保留后台任务，彻底退出请用托盘菜单。
便携指免安装。它和安装版都在当前用户的 %APPDATA%\\Neko Next Rust 保存偏好。
便携版只检查匹配的 ZIP 版本，不会代替安装版升级或回退。
手动换版前请核对来源和摘要，退出后完整解压到新目录，保留原目录以便回退。
项目发布页 https://github.com/Neko-NF/Neko-Status-Desktop/releases
如开启了开机启动，移走便携目录前请先在应用内关闭。安装版请从 Windows 的已安装应用中卸载。
旧版启动或暂停后仍可能自动上报。如需打开旧版，请先暂停并退出本版本，再断网操作。
关闭旧版的自动上报、关注动态和自动启动，从托盘退出旧版与活动代理后再联网。
卸载保留旧版本数据和当前偏好。如要清除记住的密钥，请先在“管理配对”选择“移除本机配对”。
本构建为评审候选，校验清单仅帮助检查传输损坏。未签名版本无法通过应用内更新校验。
"""


def write_zip(file, files):
    with ZipFile(file, "x") as archive:
        for source in files:
            info = ZipInfo(source.name, date_time=(1980, 1, 1, 0, 0, 0))
            info.create_system = 0
            info.external_attr = 0x20
            info.compress_type = ZIP_DEFLATED
            with source.open("rb") as source_stream, archive.open(info, "w") as destination:
                shutil.copyfileobj(source_stream, destination, 256 * 1024)
    with ZipFile(file) as archive:
        require(archive.namelist() == [p.name for p in files] and archive.testzip() is None,
                "Failed ZIP verification")


def verify_crc(path):
    # The last DWORD of the unsigned output is NSIS's own CRC-32. The
    # standard stub skips the first sector. Some builds include it too.
    remaining = path.stat().st_size - 516
    require(remaining > 0, "Truncated NSIS output")
    with path.open("rb") as source:
        normal, full = 0, zlib.crc32(source.read(512))
        while remaining:
            data = source.read(min(remaining, 256 * 1024))
            require(data, "Truncated NSIS data")
            normal, full = zlib.crc32(data, normal), zlib.crc32(data, full)
            remaining -= len(data)
        tail = source.read(5)
    require(len(tail) == 4 and int.from_bytes(tail, "little") in (normal, full), "Invalid NSIS CRC")


def installer(work, app, version, target, sources):
    # The input path never becomes NSIS source code. Only allowlisted names,
    # validated semver and hexadecimal digests enter generated definitions.
    numeric = version_numbers(version)
    require(app in PRODUCTS.values() and target in TARGETS, "Unknown build target")
    expected = [app.exe, "LICENSE.txt", "THIRD-PARTY-NOTICES.txt", "README.txt"]
    if app.label == "Native":
        expected.append("FONT-LICENSE.txt")
    require(sources == [work / name for name in expected], "Unexpected installer input")
    fields = {"APP": app.exe, "PRODUCT": app.name, "KEY": app.key, "VERSION": version}
    meta = "\n".join(f"const {key}: &str = {json.dumps(value)};" for key, value in fields.items())
    digests = ", ".join(f'(\"{s.name}\", \"{sha(s)}\")' for s in sources)
    (work / "meta.rs").write_text(meta + f"\nconst INPUTS: &[(&str, &str)] = &[{digests}];\n", encoding="utf-8")
    environment = dict(os.environ, NEKO_BUILD_META=str(work / "meta.rs"))
    subprocess.run([
        "rustc", "--edition=2024", "--crate-name", "neko_install", "--target", target,
        "-Dwarnings", "-C", "opt-level=s", "-C", "panic=abort", "-C", "strip=symbols",
        "--remap-path-prefix", f"{HERE}=desktop-package",
        "--remap-path-prefix", f"{work}=package", HERE / "helper.rs", "-o", work / "stage.exe",
    ], env=environment, check=True)
    fields["NUMERIC"] = numeric
    fields["HOST"] = app.label
    header = "\n".join(f'!define {key} "{value}"' for key, value in fields.items())
    script = (HERE / "setup.nsi").read_text(encoding="utf-8")
    (work / "setup.nsi").write_text(header + "\n" + script, encoding="utf-8-sig")
    shutil.copyfile(ROOT / "client" / "assets" / "neko.ico", work / "neko.ico")
    subprocess.run([compiler(), "/V2" if os.name == "nt" else "-V2", "setup.nsi"], cwd=work, check=True)
    binary = work / f"NekoNext-{app.label}-{version}-win-x64.exe"
    inspect(binary, app.name, version)
    verify_crc(binary)
    return binary


def assemble(app, version, binary, out, target, notices, font_license=None):
    version_numbers(version)
    require(binary.is_file() and not binary.is_symlink() and binary.name == app.exe, "Wrong application filename")
    out.mkdir(parents=True, exist_ok=True)
    label = f"NekoNext-{app.label}-{version}-win-x64"
    with tempfile.TemporaryDirectory(prefix=".neko-package-", dir=out) as temporary:
        work = Path(temporary).resolve()
        main = work / app.exe
        shutil.copyfile(binary, main)
        inspect(main, app.name, version)
        text, inventory = notices
        shutil.copyfile(HERE / "LICENSE.txt", work / "LICENSE.txt")
        (work / "THIRD-PARTY-NOTICES.txt").write_text(text, encoding="utf-8", newline="\n")
        (work / "README.txt").write_text(how_to(app, version), encoding="utf-8-sig", newline="\r\n")
        sources = [main, work / "LICENSE.txt", work / "THIRD-PARTY-NOTICES.txt", work / "README.txt"]
        if app.label == "Native":
            font = font_license or DESKTOP / "window" / "assets" / "FONT-LICENSE.txt"
            require(font.is_file() and font.stat().st_size > 0, "Missing embedded font license")
            shutil.copyfile(font, work / "FONT-LICENSE.txt")
            sources.append(work / "FONT-LICENSE.txt")
        setup = installer(work, app, version, target, sources)
        archive = work / "portable.zip"
        write_zip(archive, sources)
        outputs = {label + ".exe": setup, label + ".zip": archive}
        checks = {name: sha(file) for name, file in outputs.items()}
        summary = {
            "product": app.name, "version": version, "target": target,
            "binarySha256": sha(main), "sha256": checks, "inventory": inventory,
            "signedByPackager": False,
        }
        report = work / "package.json"
        report.write_text(json.dumps(summary, indent=2) + "\n", encoding="utf-8", newline="\n")
        hashes = work / "checksums"
        hashes.write_text("".join(f"{value}  {key}\n" for key, value in checks.items()), encoding="ascii", newline="\n")
        outputs.update({label + ".json": report, label + ".sha256": hashes})
        for name, artifact in outputs.items():
            os.replace(artifact, out / name)
        return summary


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--runtime", choices=PRODUCTS, required=True)
    parser.add_argument("--exe", type=Path)
    parser.add_argument("--out", type=Path, default=DEFAULT_OUT)
    parser.add_argument("--target", default=TARGET, choices=TARGETS)
    options = parser.parse_args()
    app = PRODUCTS[options.runtime]
    exe = options.exe if options.exe else app.find(options.target)
    project = json.loads((ROOT / "package.json").read_text(encoding="utf-8"))
    require((project["author"], project["license"]) == ("NF Team", "ISC"), "Review license metadata first")
    version = json.loads((ROOT / "client" / "version.json").read_text(encoding="utf-8"))["version"]
    inspect(exe, app.name, version)
    notices = collect(app.workspace / "Cargo.toml", app.package, options.target)
    result = assemble(app, version, exe, options.out, options.target, notices)
    print(json.dumps(result, indent=2))


if __name__ == "__main__":
    main()
