#!/usr/bin/env python3
"""Run one Linux lab scenario in a new user, PID, network, IPC and UTS namespace."""
import argparse
import contextlib
import csv
import hashlib
import json
import platform
import os
from pathlib import Path
import re
import select
import signal
import subprocess as sp
import sys
import tempfile
import time

sys.dont_write_bytecode = True
from metrics import Family
from x11 import Desktop

HERE = Path(__file__).resolve().parent
DURATION = {'idle': 300, 'active': 600, 'tray': 900, 'resident': 3600}
APP_NAMES = ['baseline', 'web', 'electron', 'native']
TAGS = {'S': 'samplesValid', 's': 'samplesIncomplete', 'V': 'interactive', 'H': 'hidden', 'Q': 'quit'}
CLOCK = time.monotonic
DEVNULL = sp.DEVNULL


def parameters():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('variant', choices=APP_NAMES)
    parser.add_argument('program', type=lambda p: Path(p).resolve(strict=True))
    parser.add_argument('destination', type=lambda p: Path(p).resolve())
    parser.add_argument('--revision', required=True)
    parser.add_argument('--runtime', required=True)
    parser.add_argument('--scenario', choices=['probe', 'short', 'cycles', 'reconnect', *DURATION], default='probe')
    parser.add_argument('--group', choices=['common', 'default'], default='common')
    parser.add_argument('--actions', type=lambda p: Path(p).resolve(strict=True))
    parser.add_argument('--round', type=int, choices=range(1, 101), default=1, metavar='1..100')
    parser.add_argument('--period', type=int, choices=range(1, 6), default=5)
    args = parser.parse_args()
    if not re.fullmatch('[a-f0-9]{7,40}', args.revision) or not re.fullmatch('[0-9A-Za-z.+-]{1,40}', args.runtime):
        parser.error('invalid revision or runtime version')
    args.fixed = args.group == 'common'
    args.reporting = args.fixed and args.scenario != 'idle'
    if args.scenario == 'reconnect' and not args.reporting:
        parser.error('reconnect requires the common reporting workload')
    if args.reporting and args.variant != 'baseline' and not args.actions:
        parser.error('supply real confirmation steps with --actions')
    return args


def isolate():
    # Never use an existing display, home, DBus, remote network or proxy.
    # The only capability-bearing commands configure the new namespaces.
    if os.getpid() != 1:
        env = {name: os.environ[name] for name in ('PATH', 'LD_LIBRARY_PATH') if name in os.environ}
        env.update(LANG='C.UTF-8', TZ='UTC', PYTHONDONTWRITEBYTECODE='1')
        os.execvpe('unshare', [
            'unshare', '--user', '--map-current-user', '--keep-caps', '--net', '--ipc', '--uts',
            '--pid', '--fork', '--mount-proc', '--kill-child=SIGTERM', '--', 'sh', '-ec',
            'ip link set lo up; hostname neko-bench; '
            'exec setpriv --bounding-set=-all --inh-caps=-all --ambient-caps=-all -- "$@"',
            'bench', sys.executable, '-B', str(Path(__file__).resolve()), *sys.argv[1:]
        ], env)
    if (os.uname().nodename != 'neko-bench' or
            not re.search(r'(?m)^CapEff:\s+0+$', Path('/proc/self/status').read_text())):
        raise RuntimeError('private namespaces or dropped privileges could not be verified')
    # /sys can reflect the parent mount. Query the current network namespace.
    links = sp.check_output(['ip', '-j', 'link', 'show'], text=True)
    if [row['ifname'] for row in json.loads(links)] != ['lo']:
        raise RuntimeError('network isolation failed')
    if Path('/tmp/.X88-lock').exists() or Path('/tmp/.X11-unix/X88').exists():
        raise RuntimeError('display :88 is already in use')


