"""Test the actual Tauri/WebKit program in a private Linux desktop.
Run only with a --features bench binary. No pre-existing session, desktop,
profile, network route, key or personal name is used.
"""
import argparse
import json
import os
from pathlib import Path
import signal
import subprocess as sp
import sys
import tempfile
import time

sys.dont_write_bytecode = True
ROOT = Path(__file__).resolve().parents[2]
LAB = ROOT / "scripts" / "performance" / "linux"
OUTPUT = ROOT / "dist" / "tauri-lab"
sys.path.insert(0, str(LAB))
from bench import Events, Fixture, isolate, isolated_desktop, launch, stop, until


def require(value, message):
    if not value:
        raise RuntimeError(message)


def enter():
    if os.getpid() != 1:
        OUTPUT.mkdir(parents=True, exist_ok=True)
        env = {name: os.environ[name] for name in ("PATH", "LD_LIBRARY_PATH") if name in os.environ}
        env.update(LANG="C.UTF-8", TZ="UTC", PYTHONDONTWRITEBYTECODE="1")
        os.execvpe("bwrap", [
            "bwrap", "--die-with-parent", "--ro-bind", "/", "/", "--proc", "/proc",
            "--dev", "/dev", "--tmpfs", "/tmp", "--bind", str(OUTPUT), str(OUTPUT), "--",
            "unshare", "--user", "--map-current-user", "--keep-caps", "--net", "--ipc", "--uts",
            "--pid", "--fork", "--mount-proc", "--kill-child=SIGTERM", "--", "sh", "-ec",
            "ip link set lo up; hostname neko-bench; "
            'exec setpriv --bounding-set=-all --inh-caps=-all --ambient-caps=-all -- "$@"',
            "tauri-lab", sys.executable, "-B", str(Path(__file__).resolve()), *sys.argv[1:]
        ], env)
    isolate()


def renderers(owner):
    # Only PID 1 in this test's private process namespace can enumerate
    # or interrupt a renderer. Exclude zombies awaiting reaping.
    require(os.getpid() == 1 and os.uname().nodename == "neko-bench", "private desktop required")
    candidates = []
    parents = {}
    for status in Path("/proc").glob("[0-9]*/status"):
        try:
            text = status.read_text()
        except (FileNotFoundError, ProcessLookupError):
            continue
        pid = int(status.parent.name)
        fields = dict(line.split(":", 1) for line in text.splitlines() if ":" in line)
        parents[pid] = int(fields["PPid"])
        if fields["Name"].strip().startswith("WebKitWebProces") and not fields["State"].strip().startswith("Z"):
            candidates.append(pid)

    def owned(pid):
        while pid in parents and pid != owner:
            pid = parents[pid]
        return pid == owner

    return [pid for pid in candidates if owned(pid)]


def compare(first, second):
    def picture(name):
        return str(OUTPUT / f"{name}.png")

    result = sp.run(
        ["compare", "-metric", "AE", picture(first), picture(second), "null:"],
        stderr=sp.PIPE, text=True, timeout=10,
    )
    require(result.returncode in (0, 1), "cannot compare isolated captures")
    return float(result.stderr.strip().split()[0])


