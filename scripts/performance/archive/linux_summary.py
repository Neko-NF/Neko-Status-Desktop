"""Independently replay one v1 report, without loading code from an input directory."""
from math import ceil
from statistics import median

from evidence import BINARY, DURATION, ROLES, SERVER, check, digest, encode, metadata, runs
from linux_rows import RATES, read_rows

GAUGES = ('privateKiB', 'pssKiB', 'processes', 'threads', 'fds', 'scanMs')


def stats(values):
    observations = sorted(v for v in values if v is not None)
    if not observations:
        return None
    size = len(observations)
    return dict(n=size, min=round(observations[0], 3), median=round(median(observations), 3),
                p95=round(observations[ceil(.95 * size) - 1], 3), peak=round(observations[-1], 3))


def trend(rows):
    n = max(1, len(rows) // 5)
    changes = {}
    for key in ('privateKiB', 'pssKiB', 'threads', 'fds', *(role + 'KiB' for role in ROLES)):
        divisor = 1024 if key.endswith('KiB') else 1
        first, last = (median(r[key] for r in portion) / divisor for portion in (rows[:n], rows[-n:]))
        changes[key.replace('KiB', 'MiB')] = round(last - first, 3)
    return dict(pointsPerEdge=n, lastMinusFirst=changes)


def steady(meta, samples):
    rows = [r for r in samples if r['stage'] == meta['scenario']]
    # Omit the first rate, which spans the settling/steady boundary. Keep its
    # instantaneous gauges. Never infer an absent renderer's standalone cost.
    stable = {}
    for key in (*GAUGES, *RATES):
        divisor = 1024 if key.endswith('KiB') else 1
        portion = rows[1:] if key in RATES else rows
        stable[key.replace('KiB', 'MiB')] = stats(r[key] / divisor for r in portion if r[key] is not None)
    roles = {role: stats(r[role + 'KiB'] / 1024 for r in rows if r[role + 'Count']) for role in ROLES}
    delta = {k: rows[-1][k] - rows[0][k] for k in (*SERVER, 'samplesValid', 'samplesIncomplete')}
    check(delta['confirmed'] <= delta['reports'], 'confirmation-boundary')
    if meta['variant'] == 'baseline':
        delta.update(samplesValid=None, samplesIncomplete=None)
    return dict(stableSeconds=round(rows[-1]['intervalMs'] / 1000, 5), points=len(rows), stable=stable,
                privateMiBByRole=roles, trend=trend(rows), observed=delta,
                gapMs=stats(b['tMs'] - a['tMs'] for a, b in zip(rows, rows[1:])))


def result(stem, meta, rows):
    run = dict(id=stem, pointsTotal=len(rows), runSeconds=round(meta['elapsedMs'] / 1000, 3),
               coldMappedMs=meta['coldMappedMs'], firstInteractiveMs=meta.get('firstInteractiveMs'),
               packageMiB=round(meta['packageBytes'] / (1024**2), 3), counts=meta['endCounts'],
               postReadyGroupCpuPct=stats(row['groupCpuPct'] for row in rows[1:]),
               postReadyGroupThrottledMs=round(sum(row['groupThrottledMs'] for row in rows[1:]), 3))
    job = meta['scenario']
    if job in DURATION:
        run.update(steady(meta, rows))
    elif job == 'reconnect':
        run.update(outageMs=meta['outageMs'], outageAttempts=meta['outageAttempts'], recoveryMs=meta['recoveredMs'])
    else:
        run.update(restoreMappedMs=stats(item['mappedMs'] for item in meta['restores']),
                   restoreInteractiveMs=stats(item['interactiveMs'] for item in meta['restores']))
        if job == 'cycles':
            run['openedTrend'] = trend([row for row in rows if row['stage'] == 'opened'])
    return run


def group_stats(job, parts):
    out = dict(runs=len(parts))
    if job in DURATION:
        for key in ('privateMiB', 'pssMiB', 'cpuPct'):
            out[key] = stats(p['stable'][key]['median'] for p in parts if p['stable'][key])
    elif job == 'reconnect':
        out['recoveryMs'] = stats(p['recoveryMs'] for p in parts)
    else:
        if job == 'short':
            for key in ('coldMappedMs', 'firstInteractiveMs'):
                out[key] = stats(p[key] for p in parts)
        for key in ('restoreMappedMs', 'restoreInteractiveMs'):
            out[key] = stats(p[key]['median'] for p in parts if p[key])
    return out


def replay(spec, samples):
    variant = spec['variant']
    version = {k: spec['build'][k] for k in BINARY}
    results, groups = {}, {}
    for stem, task in runs(variant).items():
        meta = metadata(samples[stem + '.json'], spec, *task)
        rows = read_rows(samples[stem + '.csv'], meta)
        results[stem] = result(stem, meta, rows)
        groups.setdefault(stem.rsplit('-', 1)[0], []).append(results[stem])
    grouped = {k: group_stats(k.rsplit('-', 1)[1], parts) for k, parts in groups.items()}
    # Single-variant reports have no comparison. An empty caveats object is
    # the original recorder's value and is not a certification.
    return encode(dict(rig=spec['rig'], versions={variant: version}, groups=grouped,
                       medianChangePct={}, caveats={}, runs=results))


def validate(spec, samples, report):
    check(set(samples) == set(spec['samples']), 'sample-set')
    for name, data in samples.items():
        check(digest(data) == spec['samples'][name], 'sample-digest')
    check(digest(report) == spec['summarySha256'], 'summary-digest')
    check(replay(spec, samples) == report, 'summary-mismatch')
