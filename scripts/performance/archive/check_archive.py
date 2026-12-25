#!/usr/bin/env python3
"""Black-box safety tests and independent checks on both approved sample sets."""
import sys
sys.dont_write_bytecode = True

import argparse
from contextlib import redirect_stderr, redirect_stdout
from io import BytesIO, StringIO
import os
from pathlib import Path
import stat
import tempfile
import unittest
import zipfile

import archive
from evidence import Rejected, digest, encode, manifest, metadata, parse
from linux_rows import read_rows
from linux_summary import replay, validate

HERE = Path(__file__).absolute().parent


class Corpus(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.approved = {}
        for variant in ('baseline', 'web'):
            pins = archive.read_file(HERE / (variant + '.json'))
            spec = manifest(pins)
            raw = archive.read_file(getattr(options, variant), archive.MAX_ZIP)
            archive.inspect(raw, pins, spec)
            with zipfile.ZipFile(BytesIO(raw)) as z:
                files = {name: z.read('samples/' + name) for name in spec['samples']}
                report = z.read('summary.json')
            cls.approved[variant] = (pins, spec, files, report, raw)

    def setUp(self):
        temp = tempfile.TemporaryDirectory(dir=options.work)
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.source = self.root / 'raw'
        self.source.mkdir()
        self.pins, self.spec, self.samples, self.report, self.blob = self.approved['web']
        self.report_path = self.root / 'web-summary.json'
        self.report_path.write_bytes(self.report)
        for name, data in self.samples.items():
            (self.source / name).write_bytes(data)
        self.args = ['pack', '--manifest', str(HERE / 'web.json'), '--samples', str(self.source),
                     '--summary', str(self.report_path), '--output', str(self.root / 'new')]

    def cli(self, args, success=False):
        out, err = StringIO(), StringIO()
        with redirect_stdout(out), redirect_stderr(err):
            result = archive.main(args)
        self.assertEqual(result, 0 if success else 1)
        self.assertNotIn(str(self.root), out.getvalue() + err.getvalue())
        self.assertNotIn('PRIVATE_MARKER', out.getvalue() + err.getvalue())
        if success:
            self.assertEqual(err.getvalue(), '')
            self.assertIn('verdict=not-assessed', out.getvalue())
        else:
            self.assertEqual(out.getvalue(), '')
            self.assertRegex(err.getvalue(), r'^ARCHIVE_REJECTED [a-z-]+\n$')

    def test_raw_reports_remain_exact(self):
        for variant, (pins, spec, samples, report, raw) in self.approved.items():
            self.assertEqual(len(samples), 32)
            self.assertTrue(replay(spec, samples) == report)
            self.assertTrue(archive.compress(archive.members(pins, samples, report)) == raw)
            data = parse(report)
            self.assertEqual(data['caveats'], {})
            self.assertEqual(data['medianChangePct'], {})
            self.assertEqual(len(data['runs']), 16)
            self.assertEqual(sum(row['pointsTotal'] for row in data['runs'].values()),
                             1744 if variant == 'baseline' else 1751)
        old = parse(self.approved['baseline'][3])['runs']
        self.assertIsNone(old['baseline-common-tray-1']['observed']['samplesValid'])
        new = parse(self.report)['runs']['web-common-short-1']
        self.assertLess(new['firstInteractiveMs'], new['coldMappedMs'])

    def test_repeatable_and_exclusive(self):
        for name in ('new', 'again'):
            target = self.root / name
            self.cli(self.args[:-1] + [str(target)], True)
            path = target / 'linux-web.zip'
            self.assertTrue(path.read_bytes() == self.blob)
            self.assertEqual((target / 'linux-web.zip.sha256').read_text(),
                             digest(self.blob) + '  linux-web.zip\n')
            self.cli(['verify', '--manifest', str(HERE / 'web.json'), '--archive', str(path)], True)
        self.cli(self.args)
        self.assertFalse((self.source / 'out').exists())
        self.cli(self.args[:-1] + [str(self.source / 'out')])
        self.assertFalse((self.source / 'out').exists())

    def test_unknown_and_missing_entries(self):
        extra = self.source / '.PRIVATE_MARKER'
        extra.write_text('not for publication')
        self.cli(self.args)
        extra.unlink()
        (self.source / 'web-default-short-3.csv').unlink()
        self.cli(self.args)
        self.assertFalse((self.root / 'new').exists())

    def test_non_regular_members(self):
        path = self.source / 'web-default-short-3.csv'
        saved = self.root / 'private'
        path.rename(saved)
        path.symlink_to(saved)
        self.cli(self.args)
        path.unlink()
        os.link(saved, path)
        self.cli(self.args)
        path.unlink()
        os.mkfifo(path)
        self.cli(self.args)
        self.assertFalse((self.root / 'new').exists())

    def test_source_ancestors_and_destination_symlink(self):
        link = self.root / 'alias'
        link.symlink_to(self.root, target_is_directory=True)
        for index, file in [(4, 'raw'), (6, 'web-summary.json'), (8, 'new')]:
            args = list(self.args)
            args[index] = str(link / file)
            self.cli(args)
        self.assertFalse((self.root / 'new').exists())

    def test_repinning_is_not_authorization(self):
        spec = parse(self.pins)
        spec['samples']['web-common-resident-1.json'] = '0' * 64
        with self.assertRaisesRegex(Rejected, 'unreviewed-manifest'):
            manifest(encode(spec))
        spec['samples']['../PRIVATE_MARKER'] = '0' * 64
        with self.assertRaisesRegex(Rejected, 'unexpected-fields'):
            manifest(encode(spec))

    def test_wrong_summary_and_mutated_sample(self):
        self.report_path.write_bytes(self.approved['baseline'][3])
        self.cli(self.args)
        self.report_path.write_bytes(self.report)
        path = self.source / 'web-common-short-1.csv'
        path.write_bytes(path.read_bytes() + b'PRIVATE_MARKER\n')
        self.cli(self.args)
        self.assertFalse((self.root / 'new').exists())

    def test_strict_json(self):
        for bad in (b'{"x":0,"x":1}', b'{"x":NaN}', b'{"x":Infinity}', self.pins + b' '):
            with self.assertRaises(Rejected):
                parse(bad)
        name = 'web-common-active-1.json'
        for field, value in [('actionsDigest', None), ('driverDigest', '0' * 64), ('schema', True),
                             ('revision', '0' * 40), ('os', '/home/PRIVATE_MARKER'),
                             ('group', 'default'), ('reporting', False), ('round', 2),
                             ('unknown', 'PRIVATE_MARKER')]:
            item = parse(self.samples[name])
            item[field] = value
            with self.assertRaises(Rejected):
                metadata(encode(item), self.spec, 'common', 'active', 1)
        item = parse(self.samples[name])
        item['endCounts']['extra'] = 'PRIVATE_MARKER'
        with self.assertRaises(Rejected):
            metadata(encode(item), self.spec, 'common', 'active', 1)

    def test_strict_csv(self):
        stem = 'web-default-idle-1'
        meta = parse(self.samples[stem + '.json'])
        original = self.samples[stem + '.csv'].decode().splitlines()
        keys = original[0].split(',')
        for key, value in [('stage', '/PRIVATE_MARKER'), ('visible', '0'), ('reports', '1'),
                           ('images', '1'), ('mainCount', '2'), ('cycle', '1'), ('mainKiB', '0'),
                           ('privateKiB', '1e6'), ('fps', '12')]:
            lines = original.copy()
            if key == 'fps':
                lines[0] += ',fps'
            else:
                row = lines[-1].split(',')
                row[keys.index(key)] = value
                lines[-1] = ','.join(row)
            with self.assertRaises(Rejected):
                read_rows(('\n'.join(lines) + '\n').encode(), meta)

    def test_wrong_stage_boundaries(self):
        for job in ('tray', 'cycles', 'reconnect'):
            stem = 'web-common-' + job + '-1'
            meta = parse(self.samples[stem + '.json'])
            lines = self.samples[stem + '.csv'].splitlines(keepends=True)
            with self.assertRaises(Rejected):
                read_rows(b''.join(lines[:-2] + lines[-1:]), meta)

    def test_replay_verifies_more_than_declared_hashes(self):
        changed = parse(self.report)
        changed['runs']['web-common-idle-1']['observed']['samplesValid'] += 1
        edited = encode(changed)
        # Exercise the inner check separately. This dict would fail enrollment.
        hypothetical = dict(self.spec, summarySha256=digest(edited))
        with self.assertRaisesRegex(Rejected, 'summary-mismatch'):
            validate(hypothetical, self.samples, edited)

    def test_archive_payloads_are_rejected_without_extraction(self):
        inputs = archive.members(self.pins, self.samples, self.report)
        inputs['../PRIVATE_MARKER'] = b'extra'
        for blob in (self.blob + b'extra', b'extra' + self.blob, self.blob[:-32],
                     archive.compress(inputs), self.approved['baseline'][-1]):
            path = self.root / 'altered.zip'
            path.write_bytes(blob)
            self.cli(['verify', '--manifest', str(HERE / 'web.json'), '--archive', str(path)])
        self.assertFalse((self.root / 'PRIVATE_MARKER').exists())

    def test_archive_comments_and_links_rejected(self):
        for add_link in (False, True):
            stream = BytesIO()
            with zipfile.ZipFile(BytesIO(self.blob)) as src, zipfile.ZipFile(stream, 'w') as dst:
                for info in src.infolist():
                    data = src.read(info)
                    if add_link and info.filename == 'manifest.json':
                        info.external_attr = (stat.S_IFLNK | 0o777) << 16
                    dst.writestr(info, data, compresslevel=9)
                if not add_link:
                    dst.comment = b'PRIVATE_MARKER'
            with self.assertRaisesRegex(Rejected, 'archive-header|noncanonical-archive'):
                archive.inspect(stream.getvalue(), self.pins, self.spec)

    def test_snapshot_file_limits(self):
        private = self.root / 'PRIVATE_MARKER'
        private.write_bytes(b'x' * (archive.MAX_ZIP + 1))
        self.cli(['verify', '--manifest', str(HERE / 'web.json'), '--archive', str(private)])
        with self.assertRaisesRegex(Rejected, 'unsafe-file'):
            archive.read_file(private, archive.MAX_ZIP)

    def test_diagnostics_are_path_free(self):
        self.cli(self.args + ['--PRIVATE_MARKER'])
        self.cli(self.args[:2] + [str(self.root / 'PRIVATE_MARKER')] + self.args[3:])


if __name__ == '__main__':
    parser = argparse.ArgumentParser(prog='check_archive.py')
    for flag in ('--work', '--baseline', '--web'):
        parser.add_argument(flag, type=Path, required=True)
    options = parser.parse_args()
    with archive.directory(options.work) as folder:
        info = os.fstat(folder)
        if info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) != 0o700:
            parser.error('work must be a private directory owned by the caller')
    unittest.main(argv=['check_archive.py'], verbosity=2)
