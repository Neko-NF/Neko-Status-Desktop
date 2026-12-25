"""Build-time policy checks. No installer, application or downloaded EXE runs."""

from pathlib import Path
import shutil
from struct import pack_into, unpack_from
import sys
import tempfile
import unittest
from zipfile import ZipFile
import zlib

sys.dont_write_bytecode = True
from build import PRODUCTS, version_numbers, verify_crc, write_zip
from fixtures import INITIAL, NEXT, synthetic
from pe import inspect, version_info


class BuildChecks(unittest.TestCase):
    def test_supported_versions(self):
        for name in ("2.0.0", "2.0.0-alpha.1", "2.0.0-beta.24", "2.0.0-nightly.20240229"):
            self.assertEqual(version_numbers(name), "2.0.0.0")

    def test_bad_versions_are_never_filename_fragments(self):
        for name in ("65536.0.0", "01.2.3", "v2.1.0", "2.0.0+tag", "2.0.0-beta.01",
                     "3.0.0-alpha.0", "2.1.0-nightly.20230229", "2.1.0-nightly.42",
                     "2.0.0-rc.2", "2.0.0\n", "2.0.0/../../other", '2.0.0"'):
            with self.subTest(version=name), self.assertRaises(ValueError):
                version_numbers(name)

    def test_bad_version_trees(self):
        for data in (b"", b"\x05\0" + bytes(12), b"\xff\xff" + bytes(40), bytes(range(50))):
            with self.assertRaises(ValueError):
                version_info(data)

    def test_bad_pe(self):
        with tempfile.TemporaryDirectory() as d:
            path = Path(d) / PRODUCTS["native"].exe
            for data in (b"MZ", b"MZ" + bytes(250), b"MZ" + bytes(58) + b"\xff" * 1024):
                path.write_bytes(data)
                with self.assertRaises(ValueError):
                    inspect(path, PRODUCTS["native"].name, INITIAL)

    def test_portable_has_only_selected_files(self):
        with tempfile.TemporaryDirectory() as d:
            folder = Path(d) / "带空格 目录"
            folder.mkdir()
            files = [folder / "README.txt", folder / "LICENSE.txt"]
            for file in files + [folder / "private.local"]:
                file.write_text(file.name)
            archive = folder / "package.zip"
            write_zip(archive, files)
            with ZipFile(archive) as output:
                self.assertEqual(output.namelist(), ["README.txt", "LICENSE.txt"])
            duplicate = folder / "duplicate.zip"
            write_zip(duplicate, files)
            self.assertEqual(archive.read_bytes(), duplicate.read_bytes())

    def test_nsis_crc(self):
        with tempfile.TemporaryDirectory() as d:
            file = Path(d) / "test.bin"
            payload = b"test-stub" * 100
            for start in (0, 512):
                crc = zlib.crc32(payload[start:]).to_bytes(4, "little")
                file.write_bytes(payload + crc)
                verify_crc(file)
                file.write_bytes(payload[:-1] + b"?" + crc)
                with self.assertRaises(ValueError):
                    verify_crc(file)


@unittest.skipUnless(shutil.which("x86_64-w64-mingw32-windres") and shutil.which("x86_64-w64-mingw32-gcc"),
                     "MinGW fixture compiler not installed")
class ResourceChecks(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.temp = tempfile.TemporaryDirectory()
        cls.addClassCleanup(cls.temp.cleanup)
        cls.app = PRODUCTS["native"]
        cls.file = synthetic(Path(cls.temp.name) / "initial", cls.app)
        cls.input = cls.file.read_bytes()

    def test_product_compatibility(self):
        inspect(self.file, self.app.name, INITIAL)
        with self.assertRaises(ValueError):
            inspect(self.file, PRODUCTS["tauri"].name, INITIAL)
        with self.assertRaises(ValueError):
            inspect(self.file, self.app.name, NEXT)

    def test_reject_architecture_dll_and_inert_resource(self):
        pe = unpack_from("<I", self.input, 60)[0]
        for offset, fmt, value in ((4, "<H", 0x14C), (22, "<H", 0x2002), (40, "<I", 0)):
            data = bytearray(self.input)
            pack_into(fmt, data, pe + offset, value)
            self.reject(data)

    def test_missing_external_sidecar(self):
        self.assertIn(b"KERNEL32.dll", self.input)
        self.reject(self.input.replace(b"KERNEL32.dll", b"node.dll\0\0\0\0"))

    def test_bad_language(self):
        language = "040904E4".encode("utf-16-le")
        self.assertIn(language, self.input)
        self.reject(self.input.replace(language, "100404B0".encode("utf-16-le")))

    def reject(self, data):
        file = self.file.with_name("mutated.bin")
        file.write_bytes(data)
        with self.assertRaises(ValueError):
            inspect(file, self.app.name, INITIAL)


if __name__ == "__main__":
    unittest.main()
