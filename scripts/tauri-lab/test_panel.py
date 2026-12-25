"""Check successive SNI owners using only mock D-Bus and process identities."""
from pathlib import Path
from unittest.mock import Mock, patch
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parent))
from panel import RestartWatcher


class RestartTests(unittest.TestCase):
    def register(self, watcher, sender, previous_name=False, previous_process=False, expected_binary=True):
        request, reply = Mock(), Mock()
        request.unpack.return_value = ("/Item",)

        def bus(method, signature, who):
            self.assertEqual(signature, "(s)")
            if method == "NameHasOwner":
                self.assertEqual(who, ":1.1")
                return previous_name
            self.assertEqual((method, who), ("GetConnectionUnixProcessID", sender))
            return 42 if sender == ":1.1" else 43

        with (patch.object(watcher, "bus", side_effect=bus),
              patch.object(Path, "exists", return_value=previous_process),
              patch.object(Path, "samefile", side_effect=[expected_binary, False])):
            watcher.register(None, sender, None, None, "RegisterStatusNotifierItem", request, reply)
        return reply

    def setUp(self):
        self.watcher = RestartWatcher(Mock(), Path("/app/NekoNextTauri"))
        self.watcher.name = True
        self.register(self.watcher, ":1.1").return_value.assert_called_once()

    def test_repeated_registration_is_not_a_new_start(self):
        self.register(self.watcher, ":1.1").return_value.assert_called_once()
        self.assertEqual(self.watcher.registrations, 1)

    def test_genuine_restart_replaces_departed_owner(self):
        self.register(self.watcher, ":1.2").return_value.assert_called_once()
        self.assertFalse(self.watcher.error)
        self.assertEqual(self.watcher.registrations, 2)
        self.assertEqual(self.watcher.owner_process, Path("/proc/43"))

    def test_active_name_prevents_replacement(self):
        reply = self.register(self.watcher, ":1.2", previous_name=True)
        reply.return_dbus_error.assert_called_once()
        self.assertEqual(self.watcher.registrations, 1)

    def test_active_process_prevents_replacement_even_after_bus_disconnect(self):
        reply = self.register(self.watcher, ":1.2", previous_process=True)
        reply.return_dbus_error.assert_called_once()
        self.assertEqual(self.watcher.registrations, 1)

    def test_new_owner_must_still_pass_the_executable_check(self):
        reply = self.register(self.watcher, ":1.2", expected_binary=False)
        reply.return_dbus_error.assert_called_once()
        self.assertTrue(self.watcher.error)
        self.assertEqual(self.watcher.registrations, 1)


if __name__ == "__main__":
    unittest.main()
