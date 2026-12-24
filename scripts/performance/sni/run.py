#!/usr/bin/python3
"""Run one tray behavior probe with a private panel outside the measured PID namespace."""
from contextlib import ExitStack
from pathlib import Path
import argparse
import hashlib
import json
import os
import re
import select
import shutil
import subprocess as sp
import sys
import tempfile
import time

HERE = Path(__file__).resolve().parent
LAB = Path('/lab/scripts/performance')
PROGRAMS = {'native': 'NekoNextNative', 'tauri': 'NekoNextTauri', 'electron': 'neko-next'}
OPS = ('registered', 'state', 'activate', 'open', 'pause', 'quit', 'loss')


def file_sha256(path):
    # The Jammy runner's system Python 3.10 has PyGObject but no hashlib.file_digest.
    digest = hashlib.sha256()
    with path.open('rb') as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b''):
            digest.update(block)
    return digest.hexdigest()


def sandbox(measure=None):
    parser = argparse.ArgumentParser(description=measure.__doc__ if measure else __doc__, allow_abbrev=False)
    parser.add_argument('variant', choices=PROGRAMS if measure else ('native', 'tauri'))
    parser.add_argument('program', type=lambda v: Path(v).resolve(strict=True))
    if measure:
        measure.options(parser)
        parser.add_argument('--ubuntu-kit', type=Path, help='isolated lab dependencies from the signed Jammy archive')
    else:
        parser.add_argument('--case', choices=('controls', 'loss', 'exit', 'absent', 'no-bus'), default='controls')
    parser.add_argument('--gtk-runtime', type=lambda v: Path(v).resolve(strict=True),
                        help='optional read-only WebKitGTK /usr overlay or extracted GTK kit for Tauri')
    parser.add_argument('--gles', type=lambda v: Path(v).resolve(strict=True),
                        help='optional Tauri libGLESv2.so.2 when absent from the host')
    args = parser.parse_args()
    exe = args.program
    if exe.name != PROGRAMS[args.variant] or not exe.is_file() or not os.access(exe, os.X_OK):
        parser.error('expected the executable for this variant')
    if args.gtk_runtime and (args.variant != 'tauri' or not args.gtk_runtime.is_dir()):
        parser.error('a WebKitGTK runtime is only supported for Tauri')

    env = {'PATH': '/tools:/usr/bin:/usr/sbin', 'LANG': 'C.UTF-8', 'TZ': 'UTC',
           'DBUS_SYSTEM_BUS_ADDRESS': 'unix:path=/run/no-system-bus',
           'HOME': '/tmp', 'PYTHONDONTWRITEBYTECODE': '1'}
    argv = ['bwrap', '--die-with-parent', '--unshare-all', '--hostname', 'neko-panel',
            '--new-session', '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp',
            '--tmpfs', '/run', '--ro-bind', '/etc/fonts', '/etc/fonts',
            '--ro-bind', '/etc/ld.so.cache', '/etc/ld.so.cache']
    if args.gtk_runtime:
        # A prebuilt symlink overlay can refer to an extracted /usr tree.
        # Expose just those two read-only runtime directories, never /.
        layer = args.gtk_runtime
        if (layer / 'runtime').is_dir():
            source = layer / 'local/usr'
            if not (source / 'lib/x86_64-linux-gnu/libwebkit2gtk-4.1.so.0').is_file():
                parser.error('an extracted WebKitGTK runtime is required')
            argv += ['--ro-bind', source, source]
            layer = layer / 'runtime'
        if not (layer / 'lib/x86_64-linux-gnu/libwebkit2gtk-4.1.so.0').is_file():
            parser.error('missing WebKitGTK entry in overlay')
        argv += ['--overlay-src', '/usr', '--overlay-src', layer, '--ro-overlay', '/usr']
    else:
        argv += ['--ro-bind', '/usr', '/usr']
    if args.gles:
        if args.variant != 'tauri' or not args.gles.is_file() or not args.gles.name.startswith('libGLESv2.so.2'):
            parser.error('expected a Tauri libGLESv2.so.2 library')
        argv += ['--ro-bind', args.gles, '/tools/libGLESv2.so.2']
        env['LD_LIBRARY_PATH'] = '/tools'
    for name in ['bin', 'sbin', 'lib', 'lib64']:
        if Path('/usr', name).exists():
            argv += ['--symlink', 'usr/' + name, '/' + name]
    for name in ['node', 'Xvfb']:
        source = shutil.which(name)
        if not source:
            parser.error('missing ' + name)
        argv += ['--ro-bind', Path(source).resolve(), '/tools/' + name]
    if measure and args.ubuntu_kit:
        kit = args.ubuntu_kit.resolve(strict=True)
        if (args.variant == 'tauri' or kit != Path(os.environ['RUNNER_TEMP']).resolve() / 'neko-lab/kit'):
            parser.error('expected the temporary Ubuntu lab kit')
        # Expose individual tools and packaged libraries only. Keep the host's
        # account, checkout, credentials, package cache and session outside.
        for name in ('xdpyinfo', 'xauth'):
            argv += ['--ro-bind', kit / 'usr/bin' / name, '/tools/' + name]
        argv += ['--ro-bind', kit / 'usr/share/fonts/opentype/noto', '/tools/fonts',
                 '--ro-bind', kit / 'fonts.conf', '/tools/fonts.conf',
                 '--ro-bind', kit / 'usr/lib/x86_64-linux-gnu', '/tools/lib',
                 '--ro-bind', kit / 'usr/lib/python3/dist-packages/gi', '/tools/python/gi']
        env.update(LD_LIBRARY_PATH='/tools/lib', GI_TYPELIB_PATH='/tools/lib/girepository-1.0',
                   FONTCONFIG_FILE='/tools/fonts.conf')
    scripts = {'linux': ('bench.py', 'fixture.mjs', 'metrics.py', 'x11.py', 'native.json', 'web.json'),
               'sni': ('run.py', 'measure.py', 'watcher.py', 'scenario.py'),
               'webkit': ('measure.py', 'engine.py')}
    for directory, names in scripts.items():
        for name in names:
            argv += ['--ro-bind', HERE.parent / directory / name, LAB / directory / name]
    root = HERE.parents[2]
    argv += ['--ro-bind', root / 'tests/next/server.mjs', '/lab/tests/next/server.mjs', '--chdir', '/tmp']
    if args.variant == 'electron':
        # Electron needs its complete clean release directory, including ASAR.
        if (exe.parent != root / 'dist/bench-release/linux-unpacked'
                or not (exe.parent / 'resources/app.asar').is_file()
                or any(p.is_symlink() for p in exe.parent.rglob('*'))):
            parser.error('expected the unpacked window-release benchmark')
        argv += ['--ro-bind', exe.parent, '/app']
    else:
        argv += ['--ro-bind', exe, '/app/' + exe.name]

    # Synthetic local identity only. No /home, /run services, system account or real machine id.
    with ExitStack() as stack:
        return start(stack, args, measure, argv, env)


