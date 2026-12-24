"""Make an offline inventory from the locked, target-filtered Cargo graph."""

import hashlib
from html.parser import HTMLParser
import json
from pathlib import Path
import subprocess


def read_text(file, max_size=2 * 1024 * 1024):
    if file.is_symlink() or not file.is_file() or file.stat().st_size > max_size:
        raise ValueError("Suspicious third-party notice file")
    data = file.read_bytes()
    try:
        return data.decode("utf-8-sig")
    except UnicodeDecodeError:
        return data.decode("latin-1")


class CopyrightText(HTMLParser):
    """Render the local Rust copyright file as plain, non-executable text."""

    def __init__(self):
        super().__init__()
        self.parts = []
        self.link = ""

    def handle_starttag(self, tag, attrs):
        if tag == "a":
            self.link = dict(attrs).get("href") or ""
        elif tag in {"pre", "br", "p", "li", "h1", "h2", "h3"}:
            self.parts.append("\n")

    def handle_endtag(self, tag):
        if tag == "a" and self.link.startswith(("https://", "http://")):
            self.parts.append(f" ({self.link})")

    def handle_data(self, data):
        self.parts.append(data)


def toolchain(rows, directory, package):
    compiler = subprocess.check_output(["rustc", "--version"], encoding="utf-8").strip()
    sysroot = Path(subprocess.check_output(["rustc", "--print", "sysroot"], encoding="utf-8").strip())
    rust = sysroot / "share" / "doc" / "rust" / "COPYRIGHT-library.html"
    rows.extend(["Installer build toolchain: " + compiler, "", "NSIS stub and zlib compressor",
                 read_text(directory / "nsis-zlib.txt"), ""])
    if package == "neko-webview":
        rows.extend(["Microsoft WebView2 SDK | WebView2LoaderStatic (MSVC)",
                     "https://www.nuget.org/packages/Microsoft.Web.WebView2/",
                     "https://learn.microsoft.com/en-us/microsoft-edge/webview2/concepts/distribution", ""])
    if rust.is_file():
        parser = CopyrightText()
        parser.feed(read_text(rust, max_size=16 * 1024 * 1024))
        parser.close()
        rows.extend(["Rust standard library | COPYRIGHT-library.html", "".join(parser.parts)])
    else:
        rows.append("Check this toolchain's COPYRIGHT-library.html before distribution.")
    return {"rustc": compiler, "rustLibraryNoticeIncluded": rust.is_file()}


def packages(manifest, package_name, target):
    result = subprocess.run(
        ["cargo", "metadata", "--locked", "--offline", "--filter-platform", target,
         "--format-version", "1", "--manifest-path", manifest],
        check=True, stdout=subprocess.PIPE,
    )
    metadata = json.loads(result.stdout)
    all_packages = {p["id"]: p for p in metadata["packages"]}
    nodes = {node["id"]: node for node in metadata["resolve"]["nodes"]}
    roots = [p["id"] for p in all_packages.values() if p["name"] == package_name and not p["source"]]
    if len(roots) != 1:
        raise ValueError("Cannot find the exact local application package")
    pending, seen, third_party = roots, set(), []
    while pending:
        key = pending.pop()
        if key in seen:
            continue
        seen.add(key)
        package = all_packages[key]
        if package["source"]:
            if not package["source"].startswith("registry+"):
                raise ValueError("Review non-registry sources before packaging")
            third_party.append(package)
        for edge in nodes[key]["deps"]:
            if any(k["kind"] != "dev" for k in edge["dep_kinds"]):
                pending.append(edge["pkg"])
    if not third_party:
        raise ValueError("Empty Cargo dependency graph")
    return sorted(third_party, key=lambda p: (p["name"], p["version"]))


def collect(manifest, package_name, target):
    items = packages(manifest, package_name, target)
    blocks, missing = {}, []
    supplemental = Path(__file__).resolve().parent / "notices"
    sources = json.loads((supplemental / "sources.json").read_text(encoding="utf-8"))
    rows = [
        "Neko Status Desktop | Third-party notices",
        "Includes direct, transitive and build dependencies for " + target + ".",
        "Identical texts are listed once. Each package entry references its original files.",
        "The inventory is for review. A metadata-only entry needs upstream notice verification.",
        "Rust standard library: https://www.rust-lang.org/policies/licenses",
        "NSIS installer stub (zlib): https://nsis.sourceforge.io/License",
        "Neither the operating system nor a WebView2 runtime is redistributed.",
        "",
    ]
    for package in items:
        root = Path(package["manifest_path"]).parent
        names = {f for f in root.iterdir() if f.is_file() and f.name.lower().startswith(
            ("license", "licence", "notice", "copying", "copyright", "unlicense"))}
        specific = package.get("license_file")
        if specific:
            path = (root / specific).resolve()
            if not path.is_relative_to(root.resolve()):
                raise ValueError("Declared license escapes the crate directory")
            names.add(path)
        for folder in ("licenses", "LICENSES"):
            collection = root / folder
            if collection.is_dir() and not collection.is_symlink():
                names.update(f for f in collection.iterdir() if f.is_file())
        name, version = package["name"], package["version"]
        label = f"{name} {version}"
        license_id = package.get("license") or "see supplied license file"
        if not names and not package.get("license"):
            raise ValueError(f"No license declaration for {label}")
        rows += [f"{label}  |  {license_id}", f"https://crates.io/crates/{name}/{version}"]
        if label in sources:
            source = sources[label]
            vcs = json.loads((root / ".cargo_vcs_info.json").read_text(encoding="utf-8"))
            if vcs["git"]["sha1"] != source["ref"]:
                raise ValueError(f"Review changed upstream source of {label}")
            origin = supplemental / source["file"]
            if not origin.resolve().is_relative_to(supplemental):
                raise ValueError("Bad notice path")
            text = read_text(origin).replace("\r\n", "\n")
            digest = hashlib.sha256(text.encode()).hexdigest()
            blocks.setdefault(digest, text)
            rows.extend([f"  {source['origin']}", f"  {origin.name}  {digest}"])
        elif not names:
            missing.append(label)
            rows.append("  Metadata only. Obtain the upstream notice before public distribution.")
        if name == "epaint_default_fonts":
            names.update((root / "fonts").glob("*.txt"))
        for file in sorted(names):
            text = read_text(file).replace("\r\n", "\n")
            digest = hashlib.sha256(text.encode()).hexdigest()
            blocks.setdefault(digest, text)
            rows.append(f"  {file.relative_to(root).as_posix()}  {digest}")
        rows.append("")
    for digest, text in sorted(blocks.items()):
        rows += [f"--- {digest} ---", text, ""]
    tools = toolchain(rows, supplemental, package_name)
    return "\n".join(rows), {"crates": len(items), "texts": len(blocks), "metadataOnly": missing, **tools}
