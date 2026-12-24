"""Smoke-test the Windows GNU background host in a disposable Wine prefix.

Requires Linux with Bubblewrap, MinGW, the windows-gnu Rust target, Wine,
Xvfb and xauth. Build the shared web assets from the repository root first.
"""
import json
import os
from pathlib import Path
import shutil
import subprocess as sp
import sys
import tempfile

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
OUTPUT = ROOT / "dist" / "tauri-lab"
TARGET = "x86_64-pc-windows-gnu"
STEPS = ["background", "session", "power", "single-instance", "stopped"]


def build(lab):
    # Use Cargo's actual outputs for the application and its existing Win32
    # bindings. No guessed fingerprints, new feature, dependency or manifest.
    result = sp.run(
        ["cargo", "build", "--locked", "--target", TARGET, "--quiet",
         "--message-format=json-render-diagnostics"],
        cwd=ROOT / "native" / "desktop" / "tauri", stdout=sp.PIPE, text=True, check=True,
    )
    paths = set()
    program = bindings = None
    for line in result.stdout.splitlines():
        event = json.loads(line)
        if event["reason"] == "compiler-artifact":
            if event["target"]["name"] == "NekoNextTauri" and event["executable"]:
                program = Path(event["executable"])
            for path in map(Path, event["filenames"]):
                paths.add(f"dependency={path.parent}")
                if (path.suffix == ".rlib" and event["target"]["name"] == "windows_sys"
                        and event["package_id"].endswith("windows-sys@0.59.0")):
                    bindings = path
        elif event["reason"] == "build-script-executed":
            paths.update(event["linked_paths"])
    if not program or not bindings:
        raise RuntimeError("Cargo did not produce the Windows host and bindings")
    shutil.copy(program, lab / "NekoNextTauri.exe")
    shutil.copy(program.with_name("WebView2Loader.dll"), lab)
    sp.run(
        ["rustc", "--edition=2024", "--target", TARGET, "--extern", f"windows_sys={bindings}",
         *(f"-L{path}" for path in sorted(paths)), HERE / "windows.rs", "-o", lab / "test.exe"],
        check=True,
    )


def verify():
    lab = Path.cwd()
    links = json.loads(sp.check_output(["ip", "-j", "link", "show"]))
    if (lab.parent != OUTPUT or not lab.name.startswith("neko-wine-") or
            os.uname().nodename != "neko-wine-lab" or
            [link["ifname"] for link in links] != ["lo"] or
            lab.name != os.environ.get("NEKO_TEST_WINE") or
            Path(os.environ["WINEPREFIX"]) != lab / "hive" or (lab / "hive").exists()):
        raise RuntimeError("fresh private Wine prefix and isolated network required")
    wine = os.environ.get("WINELOADER") or shutil.which("wine64") or "wine"
    server = os.environ.get("WINESERVER", "wineserver")
    start = ["xvfb-run", "-a", "-s", "-screen 0 1024x768x24 -nolisten tcp", wine]
    init = [*start, "wineboot.exe", "--init"]
    options = dict(check=True, timeout=60, text=True)
    try:
        try:
            sp.run(init, capture_output=True, **options)
        except sp.CalledProcessError as error:
            # An unpacked Debian Wine may be missing the MinGW zlib link.
            dest = lab / "hive/drive_c/windows/system32/zlib1.dll"
            if error.returncode != 53 or not os.environ.get("WINEROOT") or dest.exists() or dest.is_symlink():
                raise
            sp.run([server, "-w"], **options)
            shutil.copy(Path(os.environ["WINEROOT"]) / "x86_64-w64-mingw32/lib/zlib1.dll", dest)
            sp.run(init, capture_output=True, **options)
        sp.run([server, "-w"], **options)
        (lab / "hive/drive_c/neko-host-smoke").write_text(lab.name, encoding="ascii")
        result = sp.run([*start, "test.exe"], stdout=sp.PIPE, **options)
    finally:
        sp.run([server, "-w"], **options)
    if result.stdout.splitlines() != STEPS:
        raise RuntimeError("incomplete Windows message sequence")
    registry = (lab / "hive/user.reg").read_bytes().lower()
    if not registry or b"nekonextrust" in registry:
        raise RuntimeError("unexpected startup state")
    print(json.dumps({"target": TARGET, "steps": [*STEPS, "clean"]}))


def run(lab):
    build(lab)
    home = lab / "home"
    home.mkdir(mode=0o700)
    env = {name: os.environ[name] for name in (
        "PATH", "LD_LIBRARY_PATH", "WINEDLLPATH", "WINESERVER", "WINELOADER", "WINEROOT",
    ) if name in os.environ}
    env.update(
        LANG="C.UTF-8", HOME=str(home), WINEPREFIX=str(lab / "hive"), WINEARCH="win64",
        WINEDEBUG="-all", WINEDLLOVERRIDES="mscoree,mshtml,winemenubuilder.exe=d",
        NEKO_TEST_WINE=lab.name, XDG_CONFIG_HOME=str(home / "config"),
        XDG_DATA_HOME=str(home / "data"), XDG_CACHE_HOME=str(home / "cache"),
    )
    result = sp.run(
        ["bwrap", "--unshare-net", "--unshare-ipc", "--unshare-pid",
         "--unshare-uts", "--hostname", "neko-wine-lab", "--die-with-parent",
         "--ro-bind", "/", "/", "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp",
         "--bind", lab, lab, "--chdir", lab, "--", sys.executable, "-B", HERE / "wine.py", "--inner"],
        env=env, stdout=sp.PIPE, text=True, check=True, timeout=160,
    )
    return json.loads(result.stdout)


if __name__ == "__main__":
    if not sys.platform.startswith("linux"):
        raise SystemExit("This isolated Wine test needs Linux")
    if sys.argv[1:] == ["--inner"]:
        verify()
    else:
        OUTPUT.mkdir(parents=True, exist_ok=True)
        result_path = OUTPUT / "wine.json"
        result_path.write_text('{"status":"incomplete"}\n', encoding="utf-8")
        with tempfile.TemporaryDirectory(prefix="neko-wine-", dir=OUTPUT) as folder:
            report = run(Path(folder))
        result_path.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
        print(report)
