#!/usr/bin/python3
"""Check an extracted same-host SNI bundle using a trusted source checkout."""
from pathlib import Path
import argparse
import hashlib
import json
import math
import re
import stat
import sys

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[2]
LINUX = HERE.parent / 'linux'
SNI = HERE.parent / 'sni'
sys.path.insert(0, str(LINUX))
import summary
from summary import DURATION, SERVER, require

PHASES = {
    'probe': [('common', 'probe', 1), ('default', 'probe', 1)],
    'quick': [('common', 'short', 3), ('default', 'short', 3), ('common', 'cycles', 1),
              ('common', 'reconnect', 3)],
    'steady': [('common', 'idle', 1), ('default', 'idle', 1), ('common', 'active', 1),
               ('common', 'tray', 1), ('default', 'tray', 1)],
    'resident': [('common', 'resident', 1)],
}
FORMAL = ('quick', 'steady', 'resident')
VARIANTS = ('native', 'electron')
HASH = r'[0-9a-f]{64}'


def roster(phase):
    index = 0
    for part in (FORMAL if phase == 'complete' else (phase,)):
        for group, scenario, count in PHASES[part]:
            for number in range(1, count + 1):
                for name in (VARIANTS[::-1] if index % 2 else VARIANTS):
                    yield name, group, scenario, number
                index += 1


def label(case):
    return '-'.join(map(str, case))


def digest(*paths):
    h = hashlib.sha256()
    for path in paths:
        with path.open('rb') as handle:
            for data in iter(lambda: handle.read(1024 * 1024), b''):
                h.update(data)
    return h.hexdigest()


def canonical(obj):
    return (json.dumps(obj, allow_nan=False, sort_keys=True, ensure_ascii=False, indent=2) + '\n').encode()


def keys(obj, names):
    require(type(obj) is dict and set(obj) == set(names), 'missing or unrecognized fields')


def numbers(obj, names, positive=False, integral=False):
    for name in names:
        value = obj[name]
        require(type(value) in ((int,) if integral else (int, float)) and math.isfinite(value)
                and (value > 0 if positive else value >= 0), 'invalid measurement')


def layout(path, names):
    require(stat.S_ISDIR(path.lstat().st_mode), 'directory or symlink mismatch')
    require({p.name for p in path.iterdir()} == set(names), 'missing or unexpected files')


def regular(path):
    info = path.lstat()
    require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and 0 < info.st_size < 2**21,
            'expected a small, non-linked regular file')


def decode(path):
    def unique(items):
        obj = dict(items)
        require(len(obj) == len(items), 'duplicate JSON key')
        return obj
    return json.loads(path.read_bytes(), object_pairs_hook=unique)


def check_identity(builds):
    keys(builds, VARIANTS)
    for variant in VARIANTS:
        build = builds[variant]
        keys(build, ('executableBytes', 'packageBytes', 'runtime', 'executableDigest', 'asarDigest'))
        numbers(build, ('executableBytes', 'packageBytes'), positive=True, integral=True)
        require(re.fullmatch(HASH, build['executableDigest'])
                and re.fullmatch(r'\d+\.\d+\.\d+', build['runtime']), 'bad binary identity')
        if variant == 'electron':
            require(re.fullmatch(HASH, build['asarDigest']) and build['packageBytes'] > build['executableBytes'],
                    'missing Electron resources')
        else:
            require(build['asarDigest'] is None and build['packageBytes'] == build['executableBytes'],
                    'unexpected native resources')


def source():
    base = digest(*(LINUX / f for f in ('bench.py', 'fixture.mjs', 'x11.py', 'metrics.py')))
    adapter = digest(*(SNI / f for f in ('measure.py', 'run.py', 'scenario.py', 'watcher.py')))
    return dict(base=base, adapter=adapter, driver=hashlib.sha256((base + adapter).encode()).hexdigest(),
                server=digest(ROOT / 'tests/next/server.mjs'),
                native=digest(LINUX / 'native.json'), electron=digest(LINUX / 'web.json'))


