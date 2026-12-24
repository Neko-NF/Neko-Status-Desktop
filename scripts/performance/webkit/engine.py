"""Account for a WebKitGTK family without teaching the Chromium lab about WebKit."""
from pathlib import Path
import os
import sys
import time

HERE = Path(__file__).resolve().parent
LAB = HERE.parent / 'linux'
sys.dont_write_bytecode = True
sys.path.insert(0, str(LAB))
import metrics
from bench import Desktop, Family

# Keep all the original roles so every row can use the base sum assertions.
MORE_ROLES = ('network', 'sandbox', 'bus', 'runner', 'x11')
SUPPORT = ('driver', 'xvfb', 'fixture')
SIDE = tuple(role + unit for role in SUPPORT for unit in ('PrivateKiB', 'PssKiB'))
DELAY = {'typedCharMs': 60, 'afterNonWaitMs': 200}


def role(command, tasks=None):
    # No titles or raw command lines are saved. Unknown clients still count.
    args = command.split(b'\x00')
    name = args[0].rsplit(b'/', 1)[-1]
    if name in (b'bwrap', b'bubblewrap'):
        return 'runner' if b'--ro-overlay' in args and b'--overlay-src' in args else 'sandbox'
    if name.startswith((b'xdg-dbus-', b'dbus-')):
        return 'bus'
    if name in (b'xauth', b'xdpyinfo', b'Xvfb', b'xprop', b'Xwayland'):
        return 'x11'
    return {
        b'WebKitWebProcess': 'renderer', b'WebKitNetworkProcess': 'network',
        b'WebKitGPUProcess': 'gpu', b'WebKitPluginProcess': 'utility',
    }.get(name, 'other')


def host_pid(executable, initial, ignored):
    # A runtime overlay can leave a supervising bwrap as Popen.pid. Identify
    # the real host by file identity, never by the first name containing Neko.
    def matches(pid):
        try:
            return os.path.samefile(f'/proc/{pid}/exe', executable)
        except (FileNotFoundError, ProcessLookupError):
            return False

    if matches(initial):
        return initial
    ids = [int(p.name) for p in Path('/proc').iterdir() if p.name.isdecimal()]
    found = [p for p in ids if p not in ignored and matches(p)]
    if len(found) != 1:
        raise RuntimeError('cannot identify exactly one Tauri host')
    return found[0]


class WebKitFamily(Family):
    def __init__(self, main, support, *, program):
        super().__init__(main, support)
        self.program = program
        self.helpers = dict(zip(SUPPORT, (1, *support), strict=True))

    def sample(self):
        self.main = host_pid(self.program, self.main, self.support)
        row = super().sample()
        # Separate non-additive context, outside client group totals. Failure
        # to inspect any of these helpers invalidates the measurement too.
        for label, pid in self.helpers.items():
            data = Path(f'/proc/{pid}/smaps_rollup').read_text()
            row[label+'PrivateKiB'], row[label+'PssKiB'] = metrics.memory(data)
        return row


class WebKitDesktop(Desktop):
    def actions(self, steps, origin):
        # WebKit can consume keyboard focus changes slower than XTest sends
        # them. Match the smoke harness, with no synthetic consent shortcut.
        for step in steps:
            if step[0] == 'type':
                value = {'origin': origin, 'key': 'neko-test-only'}[step[1]]
                for char in value:
                    self._text(char)
                    time.sleep(DELAY['typedCharMs'] / 1000)
            else:
                super().actions([step], origin)
            if step[0] != 'wait':
                time.sleep(DELAY['afterNonWaitMs'] / 1000)
