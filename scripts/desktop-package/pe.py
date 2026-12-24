"""Read native PE version resources without loading or executing packaged code."""

from __future__ import annotations

import mmap
from pathlib import Path
from struct import unpack_from


def require(condition: bool, message: str = "Malformed Windows executable") -> None:
    if not condition:
        raise ValueError(message)


def aligned(offset: int) -> int:
    return (offset + 3) & ~3


def version_info(data: bytes) -> set[tuple[str, str]]:
    """Parse version data, including every localized StringTable."""
    def read(offset: int, limit: int, depth: int):
        require(depth <= 3 and offset + 6 <= limit)
        length, units, kind = unpack_from("<HHH", data, offset)
        end = offset + length
        require(8 <= length and end <= limit and kind in {0, 1})
        key = pos = offset + 6
        while pos + 2 <= end and data[pos:pos + 2] != b"\0\0":
            pos += 2
        require(pos + 2 <= end and pos > key)
        name = data[key:pos].decode("utf-16-le")
        pos = aligned(pos + 2)
        size = units * (2 if kind else 1)
        require(size == 0 or pos + size <= end)
        value = data[pos:pos + size]
        pos = aligned(pos + size)
        children, normalized = {}, set()
        while pos < end:
            child, content, pos = read(pos, end, depth + 1)
            require(child.casefold() not in normalized)
            normalized.add(child.casefold())
            children[child] = content
        return name, (value, children), aligned(end)

    key, (fixed, names), _ = read(0, len(data), 0)
    require(key == "VS_VERSION_INFO" and len(fixed) >= 52 and fixed[:4] == b"\xbd\x04\xef\xfe")
    require("StringFileInfo" in names and "VarFileInfo" in names)
    tables = names["StringFileInfo"][1]
    translations = names["VarFileInfo"][1].get("Translation", (b"", {}))[0]
    require(0 < len(translations) <= 256 and len(translations) % 4 == 0)
    advertised = {"%04x%04x" % unpack_from("<HH", translations, i)
                  for i in range(0, len(translations), 4)}
    require(advertised == {name.lower() for name in tables}, "Inconsistent version translations")
    result = set()
    for _, table in tables.values():
        fields = []
        for name in ("ProductName", "ProductVersion"):
            require(name in table, f"Missing {name} version resource")
            text = table[name][0].decode("utf-16-le").rstrip("\0")
            require(text and "\0" not in text)
            fields.append(text)
        result.add(tuple(fields))
    return result


def inspect(file: Path, product: str, version: str) -> None:
    """Reject a DLL, wrong CPU, mixed product, or stale prerelease before packaging."""
    require(128 <= file.stat().st_size <= 512 * 1024 * 1024, "Bad binary size")
    with file.open("rb") as stream, mmap.mmap(stream.fileno(), 0, access=mmap.ACCESS_READ) as data:
        def word(offset):
            require(0 <= offset <= len(data) - 2)
            return unpack_from("<H", data, offset)[0]

        def dword(offset):
            require(0 <= offset <= len(data) - 4)
            return unpack_from("<I", data, offset)[0]

        pe = dword(60)
        require(data[:2] == b"MZ" and data[pe:pe + 4] == b"PE\0\0")
        require(word(pe + 4) == 0x8664 and word(pe + 24) == 0x20B, "An x64 PE32+ executable is required")
        require(word(pe + 22) & 0x2002 == 2 and dword(pe + 40) != 0, "Expected an executable with an entry point")
        count = word(pe + 6)
        require(0 < count <= 96 and word(pe + 20) >= 136 and dword(pe + 24 + 108) >= 3)
        start = pe + 24 + word(pe + 20)
        require(start + 40 * count <= len(data))

        def offset(rva, size):
            for section in range(start, start + 40 * count, 40):
                at = rva - dword(section + 12)
                if at >= 0 and at + size <= dword(section + 16):
                    pos = dword(section + 20) + at
                    require(pos + size <= len(data))
                    return pos
            raise ValueError("PE directory outside its section")

        resources = pe + 24 + 112 + 16
        total = dword(resources + 4)
        require(16 <= total, "Version resources are required")
        root = offset(dword(resources), total)

        def entries(relative):
            require(relative + 16 <= total)
            base = root + relative
            count = word(base + 12) + word(base + 14)
            require(0 < count <= 4096 and relative + 16 + 8 * count <= total)
            return [unpack_from("<II", data, base + 16 + i * 8) for i in range(count)]

        versions = [r for name, r in entries(0) if name == 16]
        require(len(versions) == 1 and versions[0] & 0x80000000, "Missing RT_VERSION")
        names = entries(versions[0] & 0x7FFFFFFF)
        require(len(names) == 1 and names[0][1] & 0x80000000)
        actual = set()
        languages = entries(names[0][1] & 0x7FFFFFFF)
        require(len(languages) <= 64)
        for _, item in languages:
            require(item + 16 <= total)
            length = dword(root + item + 4)
            require(0 < length <= 65536)
            pos = offset(dword(root + item), length)
            actual.update(version_info(data[pos:pos + length]))
        require(actual == {(product, version)}, f"Expected ProductName={product!r} and ProductVersion={version!r}")

        imports = pe + 24 + 112 + 8
        size = dword(imports + 4)
        if size:
            require(20 <= size <= 4 * 1024 * 1024)
            directory = offset(dword(imports), size)
            for item in range(directory, directory + min(size, 4096 * 20) - 19, 20):
                name = dword(item + 12)
                if name == 0:
                    require(data[item:item + 20] == bytes(20))
                    break
                pos = offset(name, 1)
                end = data.find(b"\0", pos, pos + 512)
                require(end > pos)
                dll = data[pos:end].lower()
                require(dll not in {b"webview2loader.dll", b"libgcc_s_seh-1.dll", b"libstdc++-6.dll",
                                    b"libwinpthread-1.dll", b"node.dll"}, "Executable needs an unpackaged sidecar")
            else:
                raise ValueError("Unbounded PE import table")
