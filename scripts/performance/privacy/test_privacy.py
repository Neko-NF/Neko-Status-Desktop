import base64
import json
from pathlib import Path
import struct
import unittest
import zlib

from proof import decode, verify
from report import stats, summarize


def chunk(name, data):
    return struct.pack('>I', len(data)) + name + data + struct.pack('>I', zlib.crc32(name + data))


def image(extra=b''):
    header = chunk(b'IHDR', struct.pack('>IIBBBBB', 16, 10, 8, 2, 0, 0, 0))
    pixels = chunk(b'IDAT', zlib.compress((b'\0' + bytes([16] * 48)) * 10))
    return b'\x89PNG\r\n\x1a\n' + header + extra + pixels + chunk(b'IEND', b'')


class PrivacyChecks(unittest.TestCase):
    def test_rejects_image_metadata_and_bad_checksums(self):
        self.assertEqual(decode(image()), bytes([16] * 480))
        with self.assertRaisesRegex(ValueError, 'metadata'):
            decode(image(chunk(b'tEXt', b'fixture')))
        with self.assertRaisesRegex(ValueError, 'CRC'):
            decode(image()[:-1] + b'\0')

    def test_wrong_cells_block_measurement(self):
        proof = (base64.b64encode(image()) + b'\n') * 4
        with self.assertRaisesRegex(ValueError, 'incorrect protected cells'):
            verify(proof, [bytes(480)] * 4)

    def test_even_median_nearest_rank(self):
        summary = stats(range(1, 21))
        self.assertEqual((summary['median'], summary['p95'], summary['maximum']), (10.5, 19, 20))

    def test_checked_in_batches_and_missing_round(self):
        data = json.loads(Path(__file__).with_name('raw.json').read_bytes())
        report = summarize(data)
        self.assertEqual(report['rust']['jobs']['frame']['operations'], 16000)
        self.assertEqual(report['electron']['jobs']['frame']['privateMiB']['n'], 125)
        data['runs'].pop()
        with self.assertRaisesRegex(ValueError, 'incomplete'):
            summarize(data)

    def test_wrong_hashes_even_if_both_hosts_agree(self):
        data = json.loads(Path(__file__).with_name('raw.json').read_bytes())
        for proof in data['proof'].values():
            proof['rgbSha256'][0] = '0' * 64
        with self.assertRaisesRegex(ValueError, 'decoded cells'):
            summarize(data)

    def test_duplicate_or_corrupt_samples(self):
        data = json.loads(Path(__file__).with_name('raw.json').read_bytes())
        data['runs'].append(data['runs'][0])
        with self.assertRaisesRegex(ValueError, 'duplicate'):
            summarize(data)
        data['runs'][0]['ns'][0] = 0
        with self.assertRaisesRegex(ValueError, 'samples'):
            summarize(data)


if __name__ == '__main__':
    unittest.main()
