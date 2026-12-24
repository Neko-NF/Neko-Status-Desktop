#!/usr/bin/env python3
"""Offline Linux comparison. Everything the workers process is generated locally."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import platform
import random
import select
import subprocess as sp
import sys
import tempfile
import time

sys.dont_write_bytecode = True
from proof import expected, need, verify

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[2]
sys.path.insert(0, str(HERE.parent / 'linux'))
from metrics import group_usage, memory

COUNTS = {'off': 8192, 'empty': 256, 'preview': 256, 'rule': 256, 'blocked': 256, 'title': 256,
          'wipe': 128, 'cells': 128, 'protect': 128, 'frame': 128, 'limit': 4}
ROUNDS, WARMUP, BATCHES = 5, 16, 25
ELECTRON = ROOT / 'node_modules/electron/dist/electron'
CORE = ROOT / 'native/desktop/core'


def isolate():
    if os.getpid() != 1:
        env = {key: os.environ[key] for key in ['PATH', 'LD_LIBRARY_PATH', 'CARGO_HOME', 'RUSTUP_HOME']
               if key in os.environ}
        env.setdefault('CARGO_HOME', str(Path.home() / '.cargo'))
        env.setdefault('RUSTUP_HOME', str(Path.home() / '.rustup'))
        env.update(CARGO_NET_OFFLINE='true', LANG='C.UTF-8', TZ='UTC')
        os.execvpe('unshare', [
            'unshare', '--user', '--map-current-user', '--net', '--ipc', '--pid', '--fork', '--mount-proc',
            '--kill-child=SIGTERM', '--', sys.executable, '-B', str(HERE / 'run.py'), *sys.argv[1:]
        ], env)
    links = json.loads(sp.check_output(['ip', '-j', 'link', 'show']))
    need([r['ifname'] for r in links] == ['lo'] and 'UP' not in links[0]['flags'], 'expected no active network')
    need('DISPLAY' not in os.environ and 'WAYLAND_DISPLAY' not in os.environ, 'desktop must be disconnected')


def digest(paths):
    sha = hashlib.sha256()
    for p in paths:
        sha.update(hashlib.sha256(p.read_bytes()).digest())
    return sha.hexdigest()


def metadata():
    rust = [CORE / 'src' / p for p in ['privacy.rs', 'validate.rs', 'model.rs']]
    ts = [ROOT / 'client' / p for p in ['host/privacy.ts', 'shared/validate.ts', 'shared/model.ts',
                                       'shared/trial.ts', 'shared/mosaic.ts']]
    tools = [HERE / p for p in ['run.py', 'proof.py', 'worker.ts', '../linux/metrics.py']]
    cargo = [CORE / 'Cargo.toml', CORE.parent / 'Cargo.toml', CORE.parent / 'Cargo.lock']
    def clean(paths):
        return sp.run(['git', 'diff', '--quiet', 'HEAD', '--', *paths], cwd=ROOT).returncode == 0

    versions = json.loads(sp.check_output([ELECTRON, '-p',
        'JSON.stringify([process.versions.electron,process.versions.node,process.versions.v8,process.versions.zlib])']))
    return {
        'revision': sp.check_output(['git', 'rev-parse', 'HEAD'], cwd=ROOT, text=True).strip(),
        'sourceClean': clean([*rust, *ts]), 'cargoClean': clean(cargo),
        'digest': {'rust': digest(rust), 'typescript': digest(ts), 'cargo': digest(cargo),
                   'workers': digest([*tools, CORE / 'examples/privacy_cost.rs'])},
        'runtime': dict(zip(['electron', 'node', 'v8', 'zlib'], versions)),
        'esbuild': json.loads((ROOT / 'node_modules/esbuild/package.json').read_bytes())['version'],
        'rustc': sp.check_output(['rustc', '--version'], text=True).strip(),
        'os': platform.freedesktop_os_release()['PRETTY_NAME'], 'kernel': os.uname().release,
        'arch': os.uname().machine, 'cpus': len(os.sched_getaffinity(0)),
    }


def build(target, folder):
    sp.run(['cargo', 'build', '--locked', '--offline', '--release', '--jobs', '2', '-p', 'neko-core',
            '--manifest-path', CORE.parent / 'Cargo.toml', '--example', 'privacy_cost',
            '--target-dir', target], cwd=ROOT, check=True)
    js = folder / 'worker.cjs'
    sp.run([ROOT / 'node_modules/.bin/esbuild', HERE / 'worker.ts', '--bundle', '--legal-comments=none',
            '--minify-syntax', '--platform=node', '--format=cjs', '--target=node22', '--outfile=' + str(js)],
           cwd=ROOT, check=True)
    return {'rust': [target / 'release/examples/privacy_cost'], 'electron': [ELECTRON, js]}


def private(proc):
    # Worker is idle between commands. Keep smaps scans outside its timed loop.
    return memory(Path(f'/proc/{proc.pid}/smaps_rollup').read_text())[0]


def receive(proc):
    need(select.select([proc.stdout], [], [], 15)[0], 'worker timeout')
    value = proc.stdout.readline(1024)
    need(value.endswith('\n'), 'worker unavailable')
    return value.strip()


def run_case(cmd, job, sizes, warmup, batches):
    count = COUNTS[job]
    calls = {'blocked': [1, 1, 0], 'title': [2, 1, 0], 'wipe': [0, 0, 1], 'frame': [3, 2, 1]}.get(job, [0, 0, 0])
    expected_calls = [count * n for n in calls]
    pair = sum(sizes[2:]) if job == 'limit' else sum(sizes[:2]) if job in ['cells', 'protect', 'frame'] else 0
    ns, kib = [], []
    with sp.Popen([*cmd, job], stdout=sp.PIPE, stdin=sp.PIPE, text=True) as proc:
        try:
            need(receive(proc) == 'ready', 'worker startup')
            before = private(proc)
            for i in range(warmup + batches):
                if i == warmup:
                    warm = private(proc)
                    cpu0, t0 = group_usage(), time.monotonic()
                print(count, file=proc.stdin, flush=True)
                elapsed, valid, amount, reads = json.loads(receive(proc))
                need(type(elapsed) is int and elapsed > 0 and valid == count, 'invalid operation')
                need(amount == count // 2 * pair and reads == expected_calls, 'wrong output or source calls')
                if i >= warmup:
                    ns.append(elapsed)
                    kib.append(private(proc))
            cpu1, wall = group_usage(), time.monotonic() - t0
            proc.stdin.close()
            need(proc.wait(timeout=10) == 0, 'worker failed')
        finally:
            if proc.poll() is None:
                proc.kill()
    result = dict(beforeKiB=before, warmKiB=warm, ns=ns, privateKiB=kib, activeMs=round(wall * 1000, 2))
    if cpu0 and cpu1:
        result.update(groupCpuPct=round((cpu1[0] - cpu0[0]) / (10000 * wall), 2),
                      groupThrottledMs=round((cpu1[1] - cpu0[1]) / 1000, 3))
    return result


def measure(args, folder):
    os.environ.update(HOME=str(folder), TMPDIR=str(folder), XDG_CONFIG_HOME=str(folder / 'config'),
                      XDG_CACHE_HOME=str(folder / 'cache'), ELECTRON_RUN_AS_NODE='1')
    info = metadata()
    commands = build(args.target, folder)
    refs = [expected(width, seed) for width in (96, 512) for seed in (0, 1)]
    proofs = {runtime: verify(sp.check_output([*cmd, 'proof'], timeout=15), refs)
              for runtime, cmd in commands.items()}
    rounds, warmup, batches = (1, 1, 1) if args.check else (ROUNDS, WARMUP, BATCHES)
    data = dict(schema=1, info=info, rounds=rounds, warmup=warmup, batches=batches,
                count=COUNTS, proof=proofs, runs=[], startedUtc=time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()))
    order = random.Random(20261224)
    started = time.monotonic()
    for r in range(rounds):
        jobs = list(COUNTS)
        order.shuffle(jobs)
        for job in jobs:
            runtimes = list(commands)
            if (r + list(COUNTS).index(job)) % 2:
                runtimes.reverse()
            for name in runtimes:
                row = run_case(commands[name], job, proofs[name]['pngBytes'], warmup, batches)
                data['runs'].append(dict(round=r + 1, runtime=name, job=job, **row))
        print(f'round {r + 1}/{rounds} complete', flush=True)
    data['totalSeconds'] = round(time.monotonic() - started, 3)
    need(metadata()['digest'] == info['digest'], 'benchmarked code changed during the run')
    if not args.check:
        with args.output.open('x') as out:
            # One small line per process keeps raw batches reviewable in Git.
            rows = data.pop('runs')
            out.write(json.dumps(data, indent=2)[:-2] + ',\n  "runs": [\n    ')
            out.write(',\n    '.join(json.dumps(row, separators=(',', ':')) for row in rows))
            out.write('\n  ]\n}\n')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--target', required=True, type=lambda p: Path(p).resolve())
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument('--output', type=lambda p: Path(p).resolve())
    mode.add_argument('--check', action='store_true', help='one throwaway batch per case, no publication')
    options = parser.parse_args()
    if options.output and (options.output.exists() or not options.output.parent.is_dir()):
        parser.error('choose a new filename inside an existing directory')
    os.umask(0o077)
    isolate()
    with tempfile.TemporaryDirectory(prefix='neko-privacy-') as tmp:
        measure(options, Path(tmp))
