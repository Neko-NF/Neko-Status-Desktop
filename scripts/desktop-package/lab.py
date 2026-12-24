"""Compile inert packages and exercise them only inside a fresh, private Wine hive."""
from __future__ import annotations

from contextlib import contextmanager
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time
from zipfile import ZipFile

sys.dont_write_bytecode = True
from build import ROOT, PRODUCTS, sha, verify_crc
from fixtures import INITIAL, NEXT, lab_resources, package

OUT = ROOT / "dist" / "desktop-lab"
APP = PRODUCTS["native"]
TAURI = PRODUCTS["tauri"]
RUN = r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run"
UNINSTALL = r"HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall"
SHELL = r"HKCU\Software\Microsoft\Windows\CurrentVersion\Explorer"


def must(condition, label):
    if not condition:
        raise RuntimeError(f"Package verification failed ({label})")


def wait_for(test, deadline=15):
    end = time.monotonic() + deadline
    while not test():
        if time.monotonic() >= end:
            raise RuntimeError("Timed out waiting for the isolated process")
        time.sleep(0.05)


def windows(path: Path, drive: Path) -> str:
    return "C:\\" + str(path.relative_to(drive)).replace("/", "\\")


class Wine:
    def __init__(self, lab):
        self.lab = lab
        self.prefix = lab / "hive"
        self.drive = self.prefix / "drive_c"
        self.wine = os.environ.get("WINELOADER") or shutil.which("wine64") or "wine"
        self.server = os.environ.get("WINESERVER") or "wineserver"
        self.checks = []
        must(not self.prefix.exists() and os.environ["WINEPREFIX"] == str(self.prefix)
             and os.environ["HOME"] == str(lab / "home")
             and os.environ.get("NEKO_DISPOSABLE_PACKAGE") == lab.name,
             "unused private prefix required")

    def run(self, *command, code=0, timeout=40, stop=None):
        # Background Wine services may inherit pipe ends. Use a local file so
        # the harness waits only for the invoked process, not the entire hive.
        with tempfile.TemporaryFile(dir=self.lab) as output:
            result = subprocess.run([self.wine, *command], cwd=self.lab, timeout=timeout,
                                    env=dict(os.environ, NEKO_PACKAGE_BREAK=stop) if stop else None,
                                    stdin=subprocess.DEVNULL, stdout=output, stderr=subprocess.DEVNULL)
            output.seek(0)
            result.stdout = output.read()
        if code is not None and result.returncode != code:
            raise RuntimeError(f"Unexpected status for {Path(command[0]).name}: {result.returncode}, expected {code}")
        return result

    def control(self, *args):
        subprocess.run([self.server, *args], check=True, timeout=60, cwd=self.lab)

    def init(self):
        status = self.run("wineboot.exe", "--init", code=None, timeout=100).returncode
        if status == 53 and os.environ.get("WINEROOT"):
            # Some unpacked Debian Wine installations lack this DLL symlink.
            dll = self.drive / "windows" / "system32" / "zlib1.dll"
            source = Path(os.environ["WINEROOT"]) / "x86_64-w64-mingw32" / "lib" / "zlib1.dll"
            must(source.is_file() and not dll.is_symlink() and not dll.exists(), "bootstrap runtime")
            self.control("-w")
            shutil.copyfile(source, dll)
            self.run("wineboot.exe", "--init", timeout=100)
        else:
            must(status == 0, "Wine bootstrap")
        self.control("-w")
        self.control("-p120")
        (self.drive / "neko-private-package-test").write_text(self.lab.name, encoding="utf-8")
        self.sandbox = self.drive / "打包验证 目录"
        self.sandbox.mkdir()
        self.local = self.sandbox / "本地应用"
        self.local.mkdir()
        self.roaming = self.sandbox / "个人配置"
        self.roaming.mkdir()
        self.menu = self.roaming / "起始菜单"
        self.menu.mkdir()
        for section in ("Shell Folders", "User Shell Folders"):
            for name, directory in (("Local AppData", self.local), ("AppData", self.roaming),
                                    ("Programs", self.menu)):
                self.set_value(SHELL + "\\" + section, name, windows(directory, self.drive))
        self.bin = self.local / "Programs" / APP.name
        self.tauri = self.local / "Programs" / TAURI.name
        self.old = self.sandbox / "initial.exe"
        self.new = self.sandbox / "next.exe"
        self.second = self.sandbox / "webview.exe"
        for source, target in [("initial", self.old), ("next", self.new), ("tauri", self.second)]:
            shutil.copyfile(self.lab / (source + ".exe"), target)
        self.lock = self.sandbox / "lock.exe"
        shutil.copyfile(self.lab / "lock.exe", self.lock)
        shutil.copytree(self.lab / "damaged", self.sandbox / "damaged")

    def set_value(self, key, name, data, kind="REG_SZ"):
        self.run("reg.exe", "add", key, "/v", name, "/t", kind, "/d", data, "/f")

    def get(self, key, name):
        result = self.run("reg.exe", "query", key, "/v", name, code=None)
        return result.stdout if result.returncode == 0 else None

    def check(self, condition, name):
        must(condition, name)
        self.checks.append(name)
        print(f"OK  {name}", flush=True)

    @contextmanager
    def hold(self, target):
        value = windows(target, self.drive) if isinstance(target, Path) else target
        ready = self.drive / "neko-package-ready"
        with subprocess.Popen([self.wine, self.lock, value], cwd=self.lab, stdin=subprocess.PIPE,
                              stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL) as child:
            try:
                wait_for(lambda: ready.is_file() or child.poll() is not None)
                must(child.poll() is None, "fixture lock")
                yield
            finally:
                child.communicate(b"\n", timeout=10)
                must(child.returncode == 0, "fixture release")
                ready.unlink()

    def remove(self, path):
        # NSIS copies its uninstaller to a temporary directory, so the first
        # process may return before the private child has finished.
        file = path / "Uninstall.exe"
        self.run(file, "/S")
        wait_for(lambda: not file.exists() and not (path / ".neko-package").exists())

    def transactions(self, key, link):
        """Exit the private helper after actual mutations, then retry in a new process."""
        self.run(self.new, "/S")
        source = self.sandbox / "transactions"
        shutil.copytree(self.bin, source)
        # The actual NSIS shortcuts can be byte-identical. Make the probe
        # input distinct so both directory and shortcut restoration are
        # observable. No test ever launches this synthetic shortcut.
        with (source / ".menu.lnk").open("ab") as fixture:
            fixture.write(b"\0different private fixture")
        probe = source / "probe.exe"
        shutil.copyfile(self.lab / "probe.exe", probe)
        self.remove(self.bin)
        previous = self.bin.parent / f".{APP.key}-previous"
        pending = self.bin.parent / f".{APP.key}-pending"
        journal = self.bin.parent / f".{APP.key}-transaction"
        menu_temp = self.menu / f".{APP.key}-menu.tmp"
        paths = (previous, pending, journal, menu_temp)
        exe = self.bin / APP.exe
        old_hash = sha(self.lab / "initial" / "source" / APP.exe)
        new_hash = sha(source / APP.exe)

        def stop(label):
            self.run(probe, "install", windows(self.bin, self.drive), stop=label, code=83)

        def recovered(version, label):
            # Exit before staging another copy. A successful repair install
            # must not be allowed to hide a partial rollback.
            stop("recovered")
            result = self.run("reg.exe", "query", key, code=None)
            ok = not any(path.exists() for path in paths)
            if version:
                ok = (ok and result.returncode == 0 and version.encode() in result.stdout
                      and len([line for line in result.stdout.splitlines() if b"REG_" in line]) == 9
                      and sha(exe) == (old_hash if version == INITIAL else new_hash)
                      and sha(link) == sha(self.bin / ".menu.lnk"))
            else:
                ok = ok and result.returncode == 1 and not link.exists() and not self.bin.exists()
            self.check(ok, label)

        # For updates only DisplayVersion differs in an existing full
        # registration. For new installs all nine fields must be written.
        writes = ("record-open", "DisplayName", "DisplayVersion", "Publisher", "InstallLocation",
                  "DisplayIcon", "UninstallString", "QuietUninstallString", "NoModify", "NoRepair")
        for upgrade in (False, True):
            name = "upgrade" if upgrade else "fresh"
            prior = INITIAL if upgrade else None
            before = ("staged", "prepared") + (("prior-parked",) if upgrade else ())
            before += ("new-visible", "menu-ready", "menu")
            rollback = ("rollback-parked", "rollback-files", "rollback-record")
            rollback += (("rollback-menu-ready",) if upgrade else ()) + ("rollback-menu", "rollback-cleanup")
            for point in before + writes + ("registration", "commit-cleanup") + rollback:
                if upgrade and not self.bin.exists():
                    self.run(self.old, "/S")
                stop(point)
                committed = point in ("registration", "commit-cleanup") or point in writes[2 if upgrade else -1:]
                recovered(NEXT if committed else prior, f"recover-{name}-{point}")
                if committed:
                    self.remove(self.bin)
        self.remove(self.bin)

        # A second interruption in rollback must still leave enough information.
        stop("DisplayName")
        for point in ("rollback-parked", "rollback-files", "rollback-record", "rollback-menu"):
            stop(point)
        recovered(None, "repeated-interruption-during-rollback")

        # Check that the production uninstaller helper reports success
        # when rollback itself removes this interrupted first installation.
        stop("DisplayName")
        marker = journal.read_bytes()
        journal.unlink()
        self.run(self.new, "/S", code=11)
        self.check(self.get(key, "DisplayName") and sha(exe) == new_hash and link.is_file(),
                   "preserve-interrupted-record-without-evidence")
        journal.write_bytes(marker)
        self.run(self.sandbox / "damaged" / "stage.exe", "uninstall", windows(self.bin, self.drive))
        recovered(None, "uninstall-after-incomplete-first-registration")

        stop("menu-ready")
        temporary = menu_temp.read_bytes()
        menu_temp.write_bytes(b"external temporary shortcut")
        self.run(self.new, "/S", code=15)
        self.check(menu_temp.read_bytes() == b"external temporary shortcut" and journal.exists()
                   and sha(exe) == new_hash and not link.exists(), "preserve-changed-temporary-shortcut")
        menu_temp.write_bytes(temporary)
        recovered(None, "repair-temporary-shortcut")

        # Non-prefix values and foreign children must never be claimed as
        # partial records, even in the presence of a valid journal.
        stop("DisplayName")
        for field, value, kind in [("Foreign", "preserve", "REG_SZ"), ("NoRepair", "1", "REG_DWORD")]:
            self.set_value(key, field, value, kind)
            before = self.get(key, field)
            self.run(self.new, "/S", code=15)
            self.check(before and self.get(key, field) == before and journal.exists() and sha(exe) == new_hash,
                       f"reject-partial-record-{field}")
            self.run("reg.exe", "delete", key, "/v", field, "/f")
        child = key + r"\Other"
        self.set_value(child, "Foreign", "preserve")
        self.run(self.new, "/S", code=15)
        self.check(b"preserve" in self.get(child, "Foreign") and journal.exists(), "reject-partial-record-child")
        self.run("reg.exe", "delete", child, "/f")
        recovered(None, "repair-after-foreign-record-resolved")

        # An invalid transaction and a changed menu must survive untouched.
        self.run(self.old, "/S")
        stop("menu")
        marker, shortcut = journal.read_bytes(), link.read_bytes()
        journal.write_bytes(marker.replace(b"neko-transaction-v1", b"other-transaction"))
        self.run(self.new, "/S", code=15)
        self.check(journal.read_bytes().startswith(b"other-") and link.read_bytes() == shortcut
                   and previous.is_dir() and sha(exe) == new_hash, "preserve-foreign-journal")
        swapped = marker.replace(sha(self.bin / ".neko-package").encode(), sha(previous / ".neko-package").encode())
        journal.write_bytes(swapped)
        self.run(self.new, "/S", code=15)
        self.check(journal.read_bytes() == swapped != marker and sha(exe) == new_hash
                   and sha(previous / APP.exe) == old_hash, "preserve-mismatched-receipts")
        journal.write_bytes(marker)
        link.write_bytes(b"foreign shortcut")
        self.run(self.new, "/S", code=15)
        self.check(link.read_bytes() == b"foreign shortcut" and journal.read_bytes() == marker
                   and previous.is_dir() and sha(exe) == new_hash, "preserve-foreign-recovery-shortcut")
        link.write_bytes(shortcut)
        recovered(INITIAL, "repair-after-foreign-shortcut-resolved")

        # Interrupt the rewrite of the old registration itself and then
        # interrupt staging of the old menu before the final rename.
        stop("rollback-parked")
        stop("DisplayVersion")
        stop("rollback-menu-ready")
        recovered(INITIAL, "repeated-interruption-restoring-old-entries")

        # A repair that fails must preserve intentionally missing entries.
        link.unlink()
        self.run("reg.exe", "delete", key, "/f")
        stop("rollback-parked")
        stop("recovered")
        self.check(not link.exists() and self.run("reg.exe", "query", key, code=None).returncode == 1
                   and sha(exe) == old_hash and not any(path.exists() for path in paths),
                   "preserve-originally-absent-entries")
        self.run(self.old, "/S")

        # Reproduce a pre-journal rollback after the incoming root was
        # parked but before the previous root and external entries returned.
        stop("rollback-parked")
        journal.unlink()
        recovered(INITIAL, "recover-legacy-parked-upgrade")
        self.run(self.new, "/S")
        self.check(sha(exe) == new_hash and NEXT.encode() in self.get(key, "DisplayVersion"),
                   "reinstall-after-legacy-rollback")
        self.remove(self.bin)

        # A partial pre-existing key without transaction evidence is not ours.
        self.set_value(key, "DisplayName", APP.name)
        self.run(self.new, "/S", code=11)
        self.check(self.get(key, "DisplayName") and not self.bin.exists() and not link.exists(),
                   "reject-preexisting-partial-record")
        self.run("reg.exe", "delete", key, "/f")

    def test(self):
        profiles = [self.roaming / "Neko Next Rust" / "profile.v1.json",
                    self.roaming / "neko-status-desktop" / "neko-config.json"]
        sentinel = b'{"fixture":"preserve"}'
        for profile in profiles:
            profile.parent.mkdir()
            profile.write_bytes(sentinel)
        native_key = UNINSTALL + "\\" + APP.key
        tauri_key = UNINSTALL + "\\" + TAURI.key
        exe = self.bin / APP.exe
        link = self.menu / (APP.name + ".lnk")
        startup = "NekoNextRust"
        self.set_value(RUN, "NekoStatusPresenceAgent", "legacy-fixture")
        self.transactions(native_key, link)
        self.bin.mkdir(parents=True)
        alien = self.bin / "user.txt"
        alien.write_bytes(sentinel)
        self.run(self.old, "/S", code=11)
        self.check(alien.read_bytes() == sentinel and not exe.exists(), "reject-foreign-directory")
        alien.unlink()
        self.bin.rmdir()

        unrelated = self.sandbox / "其他 应用"
        unrelated.mkdir()
        self.run(self.old, "/S", "/D=" + windows(unrelated, self.drive))
        self.check(exe.is_file() and not any(unrelated.iterdir()), "fixed-user-root-chinese-spaces")
        self.check(link.is_file() and sha(link) == sha(self.bin / ".menu.lnk"), "shortcut-byte-match")
        self.check(INITIAL.encode() in self.get(native_key, "DisplayVersion"), "registered-version")
        self.check(self.get(RUN, startup) is None, "startup-off-by-default")
        self.run(self.old, "/S")
        old = sha(exe)
        self.check(old == sha(self.lab / "initial" / "source" / APP.exe), "repeat-install")
        previous = self.bin.parent / f".{APP.key}-previous"
        pending = self.bin.parent / f".{APP.key}-pending"
        pending.mkdir()
        foreign = pending / "notes.txt"
        foreign.write_bytes(sentinel)
        self.run(self.new, "/S", code=15)
        self.check(foreign.read_bytes() == sentinel and sha(exe) == old, "preserve-unowned-recovery-path")
        foreign.unlink()
        pending.rmdir()
        self.run(self.sandbox / "damaged" / "stage.exe", "install", windows(self.bin, self.drive), code=12)
        self.check(sha(exe) == old and not pending.exists(), "damaged-staged-payload")
        self.run(self.sandbox / "damaged" / "stage.exe", "install", windows(unrelated, self.drive), code=16)
        self.check(not any(unrelated.iterdir()), "helper-rejects-custom-root")

        readme = self.bin / "README.txt"
        original = readme.read_bytes()
        readme.write_bytes(sentinel)
        self.run(self.new, "/S", code=11)
        self.check(readme.read_bytes() == sentinel and sha(exe) == old, "protect-changed-package-member")
        readme.write_bytes(original)
        desired = link.read_bytes()
        link.write_bytes(sentinel)
        self.run(self.new, "/S", code=11)
        self.check(link.read_bytes() == sentinel and sha(exe) == old, "protect-replaced-shortcut")
        link.write_bytes(desired)
        self.set_value(native_key, "DisplayVersion", "another-owner")
        self.run(self.new, "/S", code=11)
        self.check(b"another-owner" in self.get(native_key, "DisplayVersion") and sha(exe) == old,
                   "protect-replaced-uninstall-key")
        self.set_value(native_key, "DisplayVersion", INITIAL)

        alias = self.sandbox / "other-link.exe"
        os.link(exe, alias)
        self.run(self.new, "/S", code=11)
        self.check(sha(alias) == sha(exe) == old, "reject-hard-linked-payload")
        alias.unlink()
        redirected = self.bin.with_name("redirected")
        self.bin.rename(redirected)
        self.bin.symlink_to(redirected.name, target_is_directory=True)
        self.run(self.new, "/S", code=11)
        self.check(self.bin.is_symlink() and sha(redirected / APP.exe) == old, "reject-directory-link")
        self.bin.unlink()
        redirected.rename(self.bin)
        external = self.sandbox / "external.txt"
        readme.rename(external)
        readme.symlink_to(external)
        self.run(self.new, "/S", code=11)
        self.check(readme.is_symlink() and external.read_bytes() == original, "reject-file-link")
        readme.unlink()
        external.rename(readme)
        for target, case in (("setup", "concurrent-install"), ("client", "running-client"),
                             (exe, "locked-application"), (self.bin / "LICENSE.txt", "locked-ancillary-file")):
            with self.hold(target):
                self.run(self.new, "/S", code=10)
            self.check(sha(exe) == old and not previous.exists(), case)
        with self.hold(link):
            self.run(self.new, "/S", code=13)
        self.check(sha(exe) == old and INITIAL.encode() in self.get(native_key, "DisplayVersion")
                   and not pending.exists() and not previous.exists(), "late-failure-restores-prior-files")

        self.bin.rename(previous)
        self.run(self.new, "/S")
        self.check(not previous.exists() and not pending.exists()
                   and sha(exe) == sha(self.lab / "next" / "source" / APP.exe)
                   and NEXT.encode() in self.get(native_key, "DisplayVersion"), "recovered-upgrade")
        self.set_value(RUN, startup, f'"{windows(exe, self.drive)}" --background')
        registered = self.get(RUN, startup)
        self.run(self.second, "/S")
        self.check((self.tauri / TAURI.exe).is_file() and NEXT.encode() in self.get(tauri_key, "DisplayVersion")
                   and exe.exists() and registered == self.get(RUN, startup), "side-by-side-installs")
        self.remove(self.tauri)
        self.check(not self.tauri.exists() and not self.get(tauri_key, "DisplayVersion")
                   and registered and registered == self.get(RUN, startup), "preserve-other-product-login")
        self.remove(self.bin)
        self.check(not self.bin.exists() and not link.exists() and self.get(native_key, "DisplayVersion") is None
                   and self.get(RUN, startup) is None, "exact-clean-uninstall")
        self.run(self.old, "/S")
        self.set_value(RUN, startup, f'"{windows(exe, self.drive)}" --background', kind="REG_EXPAND_SZ")
        expanded = self.get(RUN, startup)
        self.remove(self.bin)
        self.check(expanded and expanded == self.get(RUN, startup), "keep-different-registry-type")
        self.run(self.new, "/S")
        alien.write_bytes(sentinel)
        link.write_bytes(sentinel)
        self.set_value(native_key, "ForeignValue", "preserve")
        self.set_value(RUN, startup, f'"{windows(exe, self.drive)}" --background --other')
        modified = self.get(RUN, startup)
        self.run(self.old, "/S", code=11)
        self.remove(self.bin)
        self.check(alien.read_bytes() == sentinel and link.read_bytes() == sentinel
                   and b"preserve" in self.get(native_key, "ForeignValue") and modified
                   and modified == self.get(RUN, startup), "preserve-user-files-and-modified-entries")
        self.check(b"legacy-fixture" in self.get(RUN, "NekoStatusPresenceAgent")
                   and all(p.read_bytes() == sentinel for p in profiles), "preserve-legacy-and-rust-profiles")


