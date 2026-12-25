"""Private SNI observer outside the Tauri smoke test's renderer PID namespace."""
from pathlib import Path
import json
import os
import re
import subprocess as sp
import sys
import tempfile

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "performance" / "sni"))
from watcher import Watcher, require, session


class RestartWatcher(Watcher):
    """Allow the post-quit --background start, never two concurrent owners."""

    def __init__(self, connection, program):
        super().__init__(connection, program)
        self.registrations = 0
        self.owner_process = None

    def register(self, conn, sender, path, interface, method, params, reply):
        previous = self.item
        if previous and sender != previous[0]:
            try:
                if (not self.bus("NameHasOwner", "(s)", previous[0])
                        and self.owner_process is not None and not self.owner_process.exists()):
                    self.item = None
            except Exception:
                # Keep the previous owner. The normal duplicate check rejects
                # the new registration when we cannot confirm disconnection.
                self.error = True
        super().register(conn, sender, path, interface, method, params, reply)
        if self.item and previous != self.item and not self.error:
            # The smoke driver waits for the first host to be reaped.
            # A disconnected sender from a still-running host cannot replace it.
            try:
                pid = self.bus("GetConnectionUnixProcessID", "(s)", sender)
                self.owner_process = Path("/proc") / str(pid)
                self.registrations += 1
            except Exception:
                self.error = True


def main(program, name, *args):
    require(os.uname().nodename == "neko-panel" and os.environ.get("HOME") == "/tmp"
            and not {"DISPLAY", "DBUS_SESSION_BUS_ADDRESS"}.intersection(os.environ), "private panel required")
    mounts = Path("/proc/self/mountinfo").read_text()
    for folder in ("/tmp", "/run"):
        require(re.search(rf"(?m)^\S+ \S+ \S+ \S+ {folder} [^\n]* - tmpfs ", mounts),
                "private temporary mounts required")
    require([v["ifname"] for v in json.loads(sp.check_output(["ip", "-j", "link", "show"]))] == ["lo"],
            "outer network not isolated")
    require(program.name == "NekoNextTauri" and program.is_file(), "unexpected executable")
    require(name in {"standard.json", "key.json", "renderer.json", "probe.json", "pair-race.json"},
            "unexpected smoke case")
    output = HERE.parents[1] / "dist" / "tauri-lab" / name
    output.write_text('{"status":"incomplete"}\n', encoding="utf-8")
    with (tempfile.TemporaryDirectory(dir="/tmp", prefix="neko-sni-") as folder,
          session(Path(folder)) as (address, conn, _),
          RestartWatcher(conn, program).serve() as panel):
        child = sp.run([
            "unshare", "--user", "--map-current-user", "--keep-caps", "--net", "--ipc", "--uts",
            "--pid", "--fork", "--mount-proc", "--kill-child=SIGTERM", "--", "sh", "-ec",
            "ip link set lo up; hostname neko-bench; "
            'exec setpriv --bounding-set=-all --inh-caps=-all --ambient-caps=-all -- "$@"',
            "tauri-lab", sys.executable, "-IB", HERE / "smoke.py", *args,
        ], env=dict(os.environ, NEKO_LAB_SESSION=address), stdin=sp.DEVNULL,
            stdout=sp.PIPE, text=True, timeout=240)
        if child.returncode:
            print(child.stdout, end="", file=sys.stderr)
            raise SystemExit(child.returncode)
        result = json.loads(child.stdout)
        require(not panel.error and panel.item and panel.registrations == result["events"]["quit"],
                "each full start must register its own tray")
        require(not panel.bus("NameHasOwner", "(s)", panel.item[0])
                and not panel.owner_process.exists(), "last tray host is still alive")
    output.write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(result))


if __name__ == "__main__":
    os.umask(0o077)
    main(Path(sys.argv[1]), *sys.argv[2:])
