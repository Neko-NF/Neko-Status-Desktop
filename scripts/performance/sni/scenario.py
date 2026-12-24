"""Behavior probes in the inner, otherwise empty desktop namespace."""
from contextlib import contextmanager
from pathlib import Path
import json
import os
import re
import subprocess as sp
import sys
import tempfile
import time

import bench
from bench import isolated_desktop as base_desktop
from watcher import require


def panel(operation):
    print(operation, file=sys.__stdout__, flush=True)
    return json.loads(sys.stdin.readline(128))


def private_address():
    require(os.getpid() == 1 and os.uname().nodename == 'neko-bench'
            and os.environ.get('HOME') == '/tmp'
            and not {'DISPLAY', 'DBUS_SESSION_BUS_ADDRESS'}.intersection(os.environ),
            'missing client isolation')
    require(re.search(r'(?m)^\S+ \S+ \S+ \S+ /tmp [^\n]* - tmpfs ', Path('/proc/self/mountinfo').read_text()),
            'private desktop directory required')
    require([p.name for p in Path('/proc').glob('[0-9]*')] == ['1'], 'unexpected peer in PID namespace')
    address = os.environ.pop('NEKO_LAB_SESSION')
    require(re.fullmatch(r'unix:path=/tmp/neko-sni-[a-z0-9_]+/panel\.socket', address)
            and Path(address.removeprefix('unix:path=')).is_socket(), 'unexpected panel address')
    bench.isolate()
    return address


def drain_children():
    # The test driver is PID 1 here. A renderer still writing its Mesa cache
    # after the host exited is reparented to us. Never reap external workers.
    require(os.getpid() == 1 and os.uname().nodename == 'neko-bench', 'private reaper required')
    end = time.monotonic() + 6
    while time.monotonic() < end:
        try:
            pid, _ = os.waitpid(-1, os.WNOHANG)
        except ChildProcessError:
            return
        if not pid:
            time.sleep(0.025)
    raise TimeoutError('client workers remained after desktop shutdown')


@contextmanager
def clean_desktop(home):
    try:
        with base_desktop(home) as isolated:
            yield isolated
    finally:
        # Run after Xvfb, the Node fixture and the owning host have all been
        # waited for, but before TemporaryDirectory removes the private cache.
        drain_children()


def wait(client, test, stage, seconds=14):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        require(client.poll() is None, f'client exited at {stage}')
        result = test()
        if result:
            return result
        time.sleep(0.08)
    raise TimeoutError(stage)


def pair(variant, desktop, fixture):
    desktop.prepare(True)
    time.sleep(1.5 if variant == 'tauri' else 0.6)
    _, size = desktop.visible()
    require((size.width, size.height) == (1280, 840), 'wrong test geometry')
    require(not fixture.stats()['reports'], 'unexpected report before consent')
    steps = json.loads((bench.HERE / ('native.json' if variant == 'native' else 'web.json')).read_text())
    if variant == 'native':
        desktop.actions(steps, fixture.origin)
        return

    # WebKit needs a separate UI turn between keystrokes under software X11.
    for step in steps:
        if step[0] == 'type':
            for char in {'key': 'neko-test-only', 'origin': fixture.origin}[step[1]]:
                desktop._text(char)
                time.sleep(0.06)
        else:
            desktop.actions([step], fixture.origin)
            if step[0] != 'wait':
                time.sleep(0.2)


def hide(client, desktop):
    desktop.dismiss()
    wait(client, lambda: not desktop.visible(), 'hide via WM_DELETE_WINDOW')


def hidden_for(client, desktop, fixture, seconds):
    before = fixture.stats()
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        require(client.poll() is None and not desktop.visible(), 'client did not stay hidden')
        time.sleep(0.1)
    after = fixture.stats()
    require(client.poll() is None and not desktop.visible(), 'window changed at sample boundary')
    require(after['reports'] == after['confirmed'], 'missing acknowledgements')
    return after['confirmed'] - before['confirmed']


def menu_exit(client, fixture, active):
    panel('quit')
    require(client.wait(9) == 0, 'client did not quit cleanly')
    require(fixture.stats()['exits'] == int(active), 'unexpected exit notification count')


def controls(variant, desktop, fixture, client):
    count = hidden_for(client, desktop, fixture, 22)
    require(count >= 2 and panel('state') in ('sharing', 'sharing-legacy'), 'background sharing interrupted')
    # libappindicator's Linux interface uses a menu rather than a left-click callback.
    method = 'activate' if variant == 'native' else 'open'
    panel(method)
    wait(client, desktop.visible, 'tray restore')
    desktop.prepare(True)
    hide(client, desktop)
    baseline = fixture.stats()['reports']
    panel('pause')
    wait(client, lambda: panel('state') == 'paused', 'pause and disable menu item')
    quiet = hidden_for(client, desktop, fixture, 12)
    require(not quiet and fixture.stats()['reports'] == baseline, 'sharing continued while paused')
    panel('open')
    wait(client, desktop.visible, 'open via menu')
    desktop.prepare(True)
    hide(client, desktop)
    menu_exit(client, fixture, False)
    return dict(ok=True, restore=method, menuRestored=True, hiddenSeconds=22,
                confirmedHidden=count, pausedSeconds=12, confirmedPaused=quiet)