def until(probe, message, timeout=15):
    end = CLOCK() + timeout
    while True:
        result = probe()
        if result:
            return result
        if CLOCK() >= end:
            raise TimeoutError(message)
        time.sleep(0.008)


def launch(argv, **options):
    defaults = dict(stdin=DEVNULL, stdout=DEVNULL, stderr=DEVNULL, process_group=0)
    return sp.Popen(argv, **{**defaults, **options})


def stop(proc):
    if proc.poll() is not None:
        return
    proc.terminate()
    try:
        proc.wait(4)
    except sp.TimeoutExpired:
        proc.kill()
        proc.wait(4)


@contextlib.contextmanager
def isolated_desktop(tmp):
    (tmp / 'run').mkdir(mode=0o700)
    os.environ.update(HOME=str(tmp), TMPDIR=str(tmp), DISPLAY=':88', XAUTHORITY=str(tmp / 'auth'),
                      XDG_CONFIG_HOME=str(tmp / 'config'), XDG_CACHE_HOME=str(tmp / 'cache'),
                      XDG_DATA_HOME=str(tmp / 'data'), XDG_RUNTIME_DIR=str(tmp / 'run'),
                      DBUS_SESSION_BUS_ADDRESS='unix:path=' + str(tmp / 'no-bus'))
    (tmp / 'auth').touch(mode=0o600)
    # Feed xauth on stdin to avoid placing its temporary cookie in a command line.
    sp.run(['xauth', '-q'], input='add :88 . ' + os.urandom(16).hex() + '\n', text=True, check=True)
    proc = launch(['Xvfb', ':88', '-auth', str(tmp / 'auth'), '-nolisten', 'tcp',
                   '-screen', '0', '1600x1000x24', '-dpi', '96', '-noreset'])
    try:
        def available():
            if proc.poll() is not None:
                raise RuntimeError('Xvfb failed to start')
            return sp.run(['xdpyinfo'], stdout=DEVNULL, stderr=DEVNULL).returncode == 0
        until(available, 'Xvfb timed out')
        desktop = Desktop()
        try:
            yield desktop, proc.pid
        finally:
            desktop.shutdown()
    finally:
        stop(proc)


class Fixture:
    def __enter__(self):
        self.proc = launch(['node', str(HERE / 'fixture.mjs')], stdin=sp.PIPE, stdout=sp.PIPE, text=True)
        try:
            self.origin = self.read()
            if not re.fullmatch(r'http://127\.0\.0\.1:\d{1,5}', self.origin):
                raise RuntimeError('unexpected fixture origin')
            return self
        except BaseException:
            stop(self.proc)
            raise

    def read(self):
        if not select.select([self.proc.stdout], [], [], 5)[0]:
            raise TimeoutError('fixture timeout')
        return self.proc.stdout.readline().strip()

    def stats(self, command='counts'):
        print(command, file=self.proc.stdin, flush=True)
        result = json.loads(self.read())
        if result['images'] != 0:
            raise RuntimeError('unexpected screenshot request')
        return result

    def __exit__(self, *_):
        if self.proc.poll() is None:
            self.proc.stdin.close()
            try:
                self.proc.wait(1)
            except sp.TimeoutExpired:
                stop(self.proc)
        self.proc.stdout.close()


def profile(tmp, args, origin):
    # A blank profile has no identity. The synthetic key has meaning only at
    # this namespace's loopback server, with no path to an outside service.
    dirpath = tmp / 'fixture'
    dirpath.mkdir(mode=0o700)
    if args.variant == 'baseline':
        os.environ['NEKO_USER_DATA_DIR'] = str(dirpath)
        data = {'closeAction': 'minimize'}
        if args.fixed:
            data.update(serverMode='local', serverUrlProd=origin, serverUrlLocal=origin, serverConfigured=True,
                        authPromptDismissed=True, autoCheckUpdate=False, autoDownload=False,
                        deviceKey='neko-test-only' if args.reporting else '', enableAutoServiceStart=args.reporting,
                        reportInterval=10, enableIncognito=True, incognitoScope='both',
                        enableScreenshot=False, enableActivityFeature=False, diagnosticsImprovementEnabled=False)
        (dirpath / 'neko-config.json').write_text(json.dumps(data))
    else:
        os.environ['NEKO_NEXT_HOME'] = str(dirpath)


