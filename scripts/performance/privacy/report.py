#!/usr/bin/env python3
"""Summarize verified batches. Batch means are not single-call tail latency."""
import argparse
from collections import defaultdict
from functools import cache
import hashlib
import json
import math
from pathlib import Path
from statistics import median

from proof import expected, need
from run import BATCHES, COUNTS, ROUNDS, WARMUP


def stats(values):
    items = sorted(values)
    return dict(n=len(items), minimum=round(items[0], 4), median=round(median(items), 4),
                p95=round(items[math.ceil(.95 * len(items)) - 1], 4), maximum=round(items[-1], 4))


@cache
def reference_hashes():
    return [hashlib.sha256(expected(width, seed)).hexdigest() for width in (96, 512) for seed in (0, 1)]


def summarize(data):
    need(data['schema'] == 1 and data['rounds'] == ROUNDS and data['batches'] == BATCHES and
         data['warmup'] == WARMUP and data['count'] == COUNTS, 'unexpected measurement settings')
    proofs = data['proof']
    need(reference_hashes() == proofs['rust']['rgbSha256'] == proofs['electron']['rgbSha256'],
         'decoded cells differ')
    groups = defaultdict(dict)
    for row in data['runs']:
        job, runtime, r = row['job'], row['runtime'], row['round']
        need(job in COUNTS and runtime in ['rust', 'electron'], 'unknown job')
        need(type(r) is int, 'invalid round')
        series = groups[runtime, job]
        need(1 <= r <= ROUNDS and r not in series, 'invalid or duplicate round')
        for key in ('ns', 'privateKiB'):
            need(len(row[key]) == BATCHES and all(type(v) is int and v > 0 for v in row[key]), 'invalid samples')
        need(type(row['beforeKiB']) is int and row['beforeKiB'] > 0, 'missing initial measurement')
        series[r] = row
    result = {}
    for runtime in ['rust', 'electron']:
        result[runtime] = dict(jobs={}, paired={})
        for job, count in COUNTS.items():
            series = list(groups[runtime, job].values())
            need(len(series) == ROUNDS, 'incomplete rounds')
            result[runtime]['jobs'][job] = dict(
                operations=count * ROUNDS * BATCHES,
                nsPerOperation=stats(x / count for row in series for x in row['ns']),
                roundMediansNs=stats(median(row['ns']) / count for row in series),
                privateMiB=stats(x / 1024 for row in series for x in row['privateKiB']),
                growthKiB=stats(median(row['privateKiB']) - row['beforeKiB'] for row in series),
            )
        for high, low in [('preview', 'empty'), ('blocked', 'off'), ('title', 'off'), ('protect', 'cells'), ('frame', 'title')]:
            a, b = groups[runtime, high], groups[runtime, low]
            result[runtime]['paired'][high + '-' + low] = dict(
                deltaNs=stats(median(a[r]['ns']) / COUNTS[high] - median(b[r]['ns']) / COUNTS[low] for r in a),
                deltaPrivateKiB=stats(median(a[r]['privateKiB']) - median(b[r]['privateKiB']) for r in a),
            )
    cpu = [r['groupCpuPct'] for r in data['runs'] if 'groupCpuPct' in r]
    result['allProcessesGroupCpuPct'] = stats(cpu) if cpu else None
    return result


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('raw', type=Path)
    args = parser.parse_args()
    print(json.dumps(summarize(json.loads(args.raw.read_bytes())), indent=2, allow_nan=False))
