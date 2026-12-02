#!/usr/bin/python3
"""Root launchd helper: unlock one configured external APFS volume, then exit.

Never runs app code, reads user-owned configuration, changes permissions on data,
creates a replacement mountpoint, or disables encryption. Retry is launchd-paced.
"""
import json
import os
import pathlib
import plistlib
import stat
import subprocess

ROOT = pathlib.Path('/Library/PrivilegedHelperTools/com.veneer.volume-unlock')


def private_bytes(path):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    with os.fdopen(fd, 'rb') as stream:
        meta = os.fstat(stream.fileno())
        if not stat.S_ISREG(meta.st_mode) or meta.st_uid != 0 or stat.S_IMODE(meta.st_mode) & 0o077:
            raise RuntimeError('Unsafe helper configuration permissions')
        return stream.read()


def run(args, **kwargs):
    return subprocess.run(['/usr/sbin/diskutil', *args], capture_output=True, timeout=30, **kwargs)


def info(identifier):
    result = run(['info', '-plist', identifier])
    if result.returncode:
        raise RuntimeError('Registered SSD is unavailable')
    return plistlib.loads(result.stdout)


def validate(disk, expected):
    if disk.get('VolumeUUID') != expected or disk.get('Internal') is not False or not disk.get('FileVault'):
        raise RuntimeError('SSD identity or encryption check failed')


def ensure(config):
    expected = config['volume_uuid']
    disk = info(expected)
    validate(disk, expected)
    if disk.get('Locked'):
        result = run(['apfs', 'unlockVolume', disk['DeviceIdentifier'], '-user', 'disk', '-stdinpassphrase'],
                     input=private_bytes(ROOT / 'recovery.key'))
        if result.returncode:
            # Never include subprocess output, which can contain sensitive data.
            raise RuntimeError('SSD unlock denied or failed')
        disk = info(expected)
        validate(disk, expected)
    if not disk.get('MountPoint'):
        if run(['mount', disk['DeviceIdentifier']]).returncode:
            raise RuntimeError('SSD mount failed')
        disk = info(expected)
        validate(disk, expected)
    if disk.get('Locked') or disk.get('MountPoint') != config['mount_point'] or not disk.get('GlobalPermissionsEnabled') or not disk.get('Writable'):
        raise RuntimeError('SSD mount or ownership verification failed')


if __name__ == '__main__':
    try:
        if os.geteuid() != 0:
            raise RuntimeError('System helper requires root')
        ensure(json.loads(private_bytes(ROOT / 'volume.json')))
        print('Registered encrypted SSD is ready.', flush=True)
    except Exception as error:
        print(type(error).__name__ + ': SSD startup check failed.', flush=True)
        raise SystemExit(1)
