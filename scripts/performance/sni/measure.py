#!/usr/bin/python3
"""Run one Linux lab bench scenario with a real SNI registration on a private bus."""
from contextlib import contextmanager, redirect_stdout
from pathlib import Path
from unittest.mock import patch
import hashlib
import json
import os
import subprocess as sp
import sys
import tempfile
import time

HERE = Path(__file__).resolve().parent
LAB = HERE.parent


def options(parser):
    parser.add_argument('destination', type=Path, help='dedicated output directory for the SNI series')
    parser.add_argument('--revision', required=True)
    parser.add_argument('--runtime', required=True)
    parser.add_argument('--scenario', choices=('probe', 'short', 'cycles', 'reconnect', 'idle',
                                              'active', 'tray', 'resident'), default='probe')
    parser.add_argument('--group', choices=('default', 'common'), default='common')
    parser.add_argument('--round', type=int, choices=range(1, 101), default=1, metavar='1..100')
    parser.add_argument('--period', type=int, choices=range(1, 6), default=5)


@contextmanager
def output(args, argv):
    # Only a new empty staging directory is writable. No existing files,
    # including results from a run without a panel, are mounted in the lab.
    dest = args.destination.resolve()
    dest.mkdir(mode=0o700, exist_ok=True, parents=True)
    label = f'{args.variant}-{args.group}-{args.scenario}-{args.round}'
    names = [label + ext for ext in ('.csv', '.json')]
    if any((dest / name).exists() for name in names):
        raise FileExistsError('choose another output directory or round')
    with tempfile.TemporaryDirectory(prefix='.sni-', dir=dest) as stage:
        argv += ['--bind', stage, '/results']
        extra = ['--revision', args.revision, '--runtime', args.runtime, '--scenario', args.scenario,
                 '--group', args.group, '--period', str(args.period), '--round', str(args.round)]
        timeout = {'cycles': 1200, 'idle': 540, 'active': 840, 'tray': 1140, 'resident': 3840}
        yield extra, timeout.get(args.scenario, 300)
        paths = [Path(stage) / name for name in names]
        if any(p.is_symlink() or not p.is_file() for p in paths):
            raise RuntimeError('missing result files')
        meta = json.loads(paths[1].read_bytes())
        if meta['status'] != 'complete' or not meta['sni']['registrationChecked']:
            raise RuntimeError('incomplete SNI run')
        for path in paths:
            # An exclusive hard link also prevents replacement by parallel jobs.
            os.link(path, dest / path.name, follow_symlinks=False)


def support(daemon_pid):
    from metrics import memory
    data = {}
    for role, pid in (('panelDriver', os.getpid()), ('busDaemon', daemon_pid)):
        proc = Path('/proc') / str(pid)
        private, pss = memory((proc / 'smaps_rollup').read_text())
        stat = (proc / 'stat').read_text()
        fields = stat[stat.rindex(')') + 2:].split()
        # Own user + system time only. In particular, don't charge the measured
        # descendants of the outer supervisor to the panel again.
        data[role] = dict(privateKiB=private, pssKiB=pss, ticks=int(fields[11]) + int(fields[12]))
    return time.monotonic(), data


def finalize(report, before, after):
    from watcher import require
    path, = Path('/results').glob('*.json')
    require(path.is_file() and not path.is_symlink(), 'invalid run summary')
    meta = json.loads(path.read_bytes())
    require(report['ok'] and meta['status'] == 'complete' and meta['sni']['registrationChecked'],
            'incomplete SNI run')
    elapsed = after[0] - before[0]
    overhead = dict(elapsedMs=round(1000 * elapsed, 2))
    for role in before[1]:
        first, last = before[1][role], after[1][role]
        cpu = (last.pop('ticks') - first.pop('ticks')) / os.sysconf('SC_CLK_TCK')
        overhead[role] = dict(first=first, last=last, cpuMs=round(1000 * cpu, 2),
                              cpuPctOneCore=round(100 * cpu / elapsed, 4))
    meta['sni']['excludedSupport'] = overhead
    path.write_text(json.dumps(meta, ensure_ascii=False, indent=2) + '\n')


def electron_roles(classify, probe):
    # zygote forks may retain the parent's command line. Only assign a
    # renderer role with two matching Chromium thread markers. Never emit
    # arbitrary command strings, file paths, process IDs or thread names.
    allowed = (b'CrRendererMain', b'Chrome_ChildIOT', b'Compositor', b'CompositorTileW',
               b'GpuWatchdog', b'VizCompositorTh', b'CrGpuMain', b'CrUtilityMain',
               b'Chrome_InProcRe', b'CrBrowserMain', b'Chrome_IOThread', b'Chrome_ChildIO')
    seen = set()

    def identify(command, tasks=None):
        members = tuple(tasks) if tasks is not None else ()
        kind = classify(command, members)
        if kind not in ('zygote', 'other') and not probe:
            return kind
        names = set()
        for path in members:
            try:
                names.add((path / 'comm').read_bytes().strip())
            except (FileNotFoundError, ProcessLookupError):
                pass
        flags = tuple(name.decode('ascii') for name in allowed if name in names)
        result = kind
        if (kind in ('zygote', 'other') and b'CrRendererMain' in names
                and names.intersection((b'Compositor', b'Chrome_ChildIOT'))
                and not names.intersection((b'CrGpuMain', b'CrUtilityMain', b'GpuWatchdog'))):
            result = 'renderer'
        if probe and (kind, result, flags) not in seen:
            seen.add((kind, result, flags))
            print('Electron role:', kind, result, flags, file=sys.stderr, flush=True)
        return result

    return identify


