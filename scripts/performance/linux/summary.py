#!/usr/bin/env python3
"""Validate isolated Linux runs and summarize them without estimating missing events."""
import argparse
from collections import defaultdict
import csv
import json
import math
from pathlib import Path
import re
from statistics import median

from bench import DURATION, TAGS
from metrics import ROLES

RUN = re.compile(r'(baseline|web|electron|native)-(default|common)-(short|idle|active|tray|cycles|reconnect|resident)-([1-9]\d?|100)')
SERVER = ('reports', 'confirmed', 'images', 'exits', 'metricProbes', 'authorizations', 'metadata')
INTERVALS = ('cpuPct', 'groupCpuPct', 'groupThrottledMs')
GAUGES = ('privateKiB', 'pssKiB', 'processes', 'threads', 'fds', 'scanMs')
FIELDS = {'tMs', 'stage', 'intervalMs', 'cycle', 'visible', *GAUGES, *INTERVALS, *SERVER, *TAGS.values(),
          *(role + unit for role in ROLES for unit in ['KiB', 'Count'])}
RIG = ('driverDigest', 'serverDigest', 'period', 'os', 'arch', 'kernel', 'hz', 'cpuMax', 'memoryMax',
       'threadsAvailable', 'display', 'dpi')
BINARY = ('revision', 'runtime', 'executableDigest', 'asarDigest', 'packageBytes')


def require(ok, reason):
    if not ok:
        raise ValueError(reason)


def stats(values):
    items = sorted(n for n in values if n is not None)
    if not items:
        return None
    return dict(n=len(items), min=round(items[0], 3), median=round(median(items), 3),
                p95=round(items[math.ceil(.95 * len(items)) - 1], 3), peak=round(items[-1], 3))


def parse_rows(path):
    with path.open() as handle:
        source = csv.DictReader(handle)
        require(len(source.fieldnames or []) == len(FIELDS) and set(source.fieldnames) == FIELDS, 'unknown columns')
        rows = []
        for raw in source:
            require(None not in raw and None not in raw.values(), 'truncated or extra columns')
            row = {'stage': raw.pop('stage')}
            for key, text in raw.items():
                if not text and key in (*INTERVALS, 'cycle'):
                    row[key] = None
                    continue
                v = float(text)
                require(math.isfinite(v) and v >= 0, 'invalid reading')
                if key not in (*INTERVALS, 'intervalMs', 'tMs', 'scanMs'):
                    require(v.is_integer(), 'fractional event count')
                    v = int(v)
                row[key] = v
            require(row['mainCount'] == 1 and row['visible'] in (0, 1), 'missing client or invalid window state')
            require(sum(row[r + 'KiB'] for r in ROLES) == row['privateKiB'], 'role memory mismatch')
            require(sum(row[r + 'Count'] for r in ROLES) == row['processes'], 'role count mismatch')
            require(row['confirmed'] <= row['reports'] and row['images'] == 0, 'unexpected response or image')
            if rows:
                require(row['tMs'] > rows[-1]['tMs'], 'clock did not advance')
                require(all(row[k] >= rows[-1][k] for k in (*SERVER, *TAGS.values())), 'counter reset')
            rows.append(row)
    require(rows and rows[0]['stage'] == 'ready', 'no initial sample')
    return rows


def gauges(rows):
    result = {}
    for key in (*GAUGES, *INTERVALS):
        # The first CPU interval crosses the boundary to the previous stage.
        selected = rows[1:] if key in INTERVALS else rows
        scale = 1024 if key.endswith('KiB') else 1
        result[key.replace('KiB', 'MiB')] = stats(r[key] / scale for r in selected if r[key] is not None)
    return result