def inside():
    lab = Path.cwd().resolve()
    machine = Wine(lab)
    try:
        machine.init()
        machine.test()
    finally:
        if machine.prefix.exists():
            subprocess.run([machine.server, "-k"], timeout=20, check=False)
            machine.control("-w")
    (lab / "proof.json").write_text(json.dumps(machine.checks), encoding="utf-8")


def verify_archive(binary, product):
    report = json.loads(binary.with_suffix(".json").read_text(encoding="utf-8"))
    for name, digest in report["sha256"].items():
        must(sha(binary.parent / name) == digest, "package checksum")
    expected = {product.exe, "LICENSE.txt", "README.txt", "THIRD-PARTY-NOTICES.txt"}
    if product == APP:
        expected.add("FONT-LICENSE.txt")
    with ZipFile(binary.with_suffix(".zip")) as archive:
        must(set(archive.namelist()) == expected and archive.testzip() is None, "checked ZIP contents")
        must(archive.read(product.exe) == (binary.parent / "source" / product.exe).read_bytes(),
             "unchanged executable")
    damaged = binary.with_suffix(".damaged")
    data = bytearray(binary.read_bytes())
    data[len(data) // 2] ^= 1
    damaged.write_bytes(data)
    try:
        verify_crc(damaged)
    except ValueError:
        return
    raise RuntimeError("Corrupted NSIS package passed CRC")


def main():
    must(sys.platform.startswith("linux"), "Linux private Wine host required")
    OUT.mkdir(exist_ok=True, parents=True)
    report = OUT / "verification.json"
    report.write_text('{"status": "incomplete"}\n', encoding="utf-8")
    with tempfile.TemporaryDirectory(prefix="neko-package-", dir=OUT) as name:
        lab = Path(name).resolve()
        home = lab / "home"
        home.mkdir()
        for label, runtime, version in [("initial", "native", INITIAL), ("next", "native", NEXT),
                                        ("tauri", "tauri", NEXT)]:
            binary = package(lab / label, runtime, version)
            if label == "next":
                lab_resources(lab, binary)
            verify_archive(binary, PRODUCTS[runtime])
            shutil.copyfile(binary, lab / (label + ".exe"))
        env = {k: os.environ[k] for k in ("PATH", "LD_LIBRARY_PATH", "WINELOADER", "WINEROOT",
               "WINESERVER", "WINEDLLPATH", "LANG", "LC_ALL") if k in os.environ}
        env.update({
            "NEKO_DISPOSABLE_PACKAGE": lab.name,
            "HOME": str(home), "WINEPREFIX": str(lab / "hive"), "WINEARCH": "win64", "WINEDEBUG": "-all",
            "WINEDLLOVERRIDES": "mscoree,mshtml,winemenubuilder.exe=d",
            "XDG_CONFIG_HOME": str(home / "config"), "XDG_CACHE_HOME": str(home / "cache"),
            "XDG_DATA_HOME": str(home / "data"),
        })
        subprocess.run(["xvfb-run", "-a", "-n", "175", "-s", "-screen 0 1024x768x24 -nolisten tcp",
                        sys.executable, Path(__file__).resolve(), "--private-lab"],
                       env=env, cwd=lab, check=True, timeout=360)
        result = {"fixture": "inert-exe", "environment": "private-wine",
                  "passed": json.loads((lab / "proof.json").read_text(encoding="utf-8"))}
    data = json.dumps(result, indent=2) + "\n"
    report.write_text(data, encoding="utf-8")
    print(data, end="")


if __name__ == "__main__":
    if sys.argv[1:] == ["--private-lab"]:
        inside()
    elif len(sys.argv) == 1:
        main()
    else:
        raise SystemExit("Run python3 scripts/desktop-package/lab.py")