class Events:
    def __init__(self):
        self.counts = dict.fromkeys(TAGS.values(), 0)
        self.rx, self.tx = os.pipe()
        os.set_blocking(self.rx, False)
        self.times = {}

    def collect(self):
        while True:
            try:
                data = os.read(self.rx, 4096)
            except BlockingIOError:
                break
            if not data:
                break
            for byte in data:
                name = TAGS[chr(byte)]
                self.counts[name] += 1
                self.times[name] = CLOCK()
        return dict(self.counts)

    def close(self):
        os.close(self.tx)
        os.close(self.rx)


def ms(start):
    return round((CLOCK() - start) * 1000, 2)


class Run:
    def __init__(self, args, fixture, x, xpid, output, detail):
        self.args = args
        self.fixture = fixture
        self.x = x
        self.xpid = xpid
        self.output = output
        self.detail = detail
        self.events = Events()
        self.neko = args.variant != 'baseline'
        self.writer = None
        self.client = None
        self.restorations = []

    def interactive(self, after):
        return self.events.collect()['interactive'] > after

    def wait_for_window(self, child=None):
        def visible():
            if self.client.poll() is not None:
                raise RuntimeError('unexpected client exit')
            if child and child.poll() not in [None, 0]:
                raise RuntimeError('single-instance activation failed')
            self.events.collect()
            return self.x.visible()
        return until(visible, 'main window absent', timeout=45)

    def launch(self):
        env = os.environ.copy()
        if self.neko:
            env['NEKO_BENCH_FD'] = str(self.events.tx)
        self.start = CLOCK()
        self.client = launch([self.args.program], env=env, pass_fds=(self.events.tx,) if self.neko else ())
        self.family = Family(self.client.pid, [self.xpid, self.fixture.proc.pid])
        _, attrs = self.wait_for_window()
        self.detail.update(coldMappedMs=ms(self.start), initialWidth=attrs.width, initialHeight=attrs.height)
        if self.neko:
            until(lambda: self.interactive(0), 'no first interactive signal')
            self.detail['firstInteractiveMs'] = round(1000 * (self.events.times['interactive'] - self.start), 2)
        self.x.prepare(self.args.fixed)
        time.sleep(0.4)
        _, attrs = self.x.visible()
        self.detail.update(width=attrs.width, height=attrs.height)
        if self.args.fixed and (attrs.width, attrs.height) != (1280, 840):
            raise RuntimeError('failed to use the common geometry')
        if self.args.reporting:
            if self.neko:
                self.x.actions(json.loads(self.args.actions.read_text()), self.fixture.origin)
            until(lambda: self.fixture.stats()['confirmed'] > 0, 'no confirmed report')
            self.detail['firstAckObservedMs'] = ms(self.start)
        self.mark('ready', 0)
        print('Visible and ready, expected reporting verified', flush=True)

    def hide(self):
        before = self.events.collect()['hidden']
        self.x.dismiss()
        until(lambda: not self.x.visible(), 'window remained mapped')
        if self.neko:
            until(lambda: self.events.collect()['hidden'] > before, 'no background signal')

    def restore(self):
        observed = self.events.collect()['interactive']
        begin = CLOCK()
        second = launch([self.args.program])
        try:
            self.wait_for_window(second)
            mapped = ms(begin)
            elapsed = None
            if self.neko:
                until(lambda: self.interactive(observed), 'no restore signal')
                elapsed = round((self.events.times['interactive'] - begin) * 1000, 2)
            self.restorations.append({'mappedMs': mapped, 'interactiveMs': elapsed})
            second.wait(8)
            if second.returncode:
                raise RuntimeError('single-instance activation failed')
            self.x.prepare(self.args.fixed)
        finally:
            stop(second)

    def mark(self, stage, elapsed, cycle=None):
        if self.client.poll() is not None:
            raise RuntimeError('client exited during scenario')
        started = CLOCK()
        sample = self.family.sample()
        overhead = ms(started)
        row = dict(tMs=ms(self.start), stage=stage, intervalMs=elapsed, cycle=cycle,
                   scanMs=overhead, visible=int(bool(self.x.visible())),
                   **sample, **self.fixture.stats(), **self.events.collect())
        if not self.writer:
            self.writer = csv.DictWriter(self.output, list(row), lineterminator='\n')
            self.writer.writeheader()
        self.writer.writerow(row)
        self.output.flush()
        return row

    def duration(self, stage, seconds, visible, period=None):
        print(stage, seconds, 'seconds', flush=True)
        period = period or self.args.period
        begin = CLOCK()
        sample = self.mark(stage, 0)
        if bool(sample['visible']) != visible:
            raise RuntimeError('unexpected map state')
        tick = 1
        while True:
            deadline = min(tick * period, seconds)
            time.sleep(max(0, begin + deadline - CLOCK()))
            end = self.mark(stage, ms(begin))
            if bool(end['visible']) != visible:
                raise RuntimeError('window changed during the stable interval')
            if deadline >= seconds:
                break
            tick += 1
        if self.args.reporting and seconds >= 11 and end['confirmed'] <= sample['confirmed']:
            raise RuntimeError('reporting stopped during measurement')
        if not self.args.reporting and end['reports']:
            raise RuntimeError('report sent when no sharing was authorized')
        if self.neko and seconds >= 11 and end['samplesValid'] <= sample['samplesValid']:
            raise RuntimeError('sampling stopped during measurement')
        return end

    def reconnect(self):
        before = self.fixture.stats('offline')
        begin = CLOCK()
        while CLOCK() - begin < 18:
            self.mark('offline', ms(begin))
            time.sleep(1)
        offline = self.fixture.stats('online')
        rejected = (offline['reports'] + offline['authorizations']) - (before['reports'] + before['authorizations'])
        if rejected < 1 or before['confirmed'] != offline['confirmed']:
            raise RuntimeError('no observable outage')
        start = CLOCK()
        while CLOCK() - start < 90:
            row = self.mark('recovery', ms(start))
            if row['confirmed'] > offline['confirmed']:
                if row['confirmed'] != offline['confirmed'] + 1:
                    raise RuntimeError('duplicate report on recovery')
                self.detail['recoveredMs'] = ms(start)
                self.detail['outageAttempts'] = rejected
                self.detail['outageMs'] = round((start - begin) * 1000, 2)
                self.duration('after', 12, True, 1)
                return
            time.sleep(0.25)
        raise RuntimeError('reconnect timeout')

    def run(self):
        self.launch()
        job = self.args.scenario
        if job in DURATION:
            visible = job in ['idle', 'active']
            if not visible:
                # 8334925 performs a second unconditional show at 1.8 seconds.
                # Finish startup first on every variant, then exercise a single
                # close. A later remap must still fail the measurement.
                self.duration('opened', 3, True, 1)
                self.hide()
            self.duration('settling', 35, visible)
            self.duration(job, DURATION[job], visible)
        elif job == 'reconnect':
            self.reconnect()
        else:
            if job == 'probe':
                self.duration('active', 12, True, 2)
                self.hide()
                self.duration('tray', 12, False, 2)
                self.restore()
                self.duration('reopened', 3, True, 1)
            else:
                self.duration('settling', 5, True, 1)
                start = CLOCK()
                for i in range(30 if job == 'cycles' else 3):
                    self.hide()
                    time.sleep(0.35)
                    self.mark('hidden', ms(start), i + 1)
                    self.restore()
                    time.sleep(0.5)
                    self.mark('opened', ms(start), i + 1)
                self.duration('after', 10, True, 2)
        self.detail['restores'] = self.restorations
        self.detail['endCounts'] = self.fixture.stats()
        self.detail['elapsedMs'] = ms(self.start)

    def cleanup(self):
        try:
            if self.client:
                if self.neko and self.client.poll() is None and self.x.visible():
                    self.x.keys('Control_L', 'q')
                    try:
                        self.client.wait(5)
                        self.detail['quitObserved'] = self.events.collect()['quit'] > 0
                    except sp.TimeoutExpired:
                        self.detail['quitObserved'] = False
                stop(self.client)
        finally:
            self.events.close()


