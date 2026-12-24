"""Transfer selected static font subsets and synthetic review frames from this development branch."""
from base64 import b64encode
from hashlib import sha256
from pathlib import Path
import sys

selection = {
    "fonts": ("native/desktop/window/assets", ["regular.otf", "bold.otf", "chars.txt"]),
    "native": ("dist/native", ["trial.png", "excluded.png", "untitled.png", "unknown-foreground.png", "trial-small.png", "trial-short.png", "trial-local.png"]),
    "web": ("dist/visual-review/run-*", ["trial-example-light.png", "review.json"]),
    "web-small": ("dist/next-evidence/review", ["trial-focus-344.png", "trial-focus-610.png"]),
}
folder, names = selection[sys.argv[1]]
source, = Path(".").glob(folder)
for name in names:
    path = source / name
    assert not path.is_symlink() and path.stat().st_size <= 400_000
    data = path.read_bytes()
    assert path.suffix not in (".otf", ".png") or data.startswith((b"OTTO", b"\x89PNG\r\n\x1a\n"))
    print(f"asset-begin={name} {len(data)} {sha256(data).hexdigest()}")
    for start in range(0, len(data), 3072):
        print("asset-part=" + b64encode(data[start:start + 3072]).decode())
    print(f"asset-end={name}")
