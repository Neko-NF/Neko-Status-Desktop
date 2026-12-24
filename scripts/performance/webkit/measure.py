#!/usr/bin/env python3
"""Adapter for performance/linux/bench.py with an isolated Tauri + WebKit runtime."""
import argparse
from contextlib import ExitStack
from functools import partial
from pathlib import Path
import hashlib
import os
import re
import signal
import sys
from unittest.mock import patch

sys.dont_write_bytecode = True
from engine import DELAY, HERE, LAB, MORE_ROLES, WebKitDesktop, WebKitFamily, role
import bench
import metrics

RENDER = {'WEBKIT_DISABLE_DMABUF_RENDERER': '1', 'WEBKIT_DISABLE_COMPOSITING_MODE': '1'}


def options():
    parser = argparse.ArgumentParser(add_help=False, allow_abbrev=False)
    parser.add_argument('--runner', type=lambda p: Path(p).resolve(strict=True))
    extra, argv = parser.parse_known_args()
    with patch.object(bench, 'APP_NAMES', ['tauri']), patch.object(
        sys, 'argv', [sys.argv[0], 'tauri', *argv, '--actions', str(LAB / 'web.json')]
    ):
        args = bench.parameters()
    args.runner = extra.runner
    if args.runner and not (args.runner.is_file() and os.access(args.runner, os.X_OK)):
        parser.error('runner must be executable')
    if args.destination.is_relative_to('/tmp') or args.program.is_relative_to('/tmp'):
        parser.error('the independent /tmp mount will hide those paths')
    if args.destination.is_relative_to(args.program.parent):
        parser.error('keep result files outside the release directory')
    return args


def isolate(output):
    # The namespace creation below mirrors tauri-lab/smoke.py. bench.isolate()
    # verifies the private loopback and the dropped capability set afterwards.
    if os.getpid() != 1:
        output.mkdir(parents=True, exist_ok=True)
        env = {name: os.environ[name] for name in ('PATH', 'LD_LIBRARY_PATH') if name in os.environ}
        env.update(LANG='C.UTF-8', TZ='UTC', PYTHONDONTWRITEBYTECODE='1')
        os.execvpe('bwrap', [
            'bwrap', '--die-with-parent', '--ro-bind', '/', '/', '--proc', '/proc',
            '--dev', '/dev', '--tmpfs', '/tmp', '--bind', str(output), str(output), '--',
            'unshare', '--user', '--map-current-user', '--keep-caps', '--net', '--ipc', '--uts',
            '--pid', '--fork', '--mount-proc', '--kill-child=SIGTERM', '--', 'sh', '-ec',
            'ip link set lo up; hostname neko-bench; '
            'exec setpriv --bounding-set=-all --inh-caps=-all --ambient-caps=-all -- "$@"',
            'webkit-lab', sys.executable, '-B', str(Path(__file__).resolve()), *sys.argv[1:]
        ], env)
    bench.isolate()
    mounts = Path('/proc/self/mountinfo').read_text()
    if not re.search(r'(?m)^\S+ \S+ \S+ \S+ /tmp [^\n]* - tmpfs ', mounts):
        raise RuntimeError('private X11 socket directory required')


class WebKitRun(bench.Run):
    def __init__(self, *params):
        super().__init__(*params)
        runner = self.args.runner
        digest = hashlib.sha256()
        for source in ('engine.py', 'measure.py'):
            digest.update((HERE / source).read_bytes())
        self.detail.update(
            adapterDigest=digest.hexdigest(), engine='WebKitGTK', renderSettings=RENDER,
            runnerDigest=bench.digest(runner) if runner else None, inputTiming=DELAY,
            extraRoles=MORE_ROLES, isolatedTmp=True,
        )

    def mark(self, stage, elapsed, cycle=None):
        row = super().mark(stage, elapsed, cycle)
        if stage == 'ready':
            if row['rendererCount'] < 1 or row['networkCount'] < 1:
                raise RuntimeError('missing WebKit host processes from the initial sample')
            print('Client processes at ready:', {k: row[k+'Count'] for k in metrics.ROLES}, flush=True)
        return row


def run(args):
    launcher = bench.launch

    def start(command, **kwargs):
        if command == [args.program]:
            if args.runner:
                command = [args.runner, *command]
            kwargs['env'] = {**kwargs.get('env', os.environ), **RENDER}
        return launcher(command, **kwargs)

    # All bindings are local to this single-purpose child. Do not edit the
    # shared driver or touch concurrent experiments in other namespaces.
    with ExitStack() as stack:
        for module, key, value in (
            (bench, 'launch', start), (bench, 'Desktop', WebKitDesktop), (bench, 'Run', WebKitRun),
            (bench, 'Family', partial(WebKitFamily, program=args.program)),
            (metrics, 'role', role), (metrics, 'ROLES', metrics.ROLES + MORE_ROLES),
        ):
            stack.enter_context(patch.object(module, key, value))
        bench.bench(args)


def cancelled(*_):
    raise KeyboardInterrupt()


if __name__ == '__main__':
    args = options()
    os.umask(0o077)
    isolate(args.destination)
    signal.signal(signal.SIGTERM, cancelled)
    signal.signal(signal.SIGINT, cancelled)
    run(args)
