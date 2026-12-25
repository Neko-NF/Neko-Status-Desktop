#!/usr/bin/env python3
"""Apply the Linux lab's checks and statistics to the WebKit extension only."""
import argparse
import json
from pathlib import Path
import re
import sys
from unittest.mock import patch

sys.dont_write_bytecode = True
from engine import DELAY, MORE_ROLES, SIDE, SUPPORT
from measure import RENDER
import summary

LABEL = re.compile(r'(tauri)-(default|common)-(short|idle|active|tray|cycles|reconnect|resident)-([1-9]\d?|100)')
ROLES = summary.ROLES + MORE_ROLES
FIELDS = summary.FIELDS | set(SIDE) | {
    role + unit for role in MORE_ROLES for unit in ('KiB', 'Count')
}
RIG = summary.RIG + ('adapterDigest', 'engine', 'renderSettings', 'runnerDigest',
                     'inputTiming', 'extraRoles', 'isolatedTmp')


def check_adapter(meta, rows):
    check = summary.require
    check(meta['engine'] == 'WebKitGTK' and meta['renderSettings'] == RENDER, 'unexpected engine settings')
    check(meta['isolatedTmp'] is True and meta['inputTiming'] == DELAY, 'unexpected isolation or timing')
    check(meta['extraRoles'] == list(MORE_ROLES), 'incomplete WebKit roles')
    for key in ('driverDigest', 'serverDigest', 'adapterDigest', 'executableDigest'):
        check(re.fullmatch('[a-f0-9]{64}', meta[key]), 'invalid digest')
    if meta['reporting']:
        check(re.fullmatch('[a-f0-9]{64}', meta['actionsDigest']), 'missing real UI steps')
    if meta['runnerDigest'] is not None:
        check(re.fullmatch('[a-f0-9]{64}', meta['runnerDigest']), 'invalid runner digest')
    check(rows[0]['rendererCount'] >= 1 and rows[0]['networkCount'] >= 1, 'missing initial WebKit worker')
    if rows[-1]['visible']:
        check(meta.get('quitObserved') is True, 'missing clean quit event')
    for row in rows:
        check(all(row[k] > 0 for k in SIDE), 'missing support metrics')
        if row['visible']:
            check(row['rendererCount'] >= 1, 'visible window without a renderer')

    if meta['scenario'] == 'reconnect':
        phases = [[r for r in rows if r['stage'] == k] for k in ('offline', 'recovery', 'after')]
        check(all(phases), 'missing outage or recovery observations')
        offline, recovery, after = phases
        confirmed = offline[0]['confirmed']
        check(offline[-1]['confirmed'] == confirmed, 'confirmation during outage')
        check(recovery[-1]['confirmed'] == confirmed + 1, 'expected exactly one initial recovery')
        check(after[-1]['intervalMs'] >= 11999 and after[-1]['confirmed'] > after[0]['confirmed'],
              'missing follow-up reporting')


def audit(rows):
    # These are distributions of simultaneous snapshots, never sums of P95s.
    def stats(key):
        return summary.stats(r[key] / 1024 for r in rows)

    return {
        'points': len(rows),
        'workers': {
            k: {'processes': summary.stats(r[k+'Count'] for r in rows),
                'privateMiB': stats(k+'KiB')}
            for k in ROLES
        },
        'nonHostPrivateMiB': summary.stats((r['privateKiB'] - r['mainKiB']) / 1024 for r in rows),
        'excludedLabSupport': {
            k: {'privateMiB': stats(k+'PrivateKiB'), 'pssMiB': stats(k+'PssKiB')}
            for k in SUPPORT
        },
        'samplesIncludingWarmup': {
            k: rows[-1][k] for k in ('samplesValid', 'samplesIncomplete', 'interactive', 'hidden')
        },
    }


def preflight(paths, result):
    """Verify the three short fixtures together, with probe outside ordinary statistics."""
    check = summary.require
    check(set(result['runs']) == {'tauri-common-short-1', 'tauri-common-reconnect-1'},
          'preflight expects one short and one reconnect')
    files = [p for folder in paths for p in folder.glob('tauri-common-probe-1.json')]
    check(len(files) == 1, 'preflight requires one probe')
    path, = files
    meta = json.loads(path.read_bytes())
    check(meta['status'] == 'complete' and meta['scenario'] == 'probe' and meta['group'] == 'common'
          and meta['variant'] == 'tauri' and meta['reporting'] and meta['schema'] == 1 and meta['round'] == 1,
          'invalid probe')
    check((meta['width'], meta['height']) == (1280, 840), 'wrong probe geometry')
    check(all(meta[k] == v for k, v in result['rig'].items()), 'probe uses a different rig')
    check(all(meta[k] == v for k, v in result['versions']['tauri'].items()), 'probe binary mismatch')
    check(meta['actionsDigest'] == result['actionsDigest'], 'probe action mismatch')
    with patch.multiple(summary, ROLES=ROLES, FIELDS=FIELDS):
        rows = summary.parse_rows(path.with_suffix('.csv'))
    check_adapter(meta, rows)
    check(len(meta['restores']) == 1 and rows[-1]['interactive'] == 2 and rows[-1]['hidden'] == 1,
          'missing probe restoration')
    for stage, visible, duration in (('active', 1, 12000), ('tray', 0, 12000), ('reopened', 1, 3000)):
        phase = [r for r in rows if r['stage'] == stage]
        check(phase and all(r['visible'] == visible for r in phase), 'invalid probe visibility')
        check(phase[-1]['intervalMs'] >= duration - 1, 'short probe phase')
        if stage != 'reopened':
            check(all(phase[-1][k] > phase[0][k] for k in ('samplesValid', 'confirmed')),
                  'missing probe reports or samples')
    check(meta['endCounts']['images'] == 0, 'probe submitted an image')
    return dict(gauges=summary.gauges(rows), accounting=audit(rows), counts=meta['endCounts'])


def report(paths, require_series, include_preflight=False):
    base_read = summary.read
    steps = set()

    def read(path):
        meta, out = base_read(path)
        rows = summary.parse_rows(path.with_suffix('.csv'))
        check_adapter(meta, rows)
        if meta['reporting']:
            steps.add(meta['actionsDigest'])
        # Fixed-duration jobs exclude the same warmup rows as the Linux report.
        job = meta['scenario']
        selected = [r for r in rows if r['stage'] == job] if job in summary.DURATION else rows
        out['accounting'] = audit(selected)
        return meta, out

    with patch.multiple(summary, RUN=LABEL, ROLES=ROLES, FIELDS=FIELDS, RIG=RIG, read=read):
        result = summary.report(paths, require_series)
    summary.require(len(steps) <= 1, 'UI sequence changed')
    result['actionsDigest'] = next(iter(steps), None)
    if include_preflight:
        result['probe'] = preflight(paths, result)
    return result


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('directory', type=Path, nargs='+')
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument('--require-series', action='store_true')
    modes.add_argument('--preflight', action='store_true')
    args = parser.parse_args()
    print(json.dumps(report(args.directory, args.require_series, args.preflight), ensure_ascii=False, indent=2, allow_nan=False))
