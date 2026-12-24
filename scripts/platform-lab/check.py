"""Exercise the Windows startup and handoff code in a fresh Wine prefix.

Usage on Linux: python3 scripts/platform-lab/check.py
Needs stable Rust with the Windows GNU target, MinGW, Wine, xauth and xvfb-run.
No application profile, system Wine prefix or real login key is used.
"""
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
OUTPUT = ROOT / "dist" / "platform-lab"
TARGET = "x86_64-pc-windows-gnu"
CHECKS = [
    "startup-registered",
    "other-process-blocked",
    "legacy-login-detected",
    "startup-removed-and-mutex-reclaimed",
]


def build(binary):
    # Cargo reports both host proc-macro paths and target import libraries.
    # Consume that list to avoid guessing target/ layouts or editing a manifest.
    result = subprocess.run(
        ["cargo", "build", "-p", "neko-core", "--target", TARGET, "--locked",
         "--message-format=json-render-diagnostics", "--quiet"],
        cwd=ROOT / "native" / "desktop", stdout=subprocess.PIPE, text=True, check=True,
    )
    paths = set()
    core = None
    for line in result.stdout.splitlines():
        event = json.loads(line)
        if event["reason"] == "compiler-artifact":
            for filename in event["filenames"]:
                file = Path(filename)
                paths.add(f"dependency={file.parent}")
                if file.suffix == ".rlib" and event["target"]["name"] == "neko_core":
                    core = file
        elif event["reason"] == "build-script-executed":
            paths.update(event["linked_paths"])
    if core is None:
        raise RuntimeError("Cargo did not produce a core library")
    subprocess.run(
        ["rustc", "--edition=2024", "--target", TARGET, "--extern", f"neko_core={core}",
         *(f"-L{p}" for p in sorted(paths)), HERE / "probe.rs", "-o", binary], check=True,
    )


def run(sandbox):
    lab = Path(sandbox).resolve()
    binary = lab / "Neko Lab.exe"
    build(binary)
    (lab / "legacy").mkdir()
    (lab / "home").mkdir()
    shutil.copy(binary, lab / "legacy" / "NekoStatusDev.exe")
    env = os.environ.copy()
    for name in ("TMPDIR", "NEKO_NEXT_HOME", "DISPLAY", "XAUTHORITY"):
        env.pop(name, None)
    env.update({
        "NEKO_PRIVATE_WINE_LAB": lab.name, "HOME": str(lab / "home"),
        "WINEPREFIX": str(lab / "hive"), "WINEARCH": "win64", "WINEDEBUG": "-all",
        "WINEDLLOVERRIDES": "mscoree,mshtml,winemenubuilder.exe=d",
        "XDG_CONFIG_HOME": str(lab / "home" / "config"),
        "XDG_CACHE_HOME": str(lab / "home" / "cache"),
        "XDG_DATA_HOME": str(lab / "home" / "data"),
    })
    wine = env.get("WINELOADER") or shutil.which("wine64") or "wine"
    server = env.get("WINESERVER", "wineserver")
    private_display = ["xvfb-run", "-a", "-n", "145", "-s", "-screen 0 640x480x24 -nolisten tcp"]
    kwargs = {"env": env, "cwd": lab, "timeout": 90, "check": True}
    if (lab / "hive").exists():
        raise RuntimeError("An unused Wine prefix is required")
    init = [*private_display, wine, "wineboot.exe", "--init"]
    bootstrap = "standard"
    try:
        try:
            subprocess.run(init, capture_output=True, **kwargs)
        except subprocess.CalledProcessError as error:
            # An unpacked 64-bit Debian Wine installation may lack the
            # packaged MinGW DLL symlink. Retry only that known failure.
            runtime = lab / "hive" / "drive_c" / "windows" / "system32" / "zlib1.dll"
            if error.returncode != 53 or not env.get("WINEROOT") or runtime.is_symlink() or runtime.exists():
                raise
            zlib = Path(env["WINEROOT"]) / "x86_64-w64-mingw32" / "lib" / "zlib1.dll"
            if not zlib.is_file():
                raise
            subprocess.run([server, "-w"], **kwargs)
            shutil.copy(zlib, runtime)
            bootstrap = "local-mingw-zlib"
            subprocess.run(init, capture_output=True, **kwargs)
        subprocess.run([server, "-w"], **kwargs)
        marker = lab / "hive" / "drive_c" / "neko-private-platform-test"
        marker.write_text(lab.name, encoding="utf-8")
        result = subprocess.run(
            [*private_display, wine, binary], stdout=subprocess.PIPE, text=True, **kwargs,
        )
    finally:
        subprocess.run([server, "-w"], **kwargs)
    if result.stdout.splitlines() != CHECKS:
        raise RuntimeError("The Windows probe did not finish every check")
    registry = (lab / "hive" / "user.reg").read_bytes().lower()
    if not registry or any(key in registry for key in (b"nekonextrust", b"nekostatuspresenceagentdev")):
        raise RuntimeError("Unexpected registry residue")
    return {
        "target": TARGET,
        "fixture": "disposable-wine",
        "bootstrap": bootstrap,
        "passed": [*CHECKS, "hive-clean"],
    }


def main():
    if not sys.platform.startswith("linux"):
        raise SystemExit("Run only under Linux with a private Wine prefix")
    OUTPUT.mkdir(parents=True, exist_ok=True)
    verification = OUTPUT / "verification.json"
    verification.write_text('{"status": "incomplete"}\n', encoding="utf-8")
    with tempfile.TemporaryDirectory(dir=OUTPUT, prefix="neko-wine-") as sandbox:
        result = run(sandbox)
    report = json.dumps(result, indent=2) + "\n"
    verification.write_text(report, encoding="utf-8")
    print(report, end="")


if __name__ == "__main__":
    main()
