"""Pure archive tests. Never launch an application, bus, browser, X server or fixture."""
from pathlib import Path
import csv
import json
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parent))
import audit

REV = 'a' * 40
BUILDS = {
    'native': dict(runtime='1.95.0', executableBytes=1, packageBytes=1, executableDigest='b' * 64, asarDigest=None),
    'electron': dict(runtime='40.8.0', executableBytes=2, packageBytes=3, executableDigest='c' * 64,
                     asarDigest='d' * 64),
}
PACKAGES = 'e' * 64


def synthetic(folder, case, code):
    name, group, job, number = case
    sharing = group == 'common' and job != 'idle'
    state = 'sharing' if sharing else 'local'
    memory = dict(privateKiB=1, pssKiB=2)
    proc = dict(first=memory, last=memory, cpuMs=0, cpuPctOneCore=0)
    panel = dict(baseDriverDigest=code['base'], adapterDigest=code['adapter'], registrationChecked=True,
                 privateSession=True, serviceActivation=False, panelOutsideTestPidNamespace=True,
                 temporaryMount=True, glesDigest=None, initialMenu=state, finalMenu=state,
                 postReadyCheckMs=1, postRunCheckMs=1,
                 excludedSupport=dict(elapsedMs=5000000, panelDriver=proc, busDaemon=proc))
    meta = dict(schema=1, variant=name, group=group, reporting=sharing, revision=REV, period=5, scenario=job,
                round=number, status='complete', arch='x86_64', display='1600x1000x24', dpi=96,
                cpuMax=None, memoryMax=None, driverDigest=code['driver'], serverDigest=code['server'],
                actionsDigest=code[name] if sharing else None, **BUILDS[name], hz=100, threadsAvailable=4,
                width=1280, height=840, initialWidth=1280, initialHeight=840, coldMappedMs=1, firstInteractiveMs=2,
                startedUtc='2026-01-01T00:00:00Z', os='Ubuntu 22.04.5 LTS', kernel='6.8.0-azure',
                sni=panel, restores=[])
    if job not in ('tray', 'resident'):
        meta['quitObserved'] = True
    if sharing:
        meta['firstAckObservedMs'] = 3
    rows = []

    def add(stage, seconds=0, step=1, show=True, cycle=None):
        for t in range(0, seconds + 1, step):
            index = len(rows) + 1
            render = int(name == 'electron' and (show or t < 20))
            current = dict.fromkeys(audit.summary.FIELDS, 0)
            current.update(stage=stage, tMs=index * 5000, intervalMs=t * 1000, cycle=cycle, visible=int(show),
                           mainCount=1, rendererCount=render, processes=1 + render, privateKiB=1, mainKiB=1,
                           interactive=len(meta['restores']) + 1, hidden=len(meta['restores']) + int(not show),
                           reports=index if sharing else 0, confirmed=index if sharing else 0, samplesValid=index)
            rows.append(current)

    add('ready')
    if job == 'probe':
        add('active', 12, 2)
        add('tray', 32, 2, False)
        meta['restores'].append(dict(mappedMs=1, interactiveMs=2))
        add('reopened', 3)
    elif job == 'reconnect':
        add('offline')
        add('recovery')
        add('after', 12)
        meta.update(outageMs=18001, recoveredMs=1, outageAttempts=1)
    elif job in ('short', 'cycles'):
        add('settling', 5)
        for i in range(1, 31 if job == 'cycles' else 4):
            add('hidden', show=False, cycle=i)
            meta['restores'].append(dict(mappedMs=1, interactiveMs=2))
            add('opened', cycle=i)
        add('after', 10, 2)
    else:
        visible = job in ('active', 'idle')
        if not visible:
            add('opened', 3)
        add('settling', 35, 5, visible)
        add(job, audit.DURATION[job], 5, visible)
    meta.update(endCounts={k: rows[-1][k] for k in audit.SERVER}, elapsedMs=rows[-1]['tMs'])
    output = folder / audit.label(case)
    output.with_suffix('.json').write_bytes(audit.canonical(meta))
    with output.with_suffix('.csv').open('w', newline='') as f:
        writer = csv.DictWriter(f, sorted(rows[0]), lineterminator='\n')
        writer.writeheader()
        writer.writerows(rows)


class LabTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.bundle = Path(temp.name)
        self.samples = self.bundle / 'samples'
        self.samples.mkdir()

    def fixture(self, phase='probe'):
        code = audit.source()
        for case in audit.roster(phase):
            synthetic(self.samples, case, code)

    def evaluate(self, phase='probe'):
        return audit.evaluate(self.samples, phase, REV, BUILDS, PACKAGES)

    def test_all_phases_have_the_exact_required_pairs(self):
        self.fixture('complete')
        self.assertEqual(64, len(list(self.samples.iterdir())))
        _, result = self.evaluate('complete')
        self.assertEqual(32, len(json.loads(result)['runs']))
        for path in self.samples.glob('native-default-*'):
            path.unlink()
        with self.assertRaises(ValueError):
            self.evaluate('complete')

    def test_probe_can_be_recomputed_offline(self):
        self.fixture()
        manifest, report = self.evaluate()
        self.assertEqual([29] * 4, list(json.loads(report)['points'].values()))
        path = self.bundle / 'manifest.json'
        path.write_bytes(manifest)
        result = self.bundle / 'summary.json'
        result.write_bytes(report)
        sha = audit.digest(path)
        audit.verify(self.bundle, 'probe', REV, sha)
        for revision, expected in ((REV, '0' * 64), ('b' * 40, sha)):
            with self.assertRaises(ValueError):
                audit.verify(self.bundle, 'probe', revision, expected)
        result.write_bytes(report + b' ')
        with self.assertRaises(ValueError):
            audit.verify(self.bundle, 'probe', REV, sha)

    def test_refuse_untrusted_or_incomplete_measurements(self):
        self.fixture()
        path = self.samples / 'electron-common-probe-1.json'
        original = path.read_bytes()
        for root, key, value in [(None, 'unexpected', 'private'), (None, 'quitObserved', False),
                                 (None, 'driverDigest', 'f' * 64), (None, 'status', 'interrupted'),
                                 (None, 'asarDigest', '0' * 64), ('endCounts', 'images', 1),
                                 ('sni', 'serviceActivation', True), ('sni', 'registrationChecked', 1),
                                 ('sni', 'initialMenu', 'local'), ('sni', 'finalMenu', 'sharing-legacy')]:
            data = json.loads(original)
            (data[root] if root else data)[key] = value
            path.write_bytes(audit.canonical(data))
            with self.subTest(field=key), self.assertRaises(ValueError):
                self.evaluate()
        path.write_bytes(original)
        rows = audit.summary.parse_rows(path.with_suffix('.csv'))
        for key in ('zygoteCount', 'otherCount'):
            rows[-5][key] = 1
            with self.assertRaisesRegex(ValueError, 'population drop'):
                audit.check_sequence(rows, 'probe', True, True)
            rows[-5][key] = 0
        rows[-5]['rendererCount'] = 1
        with self.assertRaises(ValueError):
            audit.check_sequence(rows, 'probe', True, True)
        with self.assertRaises(ValueError):
            audit.check_sequence(rows[:-5] + rows[-4:], 'probe', True, True)
        extra = self.samples / '.unexpected'
        extra.touch()
        with self.assertRaises(ValueError):
            self.evaluate()
        extra.unlink()
        path.unlink()
        path.symlink_to('native-common-probe-1.json')
        with self.assertRaises(ValueError):
            self.evaluate()


if __name__ == '__main__':
    unittest.main()
