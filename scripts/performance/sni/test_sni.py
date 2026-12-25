"""Unit tests only. No live bus or X server is opened."""
from contextlib import nullcontext
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch
import json
import sys
import tempfile
import unittest

HERE = Path(__file__).resolve().parent
sys.path[:0] = [str(HERE), str(HERE.parent / 'linux')]
import measure
import scenario
from watcher import BUS, Gio, Watcher, call, menu_items, menu_state


def layout(status='只在本机', enabled=False, offset=0):
    return (0, {}, [
        (offset + 1, {'label': status, 'enabled': False}, []),
        (offset + 2, {'label': '打开 Neko'}, []),
        (offset + 3, {'label': '暂停分享', 'enabled': enabled}, []),
        (offset + 4, {'type': 'separator'}, []),
        (offset + 5, {'label': '退出 Neko'}, []),
    ])


class RendererTests(unittest.TestCase):
    def test_classification_does_not_guess_from_a_single_thread(self):
        from metrics import role
        identify = measure.electron_roles(role, False)
        with tempfile.TemporaryDirectory() as folder:
            paths = []
            for n, name in enumerate([b'Chrome_ChildIOT', b'Compositor', b'GpuWatchdog', b'VizCompositorTh']):
                path = Path(folder) / str(n)
                path.mkdir()
                (path / 'comm').write_bytes(name)
                paths.append(path)
            cmd = b'--type=zygote'
            self.assertEqual(identify(cmd, iter(paths[:1])), 'zygote')
            self.assertEqual(identify(cmd, iter(paths[1:2])), 'zygote')
            self.assertEqual(identify(b'unrelated', iter(paths[:2])), 'other')
            self.assertEqual(identify(cmd, iter(paths[:2])), 'renderer')
            self.assertEqual(identify(cmd, iter(paths[:3])), 'zygote')
            self.assertEqual(identify(cmd, iter(paths)), 'gpu')
            self.assertEqual(identify(b'--type=utility', iter(paths[:2])), 'utility')
            self.assertEqual(identify(b'--type=renderer'), 'renderer')
            self.assertEqual(identify(cmd), 'zygote')


class MenuTests(unittest.TestCase):
    def test_status_and_controls_must_agree(self):
        for status, active, expected in [
            ('只在本机', False, 'local'), ('分享中 · 仅设备状态', True, 'sharing'),
            ('分享中 · 截图关闭', True, 'sharing-legacy'), ('分享已暂停', False, 'paused'),
        ]:
            self.assertEqual(menu_state(menu_items(layout(status, active))), expected)
            self.assertEqual(menu_state(menu_items(layout(status, not active))), 'pending')
        self.assertEqual(menu_state(menu_items(layout('正在确认', True))), 'pending')
        self.assertEqual(menu_state(menu_items(layout('分享中 · 允许标题，截图关闭', True))), 'pending')

    def test_only_inactive_electron_may_omit_pause(self):
        own = menu_items(layout())
        del own['暂停分享']
        self.assertEqual(menu_state(own), 'pending')
        self.assertEqual(menu_state(own, electron=True), 'local')
        live = menu_items(layout('分享中 · 仅设备状态', True))
        self.assertEqual(menu_state(live, electron=True), 'sharing')
        del live['暂停分享']
        self.assertEqual(menu_state(live, electron=True), 'pending')
        del own['退出 Neko']
        self.assertEqual(menu_state(own, electron=True), 'pending')

    def test_missing_ambiguous_and_disabled_items(self):
        for item in [(2, {'label': '暂停分享'}, []), (99, {'label': '打开 Neko'}, [])]:
            tree = layout()
            tree[2].append(item)
            with self.assertRaisesRegex(RuntimeError, 'ambiguous'):
                menu_items(tree)
        for index, option in [(0, {'enabled': True}), (1, {'visible': False}), (4, {'enabled': False})]:
            tree = layout()
            tree[2][index][1].update(option)
            self.assertEqual(menu_state(menu_items(tree)), 'pending')
        tree = layout()
        tree[2].append((99, {'label': '分享已暂停', 'enabled': False}, []))
        self.assertEqual(menu_state(menu_items(tree)), 'pending')

    def test_menu_id_is_resolved_just_before_each_event(self):
        watcher = Watcher(None, None)
        watcher.name, watcher.item = True, (':1.14', '/Item')
        with patch('watcher.call', side_effect=[
            ('/menu',), (1, layout('分享中 · 仅设备状态', True)),
            ('/menu',), (2, layout('分享中 · 仅设备状态', True, 100)), (),
            ('/menu',), (3, layout('分享已暂停', False, 200)),
        ]) as rpc:
            self.assertEqual(watcher.command('state'), 'sharing')
            watcher.command('pause')
            with self.assertRaisesRegex(RuntimeError, 'disabled'):
                watcher.command('pause')
            events = [args.args for args in rpc.call_args_list if args.args[4] == 'Event']
            self.assertEqual(len(events), 1)
            self.assertEqual(events[0][1:3], (':1.14', '/menu'))
            self.assertEqual(events[0][-1].unpack(), (103, 'clicked', 0, 0))