def start(stack, args, measure, argv, env):
    handles = []
    for dest, data in [('/etc/passwd', f'fixture:x:{os.getuid()}:{os.getgid()}::/tmp:/bin/false'),
                       ('/etc/group', f'fixture:x:{os.getgid()}:'),
                       ('/etc/machine-id', os.urandom(16).hex()),
                       ('/etc/hosts', '127.0.0.1 localhost')]:
        fd = os.memfd_create('lab')
        stack.callback(os.close, fd)
        os.write(fd, (data + '\n').encode('ascii'))
        os.lseek(fd, 0, 0)
        handles.append(fd)
        argv += ['--ro-bind-data', str(fd), dest]
    case, extra, timeout = 'measure', [], 135
    if measure:
        extra, timeout = stack.enter_context(measure.output(args, argv))
    else:
        case = args.case
    argv += ['--', '/usr/bin/python3', '-IB', LAB / 'sni/run.py', 'panel', args.variant, case,
             str(timeout), *extra]
    result = sp.run(argv, env=env, executable=shutil.which('bwrap'), pass_fds=handles,
                    timeout=timeout, stdin=sp.DEVNULL)
    if measure and result.returncode:
        raise SystemExit(result.returncode)
    return result.returncode


def service(variant, case, program, timeout, extra):
    from watcher import Watcher, require, session

    require(os.uname().nodename == 'neko-panel' and os.environ.get('HOME') == '/tmp'
            and not {'DISPLAY', 'DBUS_SESSION_BUS_ADDRESS'}.intersection(os.environ), 'missing outer isolation')
    mounts = Path('/proc/self/mountinfo').read_text()
    for folder in ('/tmp', '/run'):
        require(re.search(rf'(?m)^\S+ \S+ \S+ \S+ {folder} [^\n]* - tmpfs ', mounts),
                'private temporary mounts required')
    require([v['ifname'] for v in json.loads(sp.check_output(['ip', '-j', 'link', 'show']))] == ['lo'],
            'outer network not isolated')
    enabled = case not in ('absent', 'no-bus')
    with (tempfile.TemporaryDirectory(dir='/tmp', prefix='neko-sni-') as folder,
          session(Path(folder)) as (address, connection, daemon),
          Watcher(connection, program).serve(enabled) as watcher):
        env = {**os.environ, 'NEKO_LAB_SESSION': address}
        if case == 'measure':
            from sni.measure import support, finalize
            before = support(daemon.pid)
        # Only this inner namespace gets loopback. Its sole IPC with the panel
        # is an isolated Unix socket and this driver's two inherited pipes.
        argv = ['unshare', '--user', '--map-current-user', '--keep-caps', '--net', '--ipc', '--uts',
                '--pid', '--fork', '--mount-proc', '--kill-child=SIGTERM', '--', 'sh', '-ec',
                'ip link set lo up; hostname neko-bench; '
                'exec setpriv --bounding-set=-all --inh-caps=-all --ambient-caps=-all -- "$@"',
                'sni', sys.executable, '-IB', __file__, 'client', variant, case, timeout, *extra]
        with sp.Popen(argv, stdin=sp.PIPE, stdout=sp.PIPE, env=env, bufsize=0) as child:
            try:
                report = exchange(child, watcher, int(timeout) - 20)
                require(child.wait(timeout=8) == 0, 'driver failed')
                require(not watcher.error and bool(watcher.item) == enabled, 'unexpected SNI registration')
            finally:
                if child.poll() is None:
                    child.kill()
            if case == 'measure':
                finalize(report, before, support(daemon.pid))
            report.update(variant=variant, case=case, sha256=file_sha256(program))
            print(json.dumps(report, sort_keys=True))
            return 0 if report['ok'] else 1


