"""An in-memory StatusNotifierWatcher and DBusMenu controller for one lab client."""
from contextlib import contextmanager
from pathlib import Path
from threading import Thread
import os
import select
import subprocess as sp

from gi.repository import Gio, GLib

BUS, BUS_PATH = 'org.freedesktop.DBus', '/org/freedesktop/DBus'
WATCH, WATCH_PATH = 'org.kde.StatusNotifierWatcher', '/StatusNotifierWatcher'
ITEM, MENU = 'org.kde.StatusNotifierItem', 'com.canonical.dbusmenu'
LABELS = {'open': '打开 Neko', 'pause': '暂停分享', 'quit': '退出 Neko'}
INTERFACE = f"""<node><interface name="{WATCH}">
  <method name="RegisterStatusNotifierItem"><arg type="s" direction="in"/></method>
  <property name="IsStatusNotifierHostRegistered" type="b" access="read"/>
  <property name="RegisteredStatusNotifierItems" type="as" access="read"/>
  <property name="ProtocolVersion" type="i" access="read"/>
  <signal name="StatusNotifierItemRegistered"><arg type="s"/></signal>
</interface></node>"""


def require(ok, reason):
    if not ok:
        raise RuntimeError(reason)


@contextmanager
def session(directory):
    # No includes, service directories, activation helper, system bus or TCP.
    # EXTERNAL authenticates the uid of this disposable user namespace.
    address = f'unix:path={directory}/panel.socket'
    config = directory / 'session.conf'
    config.write_text(f"""<busconfig>
      <type>session</type><listen>{address}</listen><auth>EXTERNAL</auth>
      <policy context="default">
        <allow user="{os.getuid()}"/><allow own="*"/>
        <allow send_destination="*"/><allow receive_sender="*"/>
      </policy>
    </busconfig>""", encoding='ascii')
    with sp.Popen(['dbus-daemon', '--config-file=' + str(config), '--nofork', '--nopidfile',
                   '--print-address=1'], stdin=sp.DEVNULL, stdout=sp.PIPE) as daemon:
        try:
            require(select.select([daemon.stdout], [], [], 4)[0], 'private bus startup timeout')
            require(daemon.stdout.readline().decode('ascii').startswith(address + ',guid='), 'wrong bus')
            flags = Gio.DBusConnectionFlags
            conn = Gio.DBusConnection.new_for_address_sync(
                address, flags.AUTHENTICATION_CLIENT | flags.MESSAGE_BUS_CONNECTION, None, None)
            conn.set_exit_on_close(False)
            try:
                yield address, conn, daemon
            finally:
                if not conn.is_closed():
                    conn.close_sync(None)
        finally:
            if daemon.poll() is None:
                daemon.terminate()
                try:
                    daemon.wait(3)
                except sp.TimeoutExpired:
                    daemon.kill()


def call(conn, name, path, interface, method, values=None):
    return conn.call_sync(name, path, interface, method, values, None,
                          Gio.DBusCallFlags.NO_AUTO_START, 2000, None).unpack()


def menu_items(tree):
    # Ignore the localized status/contents except for the fixed contract.
    _, _, children = tree
    labels, identifiers = {}, set()
    for item_id, props, _ in children:
        require(item_id not in identifiers, 'ambiguous menu id')
        identifiers.add(item_id)
        if not props.get('visible', True) or 'label' not in props:
            continue
        label = props['label']
        require(label not in labels, 'ambiguous menu')
        enabled = props.get('enabled', True)
        require(isinstance(enabled, bool), 'invalid menu enabled flag')
        labels[label] = (item_id, enabled)
    return labels


def menu_state(items, *, electron=False):
    # Electron omits the pause action while local. Other hosts disable it.
    # A live grant must always have a reachable enabled pause action.
    if not all(LABELS[k] in items for k in ('open', 'quit')):
        return 'pending'
    if not all(items[LABELS[k]][1] for k in ('open', 'quit')):
        return 'pending'
    phases = {'只在本机': ('local', False), '分享中 · 仅设备状态': ('sharing', True),
              '分享中 · 截图关闭': ('sharing-legacy', True), '分享已暂停': ('paused', False)}
    matches = items.keys() & phases.keys()
    if len(matches) != 1:
        return 'pending'
    text, = matches
    state, enabled = phases[text]
    pause = items.get(LABELS['pause'])
    if items[text][1] or (pause is None and (not electron or enabled)):
        return 'pending'
    if pause is not None and pause[1] != enabled:
        return 'pending'
    return state