def cgroup_limit(file):
    try:
        data = (Path('/sys/fs/cgroup') / file).read_text().strip()
        return data if re.fullmatch(r'(?:max|[0-9]+)(?: [0-9]+)?', data) else None
    except OSError:
        return None


def digest(path):
    with path.open('rb') as handle:
        return hashlib.file_digest(handle, 'sha256').hexdigest()


def bench(args):
    if not args.program.is_file() or not os.access(args.program, os.X_OK):
        raise RuntimeError('release executable required')
    args.destination.mkdir(parents=True, exist_ok=True)
    label = f'{args.variant}-{args.group}-{args.scenario}-{args.round}'
    summary = args.destination / (label + '.json')
    rows = args.destination / (label + '.csv')
    if summary.exists() or rows.exists():
        raise FileExistsError('use another output directory or round')
    asar = args.program.parent / 'resources/app.asar'
    detail = dict(schema=1, variant=args.variant, group=args.group, reporting=args.reporting,
                  revision=args.revision, runtime=args.runtime, period=args.period, scenario=args.scenario,
                  startedUtc=time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()),
                  os=platform.freedesktop_os_release().get('PRETTY_NAME'),
                  arch=os.uname().machine, kernel=os.uname().release, hz=os.sysconf('SC_CLK_TCK'),
                  cpuMax=cgroup_limit('cpu.max'), memoryMax=cgroup_limit('memory.max'),
                  threadsAvailable=len(os.sched_getaffinity(0)), display='1600x1000x24', dpi=96,
                  executableDigest=digest(args.program), asarDigest=digest(asar) if asar.is_file() else None,
                  serverDigest=digest(HERE / '../../../tests/next/server.mjs'),
                  actionsDigest=digest(args.actions) if args.actions and args.reporting else None,
                  executableBytes=args.program.stat().st_size, round=args.round,
                  packageBytes=sum(p.stat().st_size for p in args.program.parent.rglob('*')
                                   if p.is_file() and not p.is_symlink()),
                  driverDigest=hashlib.sha256(b''.join((HERE / p).read_bytes() for p in
                                              ['bench.py', 'fixture.mjs', 'x11.py', 'metrics.py'])).hexdigest(),
                  status='interrupted')
    try:
        with tempfile.TemporaryDirectory(prefix='neko-measure-', dir='/tmp') as directory:
            tmp = Path(directory)
            with isolated_desktop(tmp) as (x, xpid), Fixture() as fixture, rows.open('x') as output:
                profile(tmp, args, fixture.origin)
                runner = Run(args, fixture, x, xpid, output, detail)
                try:
                    runner.run()
                    detail['status'] = 'complete'
                finally:
                    runner.cleanup()
    finally:
        with summary.open('x') as handle:
            json.dump(detail, handle, ensure_ascii=False, indent=2)
            handle.write('\n')
    print(label, 'complete', flush=True)


if __name__ == '__main__':
    options = parameters()
    os.umask(0o077)
    isolate()
    def cancelled(*_):
        raise KeyboardInterrupt()
    signal.signal(signal.SIGTERM, cancelled)
    signal.signal(signal.SIGINT, cancelled)
    bench(options)
