import importlib.util
import pathlib
import unittest
from unittest.mock import patch
from types import SimpleNamespace

spec = importlib.util.spec_from_file_location('boot', pathlib.Path(__file__).with_name('boot-unlock.py'))
b = importlib.util.module_from_spec(spec)
spec.loader.exec_module(b)
CONFIG = {'volume_uuid': 'expected', 'mount_point': '/Volumes/VeneerData'}
READY = {'VolumeUUID': 'expected', 'Internal': False, 'FileVault': True, 'Locked': False,
         'MountPoint': '/Volumes/VeneerData', 'GlobalPermissionsEnabled': True, 'Writable': True,
         'DeviceIdentifier': 'disk9s1'}

class BootUnlock(unittest.TestCase):
    def test_ready_disk_does_not_read_key_or_modify(self):
        with patch.object(b, 'info', return_value=READY), patch.object(b, 'run') as run, patch.object(b, 'private_bytes') as key:
            b.ensure(CONFIG)
            run.assert_not_called(); key.assert_not_called()

    def test_wrong_identity_internal_unencrypted_rejected(self):
        for change in [{'VolumeUUID': 'other'}, {'Internal': True}, {'FileVault': False}]:
            with self.subTest(change=change), patch.object(b, 'info', return_value={**READY, **change}), patch.object(b, 'run') as run:
                with self.assertRaises(RuntimeError): b.ensure(CONFIG)
                run.assert_not_called()

    def test_unlock_key_only_via_stdin_and_recheck(self):
        with patch.object(b, 'info', side_effect=[{**READY, 'Locked': True, 'MountPoint': ''}, READY]), patch.object(b, 'private_bytes', return_value=b'test-key'), patch.object(b, 'run', return_value=SimpleNamespace(returncode=0)) as run:
            b.ensure(CONFIG)
            self.assertEqual(run.call_args.kwargs, {'input': b'test-key'})
            self.assertNotIn('test-key', str(run.call_args.args))

    def test_unlock_failure_does_not_mount_or_leak_output(self):
        with patch.object(b, 'info', return_value={**READY, 'Locked': True}), patch.object(b, 'private_bytes', return_value=b'test-key'), patch.object(b, 'run', return_value=SimpleNamespace(returncode=1, stderr=b'test-key')) as run:
            with self.assertRaisesRegex(RuntimeError, '^SSD unlock denied or failed$'): b.ensure(CONFIG)
            self.assertEqual(run.call_count, 1)

    def test_wrong_mount_or_permissions_fail(self):
        for change in [{'MountPoint': '/Volumes/Other'}, {'GlobalPermissionsEnabled': False}, {'Writable': False}]:
            with patch.object(b, 'info', return_value={**READY, **change}):
                with self.assertRaises(RuntimeError): b.ensure(CONFIG)

if __name__ == '__main__': unittest.main()