def trend(rows):
    count = max(1, len(rows) // 5)
    changes = {}
    for key in ['privateKiB', 'pssKiB', 'threads', 'fds', *(role + 'KiB' for role in ROLES)]:
        scale = 1024 if key.endswith('KiB') else 1
        first, last = (median(row[key] for row in batch) / scale for batch in (rows[:count], rows[-count:]))
        changes[key.replace('KiB', 'MiB')] = round(last - first, 3)
    return {'pointsPerEdge': count, 'lastMinusFirst': changes}


def stable(meta, rows):
    job, period = meta['scenario'], meta['period']
    selected = [r for r in rows if r['stage'] == job]
    require(len(selected) == 1 + math.ceil(DURATION[job] / period), 'incomplete stable run')
    require(selected[0]['intervalMs'] == 0 and selected[-1]['intervalMs'] >= DURATION[job] * 1000 - 1,
            'stable duration too short')
    require(all(a['intervalMs'] < b['intervalMs'] for a, b in zip(selected, selected[1:])), 'invalid sample order')
    require(all(r['visible'] == (job in ['idle', 'active']) for r in selected), 'wrong map state')
    delta = {k: selected[-1][k] - selected[0][k] for k in (*SERVER, 'samplesValid', 'samplesIncomplete')}
    require(delta['confirmed'] <= delta['reports'], 'ambiguous confirmation boundary')
    if meta['reporting']:
        require(delta['confirmed'] > 0, 'no successful reports')
    if meta['variant'] == 'baseline':
        # The legacy ping is not an acknowledgment of the complete metrics collection.
        delta['samplesValid'] = delta['samplesIncomplete'] = None
    else:
        require(delta['samplesValid'] > 0, 'sampling stopped')
    by_role = {role: stats(r[role + 'KiB'] / 1024 for r in selected if r[role + 'Count']) for role in ROLES}
    return dict(stableSeconds=round(selected[-1]['intervalMs'] / 1000, 5), points=len(selected),
                stable=gauges(selected), privateMiBByRole=by_role,
                trend=trend(selected), observed=delta,
                gapMs=stats(b['tMs'] - a['tMs'] for a, b in zip(selected, selected[1:])))


def read(path):
    meta = json.loads(path.read_bytes())
    variant, group, job, number = RUN.fullmatch(path.stem).groups()
    require(meta['status'] == 'complete' and meta['schema'] == 1, 'incomplete or unsupported run')
    require([meta[k] for k in ('variant', 'group', 'scenario', 'round')] == [variant, group, job, int(number)],
            'metadata mismatch')
    require(meta['reporting'] == (group == 'common' and job != 'idle'), 'wrong workload')
    if group == 'common':
        require((meta['width'], meta['height']) == (1280, 840), 'wrong window size')
    rows = parse_rows(path.with_suffix('.csv'))
    end = meta['endCounts']
    require(not end['images'] and end['confirmed'] <= end['reports'], 'unexpected report')
    require(all(end[k] >= rows[-1][k] for k in SERVER), 'final counts decreased')
    require(end['confirmed'] > 0 if meta['reporting'] else end['reports'] == 0, 'wrong reporting state')
    out = dict(id=path.stem, pointsTotal=len(rows), runSeconds=round(meta['elapsedMs'] / 1000, 3),
               coldMappedMs=meta['coldMappedMs'], firstInteractiveMs=meta.get('firstInteractiveMs'),
               packageMiB=round(meta['packageBytes'] / 1024**2, 3), counts=end,
               postReadyGroupCpuPct=stats(r['groupCpuPct'] for r in rows[1:]),
               postReadyGroupThrottledMs=round(sum(r['groupThrottledMs'] for r in rows[1:]), 3)
               if all(r['groupThrottledMs'] is not None for r in rows[1:]) else None)
    if job in DURATION:
        out.update(stable(meta, rows))
    elif job == 'reconnect':
        require(meta['outageAttempts'] > 0 and meta['outageMs'] >= 18000, 'no verified outage')
        out.update(outageMs=meta['outageMs'], outageAttempts=meta['outageAttempts'], recoveryMs=meta['recoveredMs'])
    else:
        count = 30 if job == 'cycles' else 3
        require(len(meta['restores']) == count, 'wrong number of restorations')
        phases = [(r['stage'], r['cycle'], r['visible']) for r in rows if r['stage'] in ('hidden', 'opened')]
        require(phases == [(name, i, show) for i in range(1, count + 1)
                           for show, name in enumerate(['hidden', 'opened'])], 'incomplete hide/restore')
        out.update(restoreMappedMs=stats(r['mappedMs'] for r in meta['restores']),
                   restoreInteractiveMs=stats(r['interactiveMs'] for r in meta['restores']))
        if job == 'cycles':
            opened = [r for r in rows if r['stage'] == 'opened']
            out.update(openedTrend=trend(opened))
    return meta, out


def report(directories, require_series):
    groups = defaultdict(list)
    versions = {}
    rig = None
    runs = {}
    for directory in directories:
        for path in sorted(directory.iterdir()):
            if path.suffix not in ['.csv', '.json'] or not RUN.fullmatch(path.stem):
                continue
            if path.suffix == '.csv':
                require(not require_series or path.with_suffix('.json').exists(), 'unfinished CSV')
                continue
            try:
                meta, run = read(path)
            except (KeyError, ValueError, OSError, TypeError) as exc:
                raise ValueError(path.stem + ': invalid measurements') from exc
            require(path.stem not in runs, 'duplicate run')
            runs[path.stem] = run
            signature = {k: meta[k] for k in RIG}
            rig = rig or signature
            require(rig == signature, 'rig, driver or fixture changed')
            variant, group, job = meta['variant'], meta['group'], meta['scenario']
            version = {k: meta[k] for k in BINARY}
            require(versions.setdefault(variant, version) == version, 'binary changed within variant')
            groups[(variant, group, job)].append(run)
    require(runs, 'no completed runs')
    if require_series:
        for variant, group in {(a, b) for (a, b, _) in groups}:
            jobs = ['short', 'idle', 'tray']
            if group == 'common':
                jobs.extend(['active', 'cycles', 'reconnect', 'resident'])
            for job in jobs:
                count = 3 if job in ['short', 'reconnect'] else 1
                require(len(groups.get((variant, group, job), [])) >= count, 'missing rounds for ' + job)
    summaries = {}
    for (variant, group, job), parts in groups.items():
        summary = {'runs': len(parts)}
        if job in DURATION:
            for key in ['privateMiB', 'pssMiB', 'cpuPct']:
                summary[key] = stats(p['stable'][key]['median'] for p in parts if p['stable'][key])
        elif job == 'reconnect':
            summary['recoveryMs'] = stats(p['recoveryMs'] for p in parts)
        else:
            if job == 'short':
                for key in ['coldMappedMs', 'firstInteractiveMs']:
                    summary[key] = stats(p[key] for p in parts)
            for key in ['restoreMappedMs', 'restoreInteractiveMs']:
                summary[key] = stats(p[key]['median'] for p in parts if p[key])
        summaries['-'.join((variant, group, job))] = summary
    deltas = {}
    caveats = {}
    for (variant, group, job) in groups:
        label = '-'.join((variant, group, job))
        for reference in ['baseline', 'electron']:
            base = '-'.join((reference, group, job))
            if base == label or base not in summaries or variant == 'baseline':
                continue
            a, b = summaries[label], summaries[base]
            comparison = label + ' vs ' + reference
            warnings = []
            if job in DURATION:
                for counter in ['reports', 'confirmed', 'samplesValid']:
                    def observations(key):
                        return stats(p['observed'][counter] for p in groups[(key, group, job)])
                    candidate, baseline = observations(variant), observations(reference)
                    if candidate is None or baseline is None:
                        warnings.append('missing-' + counter)
                    elif abs(candidate['median'] - baseline['median']) > 1:
                        warnings.append('different-count-' + counter)
            elif job in ['short', 'cycles'] and (not a['restoreInteractiveMs'] or not b['restoreInteractiveMs']):
                warnings.append('missing-interactive')
            if min(a['runs'], b['runs']) < (3 if job in ['short', 'reconnect'] else 1):
                warnings.append('insufficient-rounds')
            caveats[comparison] = warnings
            deltas[comparison] = {
                key: round(100 * (a[key]['median'] / b[key]['median'] - 1), 2)
                for key in a if key != 'runs' and a[key] and b[key] and b[key]['median'] > 0
            }
    return dict(rig=rig, versions=versions, groups=summaries, medianChangePct=deltas, caveats=caveats, runs=runs)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('directory', type=Path, nargs='+')
    parser.add_argument('--require-series', action='store_true', help='reject missing rounds or unfinished CSV files')
    args = parser.parse_args()
    print(json.dumps(report(args.directory, args.require_series), ensure_ascii=False, indent=2, allow_nan=False))
