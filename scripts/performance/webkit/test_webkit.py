from pathlib import Path
from tempfile import TemporaryDirectory
import json
import shutil
import unittest

from engine import role
from report import report

EXAMPLE = Path(__file__).resolve().parent / 'preflight'


class AdapterTests(unittest.TestCase):
    def test_classification(self):
        for command, expected in {
            b'/usr/bin/WebKitWebProcess': 'renderer',
            b'WebKitNetworkProcess': 'network', b'WebKitGPUProcess': 'gpu',
            b'bwrap\0--args\05': 'sandbox', b'bwrap\0--overlay-src\0/a\0--ro-overlay\0/usr': 'runner',
            b'xdg-dbus-proxy': 'bus', b'xdpyinfo': 'x11', b'unknown': 'other',
        }.items():
            self.assertEqual(role(command), expected)

    def test_preflight_separates_probe_and_includes_runtime(self):
        result = report([EXAMPLE], False, True)
        self.assertEqual(len(result['runs']), 2)
        self.assertEqual(result['probe']['gauges']['processes']['median'], 4)
        data = result['runs']['tauri-common-short-1']['accounting']
        self.assertEqual(data['workers']['runner']['processes']['min'], 1)
        self.assertGreater(data['nonHostPrivateMiB']['median'], 0)

    def test_partial_series_rejected(self):
        with self.assertRaisesRegex(ValueError, 'missing rounds'):
            report([EXAMPLE], True)

    def test_changed_adapter_rejected(self):
        with TemporaryDirectory() as tmp:
            copy = shutil.copytree(EXAMPLE, Path(tmp) / 'data')
            path = copy / 'tauri-common-short-1.json'
            meta = json.loads(path.read_bytes())
            meta['adapterDigest'] = '1' * 64
            path.write_text(json.dumps(meta))
            with self.assertRaisesRegex(ValueError, 'rig'):
                report([copy], False)


if __name__ == '__main__':
    unittest.main()