def benchmark(variant, program, extra):
    import bench
    import metrics
    from run import file_sha256
    from scenario import clean_desktop, panel, private_address, wait
    address = private_address()
    actions = LAB / 'linux' / ('native.json' if variant == 'native' else 'web.json')
    cli = [sys.argv[0], variant, str(program), '/results', '--actions', str(actions), *extra]
    with patch.object(bench, 'APP_NAMES', ['native', 'tauri', 'electron']), patch.object(sys, 'argv', cli):
        args = bench.parameters()

    if variant == 'tauri':
        # Retain exactly the original WebKit measurement settings, typed input
        # pacing and process roles. The separate controls probe sets no flags.
        sys.path.insert(0, str(LAB / 'webkit'))
        from webkit import measure as adapter
        args.runner = None
        base, runner, target, name = adapter.WebKitRun, adapter.run, adapter, 'WebKitRun'
    else:
        base, runner, target, name = bench.Run, bench.bench, bench, 'Run'
    original = bench.launch

    def start(command, **kwargs):
        if command == [program]:
            kwargs['env'] = {**kwargs.get('env', os.environ), 'DBUS_SESSION_BUS_ADDRESS': address}
        if sys.version_info < (3, 11):
            # The single-threaded inner driver needs the same setpgid(0, 0)
            # transition as subprocess.Popen(process_group=0) on newer Python.
            defaults = dict(stdin=sp.DEVNULL, stdout=sp.DEVNULL, stderr=sp.DEVNULL, preexec_fn=os.setpgrp)
            return sp.Popen(command, **{**defaults, **kwargs})
        return original(command, **kwargs)

    class ObservedRun(base):
        def duration(self, stage, seconds, visible, period=None):
            # Only the non-scored preflight needs to cross Electron's 20 s
            # release grace period and then reopen the actual window.
            if variant in ('native', 'electron') and args.scenario == 'probe' and stage == 'tray':
                seconds = 32
            return super().duration(stage, seconds, visible, period)

        def check_menu(self):
            desired = ('sharing', 'sharing-legacy') if self.args.reporting else ('local',)
            wait(self.client, lambda: panel('registered'), 'SNI registration')
            def confirmed():
                state = panel('state')
                return state if state in desired else None

            return wait(self.client, confirmed, 'SNI menu confirmation')

        def launch(self):
            super().launch()
            start = time.monotonic()
            state = self.check_menu()
            self.detail['sni'].update(postReadyCheckMs=bench.ms(start), initialMenu=state)

        def run(self):
            files = ('measure.py', 'run.py', 'scenario.py', 'watcher.py')
            adapter = hashlib.sha256(b''.join((HERE / file).read_bytes() for file in files)).hexdigest()
            base_hash = self.detail['driverDigest']
            # Prevent silently pooling the new measurements with no-panel data.
            self.detail['driverDigest'] = hashlib.sha256((base_hash + adapter).encode('ascii')).hexdigest()
            self.detail['sni'] = dict(baseDriverDigest=base_hash, adapterDigest=adapter,
                                      registrationChecked=False, privateSession=True,
                                      serviceActivation=False, panelOutsideTestPidNamespace=True,
                                      temporaryMount=True, glesDigest=bench.digest(Path('/tools/libGLESv2.so.2'))
                                      if Path('/tools/libGLESv2.so.2').is_file() else None)
            super().run()
            end = time.monotonic()
            state = self.check_menu()
            self.detail['sni'].update(postRunCheckMs=bench.ms(end), finalMenu=state, registrationChecked=True)

    # Stdout is reserved for the narrow panel protocol. Bench progress remains
    # visible on stderr, and the user-facing CSV and JSON keep the normal schema.
    classify = metrics.role
    if variant == 'electron':
        classify = electron_roles(classify, args.scenario == 'probe')
    with (patch.object(metrics, 'role', classify),
          patch.object(bench, 'digest', file_sha256), patch.object(bench, 'launch', start),
          patch.object(bench, 'isolated_desktop', clean_desktop),
          patch.object(target, name, ObservedRun), redirect_stdout(sys.stderr)):
        runner(args)
    return dict(ok=True, scenario=args.scenario, group=args.group, round=args.round)


if __name__ == '__main__':
    os.umask(0o077)
    sys.path.insert(0, str(HERE))
    import run
    sys.exit(run.sandbox(measure=sys.modules[__name__]))