def check_panel(data, reporting, code):
    state = 'sharing' if reporting else 'local'
    fixed = dict(baseDriverDigest=code['base'], adapterDigest=code['adapter'], registrationChecked=True,
                 privateSession=True, serviceActivation=False, panelOutsideTestPidNamespace=True,
                 temporaryMount=True, glesDigest=None, initialMenu=state, finalMenu=state)
    times = ('postReadyCheckMs', 'postRunCheckMs')
    keys(data, (*fixed, *times, 'excludedSupport'))
    require(canonical({k: data[k] for k in fixed}) == canonical(fixed), 'wrong tray or isolation state')
    numbers(data, times)
    support = data['excludedSupport']
    keys(support, ('elapsedMs', 'panelDriver', 'busDaemon'))
    numbers(support, ('elapsedMs',), positive=True)
    for role in ('panelDriver', 'busDaemon'):
        sample = support[role]
        keys(sample, ('first', 'last', 'cpuMs', 'cpuPctOneCore'))
        numbers(sample, ('cpuMs', 'cpuPctOneCore'))
        for boundary in ('first', 'last'):
            memory = sample[boundary]
            keys(memory, ('pssKiB', 'privateKiB'))
            numbers(memory, memory, integral=True)


def check_sequence(rows, scenario, electron, reporting):
    pending = iter(rows)

    def take(stage, visible, cycle=None):
        row = next(pending, None)
        require(row and (row['stage'], row['visible'], row['cycle']) == (stage, visible, cycle),
                'wrong phase, visibility or cycle')
        if visible:
            require(bool(row['rendererCount']) == electron,
                    f"renderer classification failed during {stage}, renderers={row['rendererCount']}, "
                    f"zygotes={row['zygoteCount']}, other={row['otherCount']}")
        return row

    def segment(stage, seconds, visible, period=5):
        part = [take(stage, visible) for _ in range(1 + seconds // period)]
        first, last = part[0], part[-1]
        require(first['intervalMs'] == 0 and last['intervalMs'] >= seconds * 1000 - 1
                and all(a['intervalMs'] < b['intervalMs'] for a, b in zip(part, part[1:])),
                'truncated or unordered sampling phase')
        if seconds >= 11:
            require(last['samplesValid'] > first['samplesValid'], 'sampling stopped')
            if reporting:
                require(last['confirmed'] > first['confirmed'], 'reporting stopped')
        if not visible:
            require(all(r['rendererCount'] == 0 for r in part if r['intervalMs'] >= 26000),
                    'renderer still alive after release grace period')

    ready = take('ready', True)
    require(ready['interactive'] and (not reporting or ready['confirmed']), 'not ready')
    restores = 0
    if scenario == 'probe':
        segment('active', 12, True, 2)
        segment('tray', 32, False, 2)
        segment('reopened', 3, True, 1)
        restores = 1
    elif scenario in DURATION:
        visible = scenario in ('idle', 'active')
        if not visible:
            segment('opened', 3, True, 1)
        segment('settling', 35, visible)
        segment(scenario, DURATION[scenario], visible)
    elif scenario == 'reconnect':
        offline = [r for r in rows if r['stage'] == 'offline']
        recovery = [r for r in rows if r['stage'] == 'recovery']
        require(offline and recovery and offline[0]['confirmed'] == offline[-1]['confirmed']
                and recovery[-1]['confirmed'] == offline[-1]['confirmed'] + 1, 'missing recovery')
        for row in offline + recovery:
            take(row['stage'], True)
        segment('after', 12, True, 1)
    else:
        restores = 30 if scenario == 'cycles' else 3
        segment('settling', 5, True, 1)
        for number in range(1, restores + 1):
            take('hidden', False, number)
            take('opened', True, number)
        segment('after', 10, True, 2)
    require(next(pending, None) is None, 'unexpected trailing samples')
    if electron and scenario in ('probe', 'tray', 'resident'):
        # A worker losing its label cannot prove release. The combined
        # population must also fall once the 20-second grace period ends.
        def workers(row):
            return row['rendererCount'] + row['zygoteCount'] + row['otherCount']

        visible = [workers(r) for r in rows if r['visible']]
        hidden = [workers(r) for r in rows if not r['visible'] and r['intervalMs'] >= 26000]
        require(visible and hidden and max(hidden) < min(visible),
                'renderer disappeared without a corresponding population drop')
    require(rows[-1]['interactive'] >= 1 + restores and rows[-1]['hidden'] >= max(
        restores, int(scenario in ('tray', 'resident'))), 'missing lifecycle events')
    return restores


def check_run(directory, case, revision, builds, code):
    variant, group, scenario, number = case
    path = directory / label(case)
    data = decode(path.with_suffix('.json'))
    rows = summary.parse_rows(path.with_suffix('.csv'))
    reporting = group == 'common' and scenario != 'idle'
    fixed = dict(schema=1, variant=variant, group=group, reporting=reporting, revision=revision, period=5,
                 scenario=scenario, round=number, status='complete', arch='x86_64', display='1600x1000x24', dpi=96,
                 cpuMax=None, memoryMax=None, driverDigest=code['driver'], serverDigest=code['server'],
                 actionsDigest=code[variant] if reporting else None, **builds[variant])
    if scenario not in ('tray', 'resident'):
        fixed['quitObserved'] = True
    sizes = ('hz', 'threadsAvailable', 'width', 'height', 'initialWidth', 'initialHeight')
    times = ['coldMappedMs', 'firstInteractiveMs', 'elapsedMs']
    if reporting:
        times.append('firstAckObservedMs')
    if scenario == 'reconnect':
        times += ['outageMs', 'recoveredMs', 'outageAttempts']
    keys(data, (*fixed, *sizes, *times, 'startedUtc', 'os', 'kernel', 'sni', 'endCounts', 'restores'))
    require(canonical({k: data[k] for k in fixed}) == canonical(fixed), 'mismatched run or unclean quit')
    numbers(data, sizes, positive=True, integral=True)
    numbers(data, times)
    require(re.fullmatch(r'Ubuntu 22\.04(?:\.\d+)? LTS', data['os'])
            and re.fullmatch(r'[0-9][0-9A-Za-z.+_-]{2,79}', data['kernel'])
            and re.fullmatch(r'\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ', data['startedUtc']), 'unexpected environment')
    require(group != 'common' or (data['width'], data['height']) == (1280, 840), 'wrong geometry')
    require(data['elapsedMs'] >= rows[-1]['tMs'], 'elapsed time mismatch')
    check_panel(data['sni'], reporting, code)
    count = check_sequence(rows, scenario, variant == 'electron', reporting)
    require(type(data['restores']) is list and len(data['restores']) == count, 'wrong restore count')
    for restore in data['restores']:
        keys(restore, ('mappedMs', 'interactiveMs'))
        numbers(restore, restore)
    end = data['endCounts']
    keys(end, SERVER)
    numbers(end, SERVER, integral=True)
    require(end['images'] == 0 and end['confirmed'] <= end['reports']
            and all(end[k] >= rows[-1][k] for k in SERVER)
            and (end['confirmed'] > 0 if reporting else end['reports'] == 0), 'unexpected reporting')
    return {k: data[k] for k in summary.RIG}, len(rows)


def evaluate(directory, phase, revision, builds, packages):
    require(re.fullmatch('[0-9a-f]{40}', revision) and re.fullmatch(HASH, packages), 'invalid source digest')
    check_identity(builds)
    files = [label(c) + suffix for c in roster(phase) for suffix in ('.csv', '.json')]
    layout(directory, files)
    for name in files:
        regular(directory / name)
    code = source()
    rig = None
    points = {}
    for case in roster(phase):
        current, count = check_run(directory, case, revision, builds, code)
        rig = rig or current
        require(current == rig, 'changed host or workload')
        points[label(case)] = count
    if phase == 'probe':
        report = dict(rig=rig, points=points)
    else:
        report = summary.report([directory], require_series=phase == 'complete')
        require(set(report['runs']) == set(points), 'unreported samples')
    manifest = dict(schema=1, phase=phase, revision=revision, builds=builds, packages=packages,
                    files={name: digest(directory / name) for name in files},
                    summary=hashlib.sha256(canonical(report)).hexdigest())
    return canonical(manifest), canonical(report)


def verify(bundle, phase, revision, expected):
    layout(bundle, ('manifest.json', 'summary.json', 'samples'))
    manifest = bundle / 'manifest.json'
    result = bundle / 'summary.json'
    regular(manifest)
    regular(result)
    require(re.fullmatch(HASH, expected) and digest(manifest) == expected, 'wrong manifest digest')
    data = decode(manifest)
    wanted, report = evaluate(bundle / 'samples', phase, revision, data['builds'], data['packages'])
    require(wanted == manifest.read_bytes() and report == result.read_bytes(), 'changed archive or summary')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('directory', type=Path)
    parser.add_argument('--phase', choices=(*PHASES, 'complete'), required=True)
    parser.add_argument('--revision', required=True)
    parser.add_argument('--manifest-sha256', required=True, help='read from the successful job log')
    opts = parser.parse_args()
    verify(opts.directory, opts.phase, opts.revision, opts.manifest_sha256)
    print('Verified', opts.phase, opts.revision)