class Watcher:
    def __init__(self, conn, program):
        self.conn, self.program = conn, program
        self.item = None
        self.error = False
        self.name = False

    def bus(self, method, sig, *args):
        return call(self.conn, BUS, BUS_PATH, BUS, method, GLib.Variant(sig, args))[0]

    def register(self, _, sender, _path, _interface, method, params, reply):
        try:
            require(method == 'RegisterStatusNotifierItem' and self.name, 'unexpected registration')
            arg, = params.unpack()
            # libappindicator supplies an object path. ksni supplies a service name.
            if arg.startswith('/'):
                require(GLib.Variant.is_object_path(arg), 'invalid item path')
                path = arg
            else:
                require(self.bus('GetNameOwner', '(s)', arg) == sender, 'sender mismatch')
                path = '/StatusNotifierItem'
            pid = self.bus('GetConnectionUnixProcessID', '(s)', sender)
            # The bus sees the caller in the *outer*, already private namespace.
            proc = Path('/proc') / str(pid)
            require((proc / 'exe').samefile(self.program), 'wrong executable')
            require(not (proc / 'ns/pid').samefile('/proc/self/ns/pid'), 'wrong namespace')
            entry = sender, path
            require(self.item in (None, entry), 'duplicate client')
            self.item = entry
            reply.return_value(GLib.Variant('()', ()))
            self.conn.emit_signal(None, WATCH_PATH, WATCH, 'StatusNotifierItemRegistered',
                                  GLib.Variant('(s)', (sender + path,)))
        except Exception:
            self.error = True
            reply.return_dbus_error('org.freedesktop.DBus.Error.AccessDenied', 'lab registration rejected')

    def property(self, _conn, _sender, _path, _interface, prop):
        if prop == 'ProtocolVersion':
            return GLib.Variant('i', 0)
        if prop == 'IsStatusNotifierHostRegistered':
            return GLib.Variant('b', True)
        return GLib.Variant('as', [''.join(self.item)] if self.item else [])

    @contextmanager
    def serve(self, enabled=True):
        require(set(self.bus('ListActivatableNames', '()')) <= {BUS}, 'unexpected service activation')
        require(not self.bus('NameHasOwner', '(s)', WATCH), 'watcher already present')
        if not enabled:
            yield self
            require(not self.bus('NameHasOwner', '(s)', WATCH), 'a watcher appeared')
            return
        info = Gio.DBusNodeInfo.new_for_xml(INTERFACE).interfaces[0]
        registration = self.conn.register_object(WATCH_PATH, info, self.register, self.property, None)
        require(self.bus('RequestName', '(su)', WATCH, 4) == 1, 'watcher not unique')
        self.name = True
        loop = GLib.MainLoop()
        thread = Thread(target=loop.run, daemon=True)
        thread.start()
        try:
            yield self
        finally:
            loop.quit()
            thread.join(timeout=3)
            self.conn.unregister_object(registration)

    def command(self, op):
        require(not self.error and self.name, 'watcher unavailable')
        if op == 'loss':
            require(self.item is not None, 'no registration')
            require(self.bus('ReleaseName', '(s)', WATCH) == 1, 'release failed')
            self.name = False
            require(not self.bus('NameHasOwner', '(s)', WATCH), 'watcher retained')
            return True
        if op == 'registered':
            return self.item is not None
        require(self.item is not None, 'client missing')
        owner, path = self.item
        if op == 'activate':
            call(self.conn, owner, path, ITEM, 'Activate', GLib.Variant('(ii)', (0, 0)))
            return True

        menu, = call(self.conn, owner, path, BUS + '.Properties', 'Get',
                     GLib.Variant('(ss)', (ITEM, 'Menu')))
        _, tree = call(self.conn, owner, menu, MENU, 'GetLayout',
                       GLib.Variant('(iias)', (0, 1, ['label', 'enabled', 'visible'])))
        items = menu_items(tree)
        if op == 'state':
            return menu_state(items, electron=self.program == Path('/app/neko-next'))

        # Menu ids can change on every update. Resolve immediately before use.
        require(op in LABELS, 'unknown command')
        item_id, enabled = items[LABELS[op]]
        require(enabled, 'menu item disabled')
        call(self.conn, owner, menu, MENU, 'Event',
             GLib.Variant('(isvu)', (item_id, 'clicked', GLib.Variant('i', 0), 0)))
        return True
