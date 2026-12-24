"""Closed set of reviewed Linux lab inputs. Files are admitted, never scrubbed in place."""
import hashlib
import json
import re
from datetime import datetime

# Independent review anchors. An input directory or its own manifest cannot
# enroll itself. New experiments require a separate review of the raw evidence.
APPROVED = {
    'baseline': 'e8bcecc6c1b5b8f540e13dcaccac196fd4909aa2bb242a2dcabcd5f709096b8d',
    'web': '8fdee4ca9294b301a20d42c9d58f0b78f8a9c6748619e0d475e9733cabc22e49',
}
RIG = {
    'driverDigest': '13188a8a125d6d948b31dbcddf5ad5c7a1ffe72480417f2e2a007a2cbc61afe2',
    'serverDigest': '12d02ff1ed2b27e55738e7634c4d847f6a1ca0679effc65313cc14a1802af83f',
    'period': 5, 'os': 'Debian GNU/Linux 13 (trixie)', 'arch': 'x86_64', 'kernel': '6.18.64',
    'hz': 100, 'cpuMax': '400000 100000', 'memoryMax': '17179869184',
    'threadsAvailable': 5, 'display': '1600x1000x24', 'dpi': 96,
}
BINARY = ('revision', 'runtime', 'executableDigest', 'asarDigest', 'packageBytes')
SERVER = ('reports', 'confirmed', 'images', 'exits', 'metricProbes', 'authorizations', 'metadata')
DURATION = {'idle': 300, 'active': 600, 'tray': 900, 'resident': 3600}
MAX_TIME = 4_500_000
ROLES = ('main', 'renderer', 'gpu', 'zygote', 'utility', 'other')


class Rejected(Exception):
    """Only fixed diagnostic codes may leave the tool."""


def check(condition, code):
    if not condition:
        raise Rejected(code)


def digest(data):
    return hashlib.sha256(data).hexdigest()


def encode(value):
    return (json.dumps(value, indent=2, ensure_ascii=False, allow_nan=False) + '\n').encode('utf-8')


def parse(data):
    def unique(pairs):
        check(len(dict(pairs)) == len(pairs), 'duplicate-key')
        return dict(pairs)

    def reject(_):
        raise Rejected('invalid-number')

    obj = json.loads(data.decode('utf-8'), object_pairs_hook=unique, parse_constant=reject)
    # The recorder uses one spelling, no escapes for path separators, trailing
    # blanks, additional records, Unicode BOMs or insignificant data channels.
    check(encode(obj) == data, 'noncanonical-json')
    return obj


def fields(obj, names):
    check(type(obj) is dict and set(obj) == set(names), 'unexpected-fields')


def same(actual, expected):
    # True and 1 (and 0 and 0.0) must not compare equal for pinned values.
    check(type(actual) is type(expected) and actual == expected, 'inconsistent-value')


def bounded(n, low=0, high=MAX_TIME, integer=False):
    check((type(n) is int or (not integer and type(n) is float)) and low <= n <= high,
          'out-of-range')


def runs(variant):
    tasks = {}
    for group in ('common', 'default'):
        jobs = ['short', 'idle', 'tray']
        if group == 'common':
            jobs.extend(['cycles', 'active', 'reconnect', 'resident'])
        for job in jobs:
            rounds = 3 if job in ('short', 'reconnect') else 1
            for number in range(1, rounds + 1):
                tasks[f'{variant}-{group}-{job}-{number}'] = (group, job, number)
    return dict(sorted(tasks.items()))


