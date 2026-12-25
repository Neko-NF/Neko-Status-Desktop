"""Refresh the two OFL subsets after editing the compiled interface text.

Tested with fontTools 4.61.1 and Debian fonts-noto-cjk 1:20240730+repack1-1.
No build or install step needs Python, fontTools or a downloaded font.
"""
from pathlib import Path
import argparse
import hashlib

from fontTools import subset
from fontTools.ttLib import TTFont

ROOT = Path(__file__).resolve().parents[2]
NATIVE = ROOT / "native/desktop/window"
SOURCES = {
    "Regular": "b76b0433203017ca80401b2ee0dd69350349871c4b19d504c34dbdd80541690a",
    "Bold": "faa5f3656a78b2e2d450d27fe8382c778bc2b6bb5ea29c986664a6a435056ceb",
}


def alphabet():
    # Only static application copy and synthetic test names. Never include a
    # local dictionary, real user data, environment strings or host metadata.
    text = "Neko Next • ↗ — … → ← · × ／ 书桌上的电脑"
    for folder, glob in [(NATIVE / "src", "*.rs"), (ROOT / "client/web", "*.ts")]:
        for path in folder.rglob(glob):
            text += path.read_text(encoding="utf8")
    # The trial displays fixed application titles from the core.
    text += (NATIVE.parent / "core/src/privacy.rs").read_text(encoding="utf8")
    return set(range(32, 127)) | {ord(char) for char in text if ord(char) > 126}


def make(folder, weight, digest, points):
    source = folder / f"NotoSansCJK-{weight}.ttc"
    if hashlib.sha256(source.read_bytes()).hexdigest() != digest:
        raise RuntimeError(f"unexpected font edition for {weight}")
    font = TTFont(source, fontNumber=2, recalcTimestamp=False)
    keep = points & set(font.getBestCmap())
    options = subset.Options()
    options.name_IDs = [0, 1, 2, 3, 4, 5, 6, 13, 14]
    options.layout_features = ["kern", "tnum"]
    options.hinting = False
    options.notdef_outline = True
    cut = subset.Subsetter(options=options)
    cut.populate(unicodes=sorted(keep))
    cut.subset(font)
    family = "Neko Local Text"
    postscript = f"NekoLocalText-{weight}"
    for entry in font["name"].names:
        text = {1: family, 2: weight, 3: "2.004;" + postscript, 4: f"{family} {weight}",
                6: postscript}.get(entry.nameID)
        if text:
            entry.string = text.encode(entry.getEncoding())
    cff = font["CFF "].cff
    cff.fontNames = [postscript]
    top = cff.topDictIndex[0]
    top.FamilyName = family
    top.FullName = f"{family} {weight}"
    if hasattr(top, "FDArray"):
        for i, data in enumerate(top.FDArray):
            data.FontName = f"{postscript}-{i}"
    path = NATIVE / "assets" / (weight.lower() + ".otf")
    font.save(path)
    print(path.name, len(keep), "code points", path.stat().st_size, "bytes")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("folder", nargs="?", type=Path,
                        default=Path("/usr/share/fonts/opentype/noto"))
    args = parser.parse_args()
    chars = alphabet()
    for style, expected in SOURCES.items():
        make(args.folder, style, expected, chars)
    (NATIVE / "assets/chars.txt").write_text("".join(map(chr, sorted(chars))) + "\n", encoding="utf8")
