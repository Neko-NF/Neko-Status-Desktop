import csv
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from metrics import memory, role, stat_fields
from summary import BINARY, FIELDS, RIG, SERVER, read, report, stats


class ProcessTests(unittest.TestCase):
    def test_private_resident_and_pss_are_separate(self):
        self.assertEqual(memory('Pss: 24 kB\nPrivate_Clean: 3 kB\nPrivate_Dirty: 8 kB\nRss: 31 kB'), (11, 24))
        with self.assertRaises(KeyError):
            memory('Pss: 0 kB\nPrivate_Dirty: 2 kB')
        with self.assertRaises(ValueError):
            memory('Pss: 0 kB\nPss: 0 kB')
        with self.assertRaises(ValueError):
            memory('Private_Dirty: 1 MiB')

    def test_process_name_and_child_ticks(self):
        line = '42 (a name ) ending)) S ' + ' '.join(map(str, range(4, 34)))
        self.assertEqual(stat_fields(line), ('S', 14 + 15 + 16 + 17, 20, 22))

    def test_process_role(self):
        self.assertEqual(role(b'client\0--type=renderer\0'), 'renderer')
        self.assertEqual(role(b'client\0--type=gpu-process\0'), 'gpu')
        self.assertEqual(role(b'client\0--info=--type=renderer\0'), 'other')
        with TemporaryDirectory() as tmp:
            dirs = [Path(tmp) / str(n) for n in (1, 2)]
            for task, title in zip(dirs, ['GpuWatchdog', 'VizCompositorTh']):
                task.mkdir()
                (task / 'comm').write_text(title + '\n')
            self.assertEqual(role(b'--type=zygote', dirs[:1]), 'zygote')
            self.assertEqual(role(b'--type=zygote', dirs), 'gpu')

    def test_nearest_rank_and_even_median(self):
        self.assertEqual(stats(range(1, 21)), {'n': 20, 'min': 1, 'median': 10.5, 'p95': 19, 'peak': 20})
        self.assertIsNone(stats([None]))


class EvidenceTests(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.folder = Path(tmp.name)
        self.path = self.folder / 'baseline-common-tray-1.json'
        self.meta = dict.fromkeys((*RIG, *BINARY), 1)
        self.meta.update(status='complete', schema=1, round=1, variant='baseline', group='common',
                         reporting=True, scenario='tray', period=5, width=1280, height=840,
                         elapsedMs=940000, coldMappedMs=1100)
        self.rows = []
        for i in range(181):
            row = dict.fromkeys(FIELDS, 0)
            row.update(tMs=40000 + 5000 * i, intervalMs=5000 * i, stage='tray', processes=1,
                       cpuPct=2 if i else 400, mainCount=1, mainKiB=1024, privateKiB=1024, pssKiB=2048,
                       reports=i // 2 + 1, confirmed=i // 2 + 1, metricProbes=i, cycle=None)
            self.rows.append(row)
        self.rows.insert(0, {**self.rows[0], 'stage': 'ready', 'tMs': 1700, 'visible': 1, 'cpuPct': None})
        self.save()

    def save(self):
        self.meta['endCounts'] = {k: self.rows[-1][k] for k in SERVER}
        self.path.write_text(json.dumps(self.meta))
        with self.path.with_suffix('.csv').open('w') as handle:
            writer = csv.DictWriter(handle, fieldnames=sorted(FIELDS))
            writer.writeheader()
            writer.writerows(self.rows)

    def test_valid_duration(self):
        _, output = read(self.path)
        self.assertEqual(output['stable']['privateMiB']['median'], 1)
        self.assertEqual(output['stable']['pssMiB']['median'], 2)
        self.assertEqual(output['observed']['confirmed'], 90)
        self.assertEqual(output['observed']['metricProbes'], 180)
        self.assertIsNone(output['observed']['samplesValid'])
        self.assertEqual(output['stable']['cpuPct']['n'], 180)
        self.assertEqual(output['stable']['cpuPct']['peak'], 2)
        self.assertEqual(output['points'], 181)
        self.assertEqual(output['trend']['pointsPerEdge'], 36)
        with self.assertRaisesRegex(ValueError, 'missing rounds'):
            report([self.folder], True)

    def test_reject_inconsistent_evidence(self):
        for name, bad in [('visible', 1), ('images', 1), ('confirmed', 0), ('reports', 0),
                          ('mainKiB', 1025), ('processes', 2), ('cpuPct', 'nan'), ('tMs', 0)]:
            with self.subTest(column=name):
                old = self.rows[4][name]
                self.rows[4][name] = bad
                self.save()
                with self.assertRaises(ValueError):
                    read(self.path)
                self.rows[4][name] = old

    def test_incomplete_duration(self):
        self.rows.pop()
        self.save()
        with self.assertRaisesRegex(ValueError, 'incomplete stable run'):
            read(self.path)

    def test_changed_cadence_is_disclosed(self):
        self.path = self.folder / 'native-common-tray-1.json'
        self.meta['variant'] = 'native'
        for i, row in enumerate(self.rows):
            row.update(samplesValid=i, reports=i // 3, confirmed=i // 3, privateKiB=512, mainKiB=512)
        self.save()
        result = report([self.folder], False)
        key = 'native-common-tray vs baseline'
        self.assertEqual(result['medianChangePct'][key]['privateMiB'], -50)
        self.assertIn('missing-samplesValid', result['caveats'][key])
        self.assertIn('different-count-confirmed', result['caveats'][key])
        self.meta['driverDigest'] = 2
        self.save()
        with self.assertRaisesRegex(ValueError, 'fixture changed'):
            report([self.folder], False)


if __name__ == '__main__':
    unittest.main()
