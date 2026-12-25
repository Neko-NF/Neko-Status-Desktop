#!/usr/bin/env python3
"""Reassemble the reference Linux directory from local, locked dependencies."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess as sp
import tarfile
import tempfile

ROOT = Path(__file__).resolve().parents[3]
BASELINE = '83349259253ccdaaab290e7cbca887b918c30f71'


def prepare(target, agent, modules):
    if os.uname().machine != 'x86_64':
        raise RuntimeError('the reference directory is built for x86-64')
    if not agent.is_file() or agent.name != 'NekoPresenceAgent.exe':
        raise RuntimeError('provide the packaged reference agent')
    target.mkdir(mode=0o700, parents=True, exist_ok=False)
    with tempfile.TemporaryDirectory() as work:
        archive = Path(work) / 'source.tar'
        sp.run(['git', 'archive', '--format=tar', '-o', archive, BASELINE, 'package.json',
                'package-lock.json', 'assets', 'src', 'build'], cwd=ROOT, check=True)
        with tarfile.open(archive) as source:
            source.extractall(target, filter='data')
        lock = json.loads((target / 'package-lock.json').read_bytes())['packages']
        installed = json.loads((modules / '.package-lock.json').read_bytes())['packages']
        tools = ['node_modules/electron', 'node_modules/electron-builder']
        for name, entry in lock.items():
            if not name or (entry.get('dev') and name not in tools):
                continue
            src = modules / name.removeprefix('node_modules/')
            if (installed[name]['integrity'] != entry['integrity'] or
                    json.loads((src / 'package.json').read_bytes())['version'] != entry['version']):
                raise RuntimeError('reference dependency mismatch: ' + name)
            if name not in tools and name.count('node_modules/') == 1:
                # Nested production dependencies ship with their parent.
                shutil.copytree(src, target / name)
        (target / 'build/native').mkdir()
        shutil.copy2(agent, target / 'build/native' / agent.name)
        print('Packaged reference agent SHA-256', hashlib.sha256(agent.read_bytes()).hexdigest(), flush=True)
        env = dict(PATH=os.environ['PATH'], HOME=work, TMPDIR=work, LANG='C.UTF-8', npm_config_offline='true')
        if 'LD_LIBRARY_PATH' in os.environ:
            env['LD_LIBRARY_PATH'] = os.environ['LD_LIBRARY_PATH']
        electron = lock['node_modules/electron']['version']
        sp.run(['unshare', '--user', '--map-current-user', '--net', '--',
                modules / '.bin/electron-builder', '--linux', 'dir', '--x64',
                '--config.electronVersion=' + electron,
                '--config.electronDist=' + str(modules / 'electron/dist'),
                '--config.npmRebuild=false', '--publish', 'never'], cwd=target, env=env, check=True)
    program = target / 'dist/linux-unpacked/neko-status-desktop'
    if not os.access(program, os.X_OK):
        raise RuntimeError('missing unpacked executable')
    print('Linux reference directory ready', flush=True)


if __name__ == '__main__':
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('destination', type=Path, help='must not already exist')
    parser.add_argument('--agent', type=Path, required=True, help='original Windows package resource')
    parser.add_argument('--modules', type=Path, default=ROOT / 'node_modules')
    args = parser.parse_args()
    prepare(args.destination.resolve(), args.agent.resolve(strict=True), args.modules.resolve(strict=True))