def exchange(child, watcher, duration):
    deadline = time.monotonic() + duration
    while True:
        remaining = deadline - time.monotonic()
        if remaining <= 0 or not select.select([child.stdout], [], [], remaining)[0]:
            raise TimeoutError('driver timeout')
        request = child.stdout.readline(1024).decode('ascii').strip()
        if request.startswith('{'):
            return json.loads(request)
        if request not in OPS:
            raise RuntimeError('driver ended without a result')
        result = watcher.command(request)
        child.stdin.write((json.dumps(result) + '\n').encode('ascii'))


if __name__ == '__main__':
    os.umask(0o077)
    if HERE != LAB / 'sni':
        sys.exit(sandbox())
    sys.path[:0] = [str(HERE), str(LAB / 'linux'), str(LAB)]
    if Path('/tools/python/gi').is_dir():
        sys.path.insert(0, '/tools/python')
    role, variant, case, timeout, *extra = sys.argv[1:]
    program = Path('/app') / PROGRAMS[variant]
    if role == 'panel':
        sys.exit(service(variant, case, program, timeout, extra))
    if role != 'client' or os.getpid() != 1:
        raise SystemExit('missing private PID namespace')
    if case == 'measure':
        from sni.measure import benchmark
        report = benchmark(variant, program, extra)
    else:
        from scenario import exercise
        report = exercise(variant, case, program)
    print(json.dumps(report), flush=True)