def manifest(data):
    spec = parse(data)
    fields(spec, ('schema', 'experiment', 'variant', 'rig', 'build', 'summarySha256', 'samples'))
    same(spec['schema'], 1)
    same(spec['experiment'], 'synthetic-x11-loopback')
    variant = spec['variant']
    check(type(variant) is str and variant in APPROVED, 'unreviewed-variant')
    fields(spec['rig'], RIG)
    for key, expected in RIG.items():
        same(spec['rig'][key], expected)
    b = spec['build']
    fields(b, (*BINARY, 'executableBytes', 'initialWidth', 'initialHeight', 'actionsDigest'))
    same(b['runtime'], '40.8.0')
    check(re.fullmatch('[0-9a-f]{7}|[0-9a-f]{40}', b['revision']), 'invalid-revision')
    bounded(b['executableBytes'], 1, 2**32, True)
    bounded(b['packageBytes'], b['executableBytes'], 2**33, True)
    bounded(b['initialWidth'], 300, 1600, True)
    bounded(b['initialHeight'], 400, 1000, True)
    fields(spec['samples'], (name + ext for name in runs(variant) for ext in ('.csv', '.json')))
    hashes = [b['executableDigest'], b['asarDigest'], spec['summarySha256'], *spec['samples'].values()]
    if variant == 'baseline':
        same(b['actionsDigest'], None)
    else:
        hashes.append(b['actionsDigest'])
    check(all(type(h) is str and re.fullmatch('[0-9a-f]{64}', h) for h in hashes), 'invalid-hash')
    check(digest(data) == APPROVED[variant], 'unreviewed-manifest')
    return spec


def metadata(data, spec, group, job, number):
    m = parse(data)
    variant = spec['variant']
    reporting = group == 'common' and job != 'idle'
    candidate = variant != 'baseline'
    b = spec['build']
    pinned = dict(schema=1, variant=variant, group=group, scenario=job, round=number,
                  status='complete', reporting=reporting, **spec['rig'], **b)
    if not reporting:
        pinned['actionsDigest'] = None
    if group == 'common':
        pinned.update(width=1280, height=840)
    else:
        pinned.update(width=b['initialWidth'], height=b['initialHeight'])
    extra = ['startedUtc', 'coldMappedMs', 'elapsedMs', 'restores', 'endCounts']
    if reporting:
        extra.append('firstAckObservedMs')
    if candidate:
        extra.append('firstInteractiveMs')
        if job not in ('tray', 'resident'):
            extra.append('quitObserved')
    if job == 'reconnect':
        extra.extend(('recoveredMs', 'outageAttempts', 'outageMs'))
    fields(m, (*pinned, *extra))
    for key, value in pinned.items():
        same(m[key], value)
    date = datetime.strptime(m['startedUtc'], '%Y-%m-%dT%H:%M:%SZ')
    same(m['startedUtc'], date.strftime('%Y-%m-%dT%H:%M:%SZ'))
    bounded(m['elapsedMs'], 1)
    for key in ('coldMappedMs', 'firstInteractiveMs', 'firstAckObservedMs'):
        if key in m:
            bounded(m[key], 0.01, m['elapsedMs'])
    if reporting:
        check(m['firstAckObservedMs'] >= m['coldMappedMs'], 'premature-ack')
    if 'quitObserved' in m:
        check(type(m['quitObserved']) is bool, 'invalid-quit')
    if job == 'reconnect':
        bounded(m['outageAttempts'], 1, 100, True)
        bounded(m['outageMs'], 18_000, m['elapsedMs'])
        bounded(m['recoveredMs'], 0, 90_000)
    count = {'short': 3, 'cycles': 30}.get(job, 0)
    check(type(m['restores']) is list and len(m['restores']) == count, 'restores')
    for item in m['restores']:
        fields(item, ('mappedMs', 'interactiveMs'))
        bounded(item['mappedMs'], 0.01, 45_000)
        if candidate:
            # V is an internal pipe observation and can precede X11 mapping.
            bounded(item['interactiveMs'], 0.01, 60_000)
        else:
            same(item['interactiveMs'], None)
    fields(m['endCounts'], SERVER)
    for n in m['endCounts'].values():
        bounded(n, 0, 10_000, True)
    return m
