"""Group accounting inside a private PID namespace.

In this namespace the only non-client processes are the driver, Xvfb and a
fixed loopback fixture. Descendants that change process groups or reparent to
PID 1 still count. Process identities and command lines are never serialized.
"""
from collections import Counter
from pathlib import Path
import os
import time

HZ = os.sysconf('SC_CLK_TCK')
ROLES = ('main', 'renderer', 'gpu', 'zygote', 'utility', 'other')


def stat_fields(text):
    # comm is allowed to contain spaces and parentheses.
    fields = text[text.rindex(')') + 2:].split()
    return (fields[0], sum(int(n) for n in fields[11:15]), int(fields[17]), int(fields[19]))


def memory(text):
    fields = {}
    for row in text.splitlines():
        name, _, raw = row.partition(':')
        if name in ('Pss', 'Private_Clean', 'Private_Dirty'):
            number, unit = raw.strip().split()
            if unit != 'kB' or name in fields:
                raise ValueError('invalid rollup')
            fields[name] = int(number)
    return (fields['Private_Clean'] + fields['Private_Dirty'], fields['Pss'])


def role(command, tasks=None):
    # Chromium forks its Linux GPU process from a zygote. In a PID
    # namespace it can retain --type=zygote even after becoming a GPU
    # worker. Require both dedicated Chromium threads for a positive tag.
    if tasks is not None and b'--type=zygote' in command:
        names = set()
        for item in tasks:
            try:
                names.add((item / 'comm').read_bytes().strip())
            except (FileNotFoundError, ProcessLookupError):
                pass
        if {b'GpuWatchdog', b'VizCompositorTh'}.issubset(names):
            return 'gpu'

    for arg in command.split(b'\0'):
        if arg.startswith(b'--type='):
            return {b'--type=renderer': 'renderer', b'--type=zygote': 'zygote',
                    b'--type=gpu-process': 'gpu', b'--type=utility': 'utility'}.get(arg, 'other')
    return 'other'


def group_usage():
    try:
        counters = dict(row.split() for row in Path('/sys/fs/cgroup/cpu.stat').read_text().splitlines())
        return int(counters['usage_usec']), int(counters['throttled_usec'])
    except (OSError, ValueError, KeyError):
        return None


class Family:
    def __init__(self, main, support):
        if os.getpid() != 1 or os.uname().nodename != 'neko-bench':
            raise RuntimeError('requires private PID namespace')
        self.main = main
        self.support = set(support) | {1}
        self.last = None

    def sample(self):
        now = time.monotonic()
        private = Counter()
        counts = Counter()
        pss = ticks = threads = fds = 0
        for proc in Path('/proc').iterdir():
            if not proc.name.isdecimal() or int(proc.name) in self.support:
                continue
            try:
                state, tick, nthr, birth = stat_fields((proc / 'stat').read_text())
                if state == 'Z':
                    continue
                owned, proportional = memory((proc / 'smaps_rollup').read_text())
                fd_count = sum(1 for _ in (proc / 'fd').iterdir())
                kind = 'main' if int(proc.name) == self.main else role((proc / 'cmdline').read_bytes(),
                    (proc / 'task').iterdir() if nthr > 1 else None)
                after = stat_fields((proc / 'stat').read_text())
                if birth != after[-1] or after[0] == 'Z':
                    continue
            except (FileNotFoundError, ProcessLookupError):
                # Exited before this snapshot was complete.
                continue
            except (PermissionError, KeyError):
                raise RuntimeError('cannot account for all members of the client family') from None
            private[kind] += owned
            counts[kind] += 1
            pss += proportional
            ticks += tick
            threads += nthr
            fds += fd_count
        if counts['main'] != 1:
            raise RuntimeError('client exited during measurement')
        cpu = host_cpu = throttled = None
        usage = group_usage()
        if self.last:
            at, before, previous = self.last
            if usage and previous and now > at:
                host_cpu = round((usage[0] - previous[0]) / 10000 / (now - at), 3)
                throttled = round((usage[1] - previous[1]) / 1000, 3)
            # tick counts include CPU of children already reaped by the client.
            # A process exit can momentarily interrupt accounting.
            if ticks >= before and now > at:
                cpu = round(100 * (ticks - before) / HZ / (now - at), 3)
        self.last = (now, ticks, usage)
        return dict(privateKiB=sum(private.values()), pssKiB=pss, cpuPct=cpu,
                    processes=sum(counts.values()), threads=threads, fds=fds,
                    groupCpuPct=host_cpu, groupThrottledMs=throttled,
                    **{name + 'KiB': private[name] for name in ROLES},
                    **{name + 'Count': counts[name] for name in ROLES})