class LossTests(unittest.TestCase):
    def test_visible_client_must_also_stop_sending(self):
        for added, accepted in ((0, 0), (1, 0), (1, 1)):
            with self.subTest(added=added, accepted=accepted):
                client, desktop, fixture = Mock(), Mock(), Mock()
                client.poll.return_value = None
                desktop.visible.return_value = True
                fixture.stats.side_effect = [
                    dict(reports=1, confirmed=1), dict(reports=1 + added, confirmed=1 + accepted),
                    dict(reports=1 + added, confirmed=1 + accepted),
                ]
                with (patch('scenario.time.monotonic', side_effect=[0, 0, 0.15, 12.01]),
                      patch('scenario.time.sleep'), patch('scenario.panel') as panel,
                      patch('scenario.fallback_keys'), patch('scenario.close_without_tray') as close):
                    result = scenario.loss(None, {}, desktop, fixture, client)
                panel.assert_called_once_with('loss')
                close.assert_called_once_with(client, desktop, fixture, False)
                self.assertEqual(result['automaticRevealMs'], 150)
                self.assertEqual(result['ok'], not added)

    def test_secondary_launch_is_only_a_diagnostic(self):
        client, desktop, fixture = Mock(), Mock(), Mock()
        client.poll.return_value, client.wait.return_value = None, 0
        fixture.stats.return_value = dict(reports=1, confirmed=1)
        desktop.visible.return_value = False
        with (patch('scenario.time.monotonic', side_effect=[0, 0, 12.01]),
              patch('scenario.time.sleep'), patch('scenario.panel'), patch('scenario.wait'),
              patch('scenario.bench.launch') as launch, patch('scenario.bench.stop')):
            launch.return_value.wait.return_value = 0
            result = scenario.loss(None, {}, desktop, fixture, client)
        self.assertIsNone(result['automaticRevealMs'])
        self.assertTrue(result['secondLaunchRecovered'])
        self.assertFalse(result['ok'])


class IsolationTests(unittest.TestCase):
    def test_refuse_live_desktop_before_enumeration(self):
        with patch('scenario.os.getpid', return_value=99), patch('scenario.bench.isolate') as isolate:
            with self.assertRaisesRegex(RuntimeError, 'isolation'):
                scenario.private_address()
            isolate.assert_not_called()

    def test_wait_for_a_late_renderer_before_cleanup(self):
        with (patch('scenario.os.getpid', return_value=1),
              patch('scenario.os.uname', return_value=SimpleNamespace(nodename='neko-bench')),
              patch('scenario.os.waitpid', side_effect=[(0, 0), (9, 0), ChildProcessError()]) as reap,
              patch('scenario.time.sleep') as pause):
            scenario.drain_children()
            self.assertEqual(reap.call_count, 3)
            pause.assert_called_once()

    def test_never_reap_outside_private_namespace(self):
        with (patch('scenario.os.getpid', return_value=47), patch('scenario.os.waitpid') as reap,
              self.assertRaisesRegex(RuntimeError, 'private reaper')):
            scenario.drain_children()
        reap.assert_not_called()

    def test_no_service_activation(self):
        conn = Mock()
        call(conn, BUS, '/unused', BUS, 'ListNames')
        self.assertEqual(conn.call_sync.call_args.args[6], Gio.DBusCallFlags.NO_AUTO_START)
        panel = Watcher(conn, None)
        panel.bus = Mock(return_value=[BUS, 'unexpected.activation'])
        with self.assertRaisesRegex(RuntimeError, 'activation'), panel.serve():
            self.fail('untrusted bus acquired')
        conn.register_object.assert_not_called()

    def test_registration_rejects_name_spoof_and_wrong_executable_or_namespace(self):
        for value, answers, identity in [
            ('org.example.other', [':1.2'], []),
            ('/malformed/path?', [], []),
            ('/Item', [7], [False]),
            ('/Item', [7], [True, True]),
        ]:
            panel, reply, params = Watcher(Mock(), Path('/app/test')), Mock(), Mock()
            panel.name = True
            panel.bus = Mock(side_effect=answers)
            params.unpack.return_value = (value,)
            with patch.object(Path, 'samefile', side_effect=identity):
                panel.register(None, ':1.1', None, None, 'RegisterStatusNotifierItem', params, reply)
            self.assertTrue(panel.error)
            self.assertIsNone(panel.item)
            reply.return_dbus_error.assert_called_once()
            reply.return_value.assert_not_called()

    def test_release_is_verified_and_old_menu_cannot_be_activated(self):
        panel = Watcher(None, None)
        panel.name, panel.item = True, (':1.2', '/Item')
        panel.bus = Mock(side_effect=[1, False])
        self.assertTrue(panel.command('loss'))
        self.assertEqual([v.args[0] for v in panel.bus.call_args_list], ['ReleaseName', 'NameHasOwner'])
        with self.assertRaisesRegex(RuntimeError, 'unavailable'):
            panel.command('open')

    def test_results_are_published_only_once_and_only_when_complete(self):
        with tempfile.TemporaryDirectory(dir=HERE) as folder:
            dest = Path(folder)
            args = SimpleNamespace(variant='native', destination=dest, group='common', scenario='probe',
                                   round=1, revision='1234567', runtime='test', period=5)
            label = 'native-common-probe-1'
            for complete in (False, True):
                argv = []
                with nullcontext() if complete else self.assertRaises(RuntimeError):
                    with measure.output(args, argv):
                        stage = Path(argv[1])
                        self.assertEqual(argv[2], '/results')
                        self.assertEqual(list(stage.iterdir()), [])
                        (stage / (label + '.csv')).write_text('test\n')
                        (stage / (label + '.json')).write_text(json.dumps({
                            'status': 'complete', 'sni': {'registrationChecked': complete},
                        }))
                self.assertEqual(len(list(dest.iterdir())), 2 if complete else 0)
            with self.assertRaises(FileExistsError), measure.output(args, []):
                self.fail('duplicate was accepted')
            self.assertEqual((dest / (label + '.csv')).read_text(), 'test\n')


if __name__ == '__main__':
    unittest.main()