def fallback_keys(client, desktop):
    # Xvfb has no window manager. A minimize request may be ignored, but
    # hiding or quitting here would strand the user without the tray.
    desktop.prepare(True)
    for keys in [('Escape',), ('Control_L', 'w')]:
        time.sleep(0.45)
        desktop.keys(*keys)
        time.sleep(0.45)
        require(client.poll() is None and desktop.visible(), 'lost window after ' + keys[-1])


def close_without_tray(client, desktop, fixture, active):
    desktop.dismiss()
    require(client.wait(9) == 0, 'X did not quit cleanly without a tray')
    require(fixture.stats()['exits'] == int(active), 'wrong lifecycle count without a tray')


def absent(variant, desktop, fixture, client):
    wait(client, desktop.visible, 'no --background fallback window', seconds=12)
    pair(variant, desktop, fixture)
    wait(client, lambda: fixture.stats()['confirmed'] > 0, 'authorized report')
    fallback_keys(client, desktop)
    close_without_tray(client, desktop, fixture, True)
    return dict(ok=True, registered=False, backgroundRevealed=True, shortcutsKeptWindow=True)


def loss(program, env, desktop, fixture, client):
    before = fixture.stats()
    panel('loss')
    started = time.monotonic()
    delay = None
    while time.monotonic() - started < 12:
        require(client.poll() is None, 'client exited on watcher loss')
        if delay is None and desktop.visible():
            delay = round(1000 * (time.monotonic() - started))
        time.sleep(0.08)
    after = fixture.stats()
    reports = after['reports'] - before['reports']
    confirmed = after['confirmed'] - before['confirmed']
    result = dict(ok=False, automaticRevealMs=delay, lossSeconds=12, reportsAfterLoss=reports,
                  confirmedAfterLoss=confirmed, secondLaunchRecovered=None)
    if delay is None or not desktop.visible():
        # Diagnose, but never pass, an inaccessible client recoverable only by
        # launching again. No commands use the lost menu or its old item ids.
        second = bench.launch([program], env=env)
        try:
            wait(client, desktop.visible, 'second-instance fallback')
            result['secondLaunchRecovered'] = second.wait(8) == 0
        finally:
            bench.stop(second)
        desktop.prepare(True)
        time.sleep(0.7)
        desktop.keys('Control_L', 'q')
        require(client.wait(9) == 0, 'restored client did not quit cleanly')
    else:
        fallback_keys(client, desktop)
        result['shortcutsKeptWindow'] = True
        close_without_tray(client, desktop, fixture, False)
        result['ok'] = (reports == confirmed == 0 and fixture.stats()['reports'] == before['reports'])
    return result


def exercise(variant, case, program):
    address = private_address()
    with tempfile.TemporaryDirectory(dir='/tmp', prefix='neko-sni-client-') as tmp:
        home = Path(tmp)
        with clean_desktop(home) as (desktop, _), bench.Fixture() as fixture:
            profile = home / 'fixture'
            profile.mkdir(mode=0o700)
            env = dict(os.environ, NEKO_NEXT_HOME=str(profile))
            if case != 'no-bus':
                env['DBUS_SESSION_BUS_ADDRESS'] = address
            no_tray = case in ('absent', 'no-bus')
            client = bench.launch([program, '--background'] if no_tray else [program], env=env)
            try:
                if no_tray:
                    return dict(absent(variant, desktop, fixture, client), **fixture.stats())
                wait(client, lambda: panel('registered'), 'registration')
                wait(client, lambda: panel('state') == 'local', 'initial local menu')
                wait(client, desktop.visible, 'initial visible window')
                pair(variant, desktop, fixture)
                wait(client, lambda: fixture.stats()['confirmed'] > 0, 'authorized report')
                def active():
                    state = panel('state')
                    return state if state in ('sharing', 'sharing-legacy') else None

                legacy = wait(client, active, 'active menu') == 'sharing-legacy'
                hide(client, desktop)
                if case == 'controls':
                    result = controls(variant, desktop, fixture, client)
                elif case == 'exit':
                    menu_exit(client, fixture, True)
                    result = dict(ok=True)
                else:
                    result = loss(program, env, desktop, fixture, client)
                return dict(result, registered=True, hidden=True, legacyScopeLabel=legacy, **fixture.stats())
            except sp.TimeoutExpired:
                return dict(ok=False, failure='client did not exit before deadline', **fixture.stats())
            except (TimeoutError, RuntimeError) as problem:
                return dict(ok=False, failure=str(problem), **fixture.stats())
            finally:
                bench.stop(client)
