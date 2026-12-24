"""Inert, local fixtures. Never execute the synthetic desktop app."""

import argparse
import os
from pathlib import Path
import shutil
import subprocess
import sys

sys.dont_write_bytecode = True
from build import PRODUCTS, TARGET, assemble, version_numbers

INITIAL = "2.0.0-alpha.1"
NEXT = "2.0.1-beta.2"


def sdk_compiler():
    direct = shutil.which("rc.exe")
    if direct:
        return direct
    sdk = Path(os.environ["ProgramFiles(x86)"]) / "Windows Kits" / "10" / "bin"
    found = sorted(sdk.glob("10.*/x64/rc.exe"), reverse=True)
    if not found:
        raise RuntimeError("Windows SDK x64 resource compiler is required")
    return found[0]


def synthetic(directory: Path, product, version=INITIAL, msvc=False):
    numeric = version_numbers(version).replace(".", ",")
    directory.mkdir(parents=True, exist_ok=True)
    # No app logic, network access, startup registration or child processes.
    (directory / "fixture.rc").write_text(f"""
1 VERSIONINFO
FILEVERSION {numeric}
PRODUCTVERSION {numeric}
FILEOS 0x40004
FILETYPE 0x1
BEGIN
  BLOCK "StringFileInfo"
  BEGIN
    BLOCK "040904E4"
    BEGIN
      VALUE "FileDescription", "Neko isolated inert fixture\\0"
      VALUE "FileVersion", "{version}\\0"
      VALUE "ProductName", "{product.name}\\0"
      VALUE "ProductVersion", "{version}\\0"
    END
  END
  BLOCK "VarFileInfo"
  BEGIN
    VALUE "Translation", 0x0409, 1252
  END
END
""", encoding="ascii")
    if msvc:
        (directory / "fixture.rs").write_text(
            '#![windows_subsystem = "windows"]\nfn main() { std::process::exit(91); }\n', encoding="ascii")
        subprocess.run([sdk_compiler(), "/nologo", "/fo", "fixture.res", "fixture.rc"],
                       cwd=directory, check=True)
        subprocess.run(["rustc", "--edition=2024", "--target", "x86_64-pc-windows-msvc",
                        "-C", "link-arg=fixture.res", "-C", "strip=symbols",
                        "fixture.rs", "-o", product.exe], cwd=directory, check=True)
        return directory / product.exe
    (directory / "fixture.c").write_text("int main(void) { return 91; }\n", encoding="ascii")
    subprocess.run(["x86_64-w64-mingw32-windres", "-O", "coff", "fixture.rc", "fixture.res"],
                   cwd=directory, check=True)
    subprocess.run(["x86_64-w64-mingw32-gcc", "-mwindows", "-s", "-Os", "-Wl,--no-insert-timestamp",
                    "fixture.c", "fixture.res", "-o", product.exe], cwd=directory, check=True)
    return directory / product.exe


def package(directory, runtime="native", version=INITIAL, msvc=False):
    product = PRODUCTS[runtime]
    binary = synthetic(directory / "source", product, version, msvc=msvc)
    font = directory / "fixture-font.txt"
    font.write_text("Inert test binary. No embedded fonts.\n", encoding="utf-8")
    notices = ("No redistributed application code. Inert test only.\n", {"synthetic": True})
    result = assemble(product, version, binary, directory, TARGET, notices, font)
    installer = next(name for name in result["sha256"] if name.endswith(".exe"))
    return directory / installer


def lab_resources(directory, bundle):
    """Generate a real stage.exe and then corrupt its staged application."""
    from zipfile import ZipFile
    from build import HERE, installer

    subprocess.run(["x86_64-w64-mingw32-gcc", "-municode", "-s", "-Os", "-Wall", "-Werror",
                    HERE / "fixture-lock.c", "-o", directory / "lock.exe"], check=True)
    source = directory / "damaged"
    source.mkdir()
    files = []
    with ZipFile(bundle.with_suffix(".zip")) as archive:
        for name in archive.namelist():
            if not name or "/" in name or "\\" in name or name.startswith("."):
                raise ValueError("Unexpected fixture archive member")
            file = source / name
            file.write_bytes(archive.read(name))
            files.append(file)
    product = PRODUCTS["native"]
    installer(source, product, NEXT, TARGET, files)
    # Interruptions are compiled into a separate, private-Wine-only helper.
    # The NSIS/ZIP inputs never include that helper or its control switch.
    subprocess.run([
        "rustc", "--edition=2024", "--cfg", "test", "--crate-name", "neko_setup_probe", "--target", TARGET,
        "-Dwarnings", "-C", "opt-level=s", "-C", "panic=abort", "-C", "strip=symbols",
        HERE / "helper.rs", "-o", directory / "probe.exe",
    ], env=dict(os.environ, NEKO_BUILD_META=str(source / "meta.rs")), check=True)
    marker = b"NEKO_PACKAGE_BREAK"
    if marker in (source / "stage.exe").read_bytes() or marker not in (directory / "probe.exe").read_bytes():
        raise RuntimeError("Expected interruption controls only in the private fixture")
    (source / product.exe).write_bytes(b"bad payload")
    # Placeholder bytes are never read. The stage must fail at the first hash.
    for name in ("Uninstall.exe", ".menu.lnk"):
        (source / name).write_bytes(b"fixture")


def old_fixture():
    parser = argparse.ArgumentParser(description="Build the hosted Windows runner's old package fixture")
    parser.add_argument("--runtime", choices=PRODUCTS, required=True)
    parser.add_argument("--out", type=Path, required=True)
    options = parser.parse_args()
    if os.name != "nt" or os.environ.get("RUNNER_ENVIRONMENT") != "github-hosted":
        raise SystemExit("Only used by verify.ps1 on a disposable hosted Windows runner")
    output = options.out.resolve()
    if not output.is_relative_to(Path(os.environ["RUNNER_TEMP"]).resolve()) or output.exists():
        raise SystemExit("Expected a fresh fixture location inside RUNNER_TEMP")
    package(output, options.runtime, "0.0.0-alpha.1", msvc=True)


if __name__ == "__main__":
    old_fixture()
