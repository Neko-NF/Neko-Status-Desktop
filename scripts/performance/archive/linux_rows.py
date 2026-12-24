"""Validate the Linux v1 recorder's exact CSV dialect and run boundaries."""
import re
from evidence import DURATION, MAX_TIME, ROLES, SERVER, bounded, check, same

EVENTS = ('samplesValid', 'samplesIncomplete', 'interactive', 'hidden', 'quit')
RATES = ('cpuPct', 'groupCpuPct', 'groupThrottledMs')
COLUMNS = ('tMs', 'stage', 'intervalMs', 'cycle', 'scanMs', 'visible',
           'privateKiB', 'pssKiB', 'cpuPct', 'processes', 'threads', 'fds',
           'groupCpuPct', 'groupThrottledMs',
           *(r + unit for unit in ('KiB', 'Count') for r in ROLES), *SERVER, *EVENTS)
UINT = re.compile(r'(?:0|[1-9][0-9]{0,8})')
DECIMAL = re.compile(r'(?:0|[1-9][0-9]{0,8})(?:\.[0-9]{1,3})?')


def read_rows(data, meta):
    check(data.endswith(b'\n') and b'\r' not in data, 'csv-lines')
    header, *body = data.decode('ascii').split('\n')[:-1]
    same(header, ','.join(COLUMNS))
    check(1 < len(body) <= 800, 'csv-length')
    rows = []
    baseline = meta['variant'] == 'baseline'
    for index, line in enumerate(body):
        values = line.split(',')
        check(len(values) == len(COLUMNS), 'csv-width')
        row = {}
        for key, text in zip(COLUMNS, values):
            if key == 'stage':
                row[key] = text
            elif key == 'cycle' and not text:
                row[key] = None
            elif key in RATES and not index:
                same(text, '')
                row[key] = None
            elif key in (*RATES, 'intervalMs', 'scanMs', 'tMs'):
                check(DECIMAL.fullmatch(text), 'csv-decimal')
                row[key] = float(text)
                bounded(row[key], 0, MAX_TIME if key in ('intervalMs', 'tMs') else 100_000)
            else:
                check(UINT.fullmatch(text), 'csv-integer')
                row[key] = int(text)
                bounded(row[key], 0, 16 * 1024**2 if key.endswith('KiB') else 100_000, True)
        check(row['mainCount'] == 1 and 0 < row['processes'] <= row['threads'] and row['fds'] > 0,
              'process-count')
        check(sum(row[r + 'Count'] for r in ROLES) == row['processes'], 'role-count')
        check(sum(row[r + 'KiB'] for r in ROLES) == row['privateKiB'] > 0, 'role-bytes')
        check(row['privateKiB'] <= row['pssKiB'] and all(
            row[r + 'Count'] or not row[r + 'KiB'] for r in ROLES), 'role-memory')
        check(row['confirmed'] <= row['reports'] and not (row['images'] or row['exits'] or row['quit']),
              'unexpected-traffic')
        if not meta['reporting']:
            check(not (row['reports'] or row['authorizations'] or row['metadata']), 'reporting-off')
        if baseline:
            check(not any(row[k] for k in (*EVENTS, 'authorizations')), 'legacy-events')
        else:
            check(not row['metricProbes'] and not row['metadata'], 'candidate-events')
        if rows:
            check(row['tMs'] > rows[-1]['tMs'], 'nonmonotonic-time')
            check(all(row[k] >= rows[-1][k] for k in (*SERVER, *EVENTS)), 'counter-reset')
        rows.append(row)
    same({k: rows[-1][k] for k in SERVER}, meta['endCounts'])
    check(rows[-1]['tMs'] <= meta['elapsedMs'], 'elapsed-time')
    check(rows[0]['tMs'] >= max(meta.get(k, 0) for k in
                                ('firstAckObservedMs', 'firstInteractiveMs', 'coldMappedMs')), 'ready-time')
    if meta['reporting']:
        check(rows[0]['confirmed'] > 0, 'no-confirmation')
        if not baseline:
            check(rows[0]['authorizations'] > 0, 'missing-authorization')
    timeline(rows, meta)
    return rows


def timeline(rows, meta):
    job = meta['scenario']
    candidate = meta['variant'] != 'baseline'
    cursor = 0

    def take(name, shown=True, cycle=None):
        nonlocal cursor
        check(cursor < len(rows), 'missing-row')
        row = rows[cursor]
        cursor += 1
        check((row['stage'], row['visible'], row['cycle']) == (name, int(shown), cycle),
              'stage-order')
        if candidate:
            closed = cycle or 0
            if job in ('resident', 'tray') and name in ('settling', job):
                closed = 1
            if name == 'after':
                closed = len(meta['restores'])
            check(row['hidden'] == closed and row['interactive'] == closed + int(shown),
                  'window-events')
        return row

    def duration(name, seconds, period, shown=True):
        span = [take(name, shown) for _ in range(seconds // period + 1)]
        check(span[0]['intervalMs'] == 0 and span[-1]['intervalMs'] >= seconds * 1000 - 1,
              'short-duration')
        check(all(a['intervalMs'] < b['intervalMs'] for a, b in zip(span, span[1:])), 'phase-clock')
        if seconds >= 11:
            for key, active in [('samplesValid', candidate), ('confirmed', meta['reporting'])]:
                if active:
                    check(span[-1][key] > span[0][key], 'no-progress')

    ready = take('ready')
    check(ready['intervalMs'] == 0, 'ready-origin')
    if job in DURATION:
        visible = job in ('active', 'idle')
        if not visible:
            duration('opened', 3, 1)
        duration('settling', 35, meta['period'], visible)
        duration(job, DURATION[job], meta['period'], visible)
    elif job == 'reconnect':
        segments = {}
        for name in ('offline', 'recovery'):
            segment = []
            while cursor < len(rows) and rows[cursor]['stage'] == name:
                segment.append(take(name))
            check(segment and all(a['intervalMs'] < b['intervalMs'] for a, b in zip(segment, segment[1:])),
                  'missing-fault-sequence')
            segments[name] = segment
        offline, recovery = segments['offline'], segments['recovery']
        check(offline[-1]['intervalMs'] < 18_000 and recovery[-1]['intervalMs'] <= meta['recoveredMs'],
              'outage-clock')
        check(offline[-1]['confirmed'] == ready['confirmed'] and
              recovery[-1]['confirmed'] == ready['confirmed'] + 1, 'recovery-count')
        failed = sum(recovery[0][k] - ready[k] for k in ('reports', 'authorizations'))
        same(failed, meta['outageAttempts'])
        duration('after', 12, 1)
    else:
        duration('settling', 5, 1)
        for n in range(1, len(meta['restores']) + 1):
            before = take('hidden', False, n)
            after = take('opened', True, n)
            check(after['intervalMs'] > before['intervalMs'], 'cycle-clock')
        duration('after', 10, 2)
    check(cursor == len(rows), 'extra-stage')