def exercise(options, desktop, fixture):
    events = Events()
    env = os.environ.copy()
    env["NEKO_BENCH_FD"] = str(events.tx)
    # Xvfb lacks a compositor able to display DMA-BUF surfaces reliably.
    env["WEBKIT_DISABLE_DMABUF_RENDERER"] = "1"
    if options.captures:
        env["WEBKIT_DISABLE_COMPOSITING_MODE"] = "1"
    launch_args = ([options.runner] if options.runner else []) + [options.program]
    client = None

    def capture(name):
        if options.captures and (target := desktop.visible()):
            window, _ = target
            sp.run(["import", "-screen", "-window", str(window), str(OUTPUT / f"{name}.png")], check=True, timeout=8)

    def views():
        return renderers(client.pid)

    def check():
        if client.poll() is not None:
            raise RuntimeError(f"client exited early ({client.returncode})")
        return events.collect()

    def wait(fn, message, timeout=15):
        until(lambda: fn(check()), message, timeout=timeout)

    def ready():
        wait(lambda counts: counts["interactive"] and desktop.visible(), "window never became interactive", 30)
        desktop.prepare(True)
        time.sleep(1)

    def reopen():
        before = events.collect()["interactive"]
        child = launch(launch_args, stderr=None)
        try:
            if child.wait(10) != 0:
                raise RuntimeError("second launch failed")
        finally:
            stop(child)
        try:
            wait(lambda counts: counts["interactive"] > before and desktop.visible(), "window did not resume")
        except Exception:
            print(events.collect(), fixture.stats(), bool(desktop.visible()), flush=True)
            capture("not-resumed")
            raise
        desktop.prepare(True)
        time.sleep(0.8)

    def dismiss():
        before = events.collect()["hidden"]
        desktop.dismiss()
        wait(lambda counts: counts["hidden"] > before and not desktop.visible(), "window remained open")

    def start(*flags):
        return launch(launch_args + list(flags), env=env, pass_fds=(events.tx,), stderr=None)

    def finish():
        desktop.keys("Control_L", "q")
        if client.wait(12) != 0:
            raise RuntimeError("shutdown failed")
        require(not list(Path(os.environ["TMPDIR"]).rglob("neko-webview-*")),
                "the private WebKit directory was not removed")

    try:
        client = start()
        try:
            ready()
        except Exception:
            print(events.collect(), flush=True)
            capture("not-ready")
            raise
        require(fixture.stats()["authorizations"] == 0, "authorization before pairing")
        require(len(views()) == 1, "expected one WebKit renderer")
        capture("local")
        desktop.keys("Control_L", "comma")
        time.sleep(1)
        capture("preferences")
        dismiss()
        reopen()
        capture("restored")
        if options.captures:
            require(compare("preferences", "restored") < 10000, "preferences not restored")
            require(compare("local", "restored") > 20000, "shortcut did not open preferences")
        desktop.keys("Escape")
        time.sleep(0.8)
        if options.probe:
            finish()
        else:
            steps = json.loads((LAB / "web.json").read_text(encoding="utf-8"))
            for index, step in enumerate(steps):
                if step[0] == "type":
                    # XTest can queue a focus change faster than WebKit
                    # consumes text while compiling a second candidate.
                    value = {"origin": fixture.origin, "key": "neko-test-only"}[step[1]]
                    for char in value:
                        desktop._text(char)
                        time.sleep(0.06)
                else:
                    desktop.actions([step], fixture.origin)
                if step[0] != "wait":
                    time.sleep(0.2)
                if index in (1, 8):
                    capture(f"step-{index}")
            try:
                until(lambda: fixture.stats()["confirmed"] > 0, "no confirmed report")
            except Exception:
                print(fixture.stats(), flush=True)
                capture("unconfirmed")
                raise
            time.sleep(0.3)
            capture("confirmed")
            desktop.keys("Control_L", "comma")
            time.sleep(1)
            capture("before-release")
            before = fixture.stats()["confirmed"]
            samples = events.collect()["samplesValid"]
            dismiss()
            time.sleep(23)
            require(not desktop.visible(), "window became visible on its own")
            until(lambda: not views(), "renderer remained after the release delay", timeout=5)
            require(fixture.stats()["confirmed"] >= before + 2, "sharing stalled while hidden")
            require(check()["samplesValid"] >= samples + 4, "sampling stalled while hidden")
            reopen()
            require(len(views()) == 1, "renderer not recreated")
            capture("restored-preferences")
            if options.captures:
                require(compare("confirmed", "before-release") > 20000, "preferences shortcut failed")
                require(compare("before-release", "restored-preferences") < 10000, "new renderer lost position")
            desktop.keys("Escape")
            time.sleep(0.8)
            capture("after-release")
            if options.interrupt:
                if options.interrupt == "renderer":
                    renderer, = views()
                    os.kill(renderer, signal.SIGKILL)
                    until(lambda: not desktop.visible(), "failed renderer retained its window")
                    reopen()
                else:
                    desktop.keys("Control_L", "period")
                time.sleep(0.8)
                paused = fixture.stats()
                capture("paused")
                time.sleep(11)
                require(fixture.stats() == paused, "reports continued after pause")
            finish()
            expected = 0 if options.interrupt else 1
            require(fixture.stats()["exits"] == expected, "wrong lifecycle notification count")
            completed = fixture.stats()
            prior = events.collect()
            client = start("--background")
            wait(lambda counts: counts["samplesValid"] > prior["samplesValid"], "background stalled")
            require(not desktop.visible() and not views(), "background started a renderer")
            reopen()
            require(fixture.stats() == completed, "background restarted sharing")
            finish()
            require(fixture.stats() == completed, "background sent an exit notification")
        result = {
            "events": events.collect(), "fixture": fixture.stats(),
            "probe": options.probe, "interrupt": options.interrupt,
        }
        require(result["events"]["quit"] == (1 if options.probe else 2), "missing clean shutdown")
        require(result["fixture"]["images"] == 0, "unexpected image submission")
        return result
    finally:
        if client is not None:
            stop(client)
        events.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("program", type=lambda p: Path(p).resolve(strict=True))
    parser.add_argument("--runner", type=lambda p: Path(p).resolve(strict=True))
    parser.add_argument("--captures", action="store_true")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--probe", action="store_true", help="only test open, restore and quit")
    mode.add_argument("--interrupt", choices=("key", "renderer"), help="verify pausing after restore")
    options = parser.parse_args()
    enter()
    scenario = "probe" if options.probe else options.interrupt or "standard"
    result_path = OUTPUT / f"{scenario}.json"
    result_path.write_text('{"status":"incomplete"}\n', encoding="utf-8")
    with tempfile.TemporaryDirectory(prefix="neko-tauri-") as folder:
        root = Path(folder)
        profile = root / "fixture"
        profile.mkdir(mode=0o700)
        os.environ["NEKO_NEXT_HOME"] = str(profile)
        with isolated_desktop(root) as (desktop, _), Fixture() as fixture:
            result = exercise(options, desktop, fixture)
    result_path.write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(result))


if __name__ == "__main__":
    main()
