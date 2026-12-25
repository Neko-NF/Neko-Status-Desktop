"""Compile both electron-builder hooks and exercise synthetic cases in private Wine."""
import os
from pathlib import Path
import shutil
import socket
import subprocess
import sys
import tempfile

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
CASES = {
    "old": [], "new": [], "main-exits": [], "other": [], "same-size": [], "cancel": [],
    "extra": [], "missing": [], "unregistered": [], "bad-record": [],
    "expand": [], "unterminated": [], "machine": [], "moved": [],
    "update": ["--updated"], "replacement": ["/KEEP_APP_DATA", "--delete-app-data"],
}
BLOCKED = {"agent-busy", "inner-busy", "wrong-object"}


def compile_hooks():
    includes = ROOT / "node_modules/app-builder-lib/templates/nsis/include"
    for flags in ([], ["-DBUILD_UNINSTALLER"], ["-DBUILD_UNINSTALLER", "-DRUNTIME"]):
        subprocess.run([
            "makensis", "-WX", "-V2", "-INPUTCHARSET", "UTF8", "-NOCD",
            f"-DSOURCE={ROOT / 'build/installer.nsh'}", f'-X!addincludedir "{includes}"',
            *flags, HERE / "fixture.nsi",
        ], check=True, timeout=20)
    print("x86 installer + uninstaller and x64 test fixture compiled")


def run(folder):
    if (os.getpid() != 1 or [n for _, n in socket.if_nameindex()] != ["lo"]
            or {"HOME", "DISPLAY", "XAUTHORITY", "WINEPREFIX", "DBUS_SESSION_BUS_ADDRESS"} & os.environ.keys()):
        raise RuntimeError("an isolated process, network and environment are required")
    prefix = folder / "wine"
    os.chdir(folder)
    os.environ.update(
        HOME=str(folder), WINEPREFIX=str(prefix), WINEARCH="win64", WINEDEBUG="-all",
        WINEDLLOVERRIDES="mscoree,mshtml,winemenubuilder.exe=d",
    )
    compile_hooks()
    wine = os.environ.get("WINELOADER") or shutil.which("wine64") or "wine"
    server = os.environ.get("WINESERVER", "wineserver")
    try:
        init = [wine, "wineboot.exe", "--init"]
        boot = subprocess.run(init, timeout=70, capture_output=True)
        subprocess.run([server, "-w"], check=True, timeout=40)
        if boot.returncode == 53 and os.environ.get("WINEROOT"):
            # Only the unpacked Debian loader may need this local runtime.
            dll = prefix / "drive_c/windows/system32/zlib1.dll"
            if dll.is_symlink() or dll.exists():
                boot.check_returncode()
            shutil.copy(Path(os.environ["WINEROOT"]) / "x86_64-w64-mingw32/lib/zlib1.dll", dll)
            subprocess.run(init, timeout=70, check=True, capture_output=True)
            subprocess.run([server, "-w"], check=True, timeout=40)
        else:
            boot.check_returncode()
        (prefix / "drive_c/neko-synthetic-installer-probe").touch(exist_ok=False)
        for case in [*CASES, *sorted(BLOCKED)]:
            expected = 2 if case in BLOCKED else 0
            result = subprocess.run(
                [wine, folder / "probe.exe", "/S", *CASES.get(case, [])],
                env={**os.environ, "NEKO_TEST_CASE": case}, timeout=35,
            )
            if result.returncode != expected:
                raise RuntimeError(f"{case} returned {result.returncode}, expected {expected}")
            print("ok", case, flush=True)
    finally:
        subprocess.run([server, "-w"], timeout=45, check=True)
        os.chdir(folder.parent)


if __name__ == "__main__":
    if not sys.platform.startswith("linux"):
        raise SystemExit("Requires Linux unshare, NSIS 3.11+ and 64-bit Wine")
    if sys.argv[1:] != ["--isolated"]:
        keys = ["PATH", "LD_LIBRARY_PATH", "WINEROOT", "WINELOADER", "WINESERVER", "WINEDLLPATH", "NSISDIR"]
        os.execvpe("unshare", [
            "unshare", "--user", "--map-current-user", "--net", "--ipc", "--pid",
            "--fork", "--mount-proc", "--kill-child=SIGTERM", sys.executable, "-IBu",
            str(HERE / "check.py"), "--isolated",
        ], {key: os.environ[key] for key in keys if key in os.environ})
    with tempfile.TemporaryDirectory(prefix="neko-installer-") as temp:
        run(Path(temp))
