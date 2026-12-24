#!/usr/bin/python3
"""Run one SNI stage. Only completed, independently checked stages become uploadable."""
from pathlib import Path
import argparse
import json
import os
import shutil
import subprocess as sp
import sys
import tempfile

sys.path.insert(0, str(Path(__file__).resolve().parent))
from audit import (FORMAL, HERE, PHASES, ROOT, SNI, check_identity, digest, evaluate, label,
                   require, roster, verify)


def identity(name, exe):
    package = exe.parent
    require(exe.is_file() and not any(p.is_symlink() for p in package.rglob('*')), 'unclean package')
    if name == 'native':
        runtime = sp.check_output(['rustc', '+stable', '--version'], text=True).split()[1]
        asar = None
    else:
        runtime = json.loads((ROOT / 'node_modules/electron/package.json').read_bytes())['version']
        asar = digest(package / 'resources/app.asar')
    return dict(runtime=runtime, executableDigest=digest(exe), executableBytes=exe.stat().st_size,
                packageBytes=sum(p.stat().st_size for p in package.rglob('*') if p.is_file()),
                asarDigest=asar)


def run_phase(lab, phase, revision):
    executables = {'native': lab / 'native/NekoNextNative',
                   'electron': ROOT / 'dist/bench-release/linux-unpacked/neko-next'}
    builds = {k: identity(k, exe) for k, exe in executables.items()}
    check_identity(builds)
    packages = digest(lab / 'packages.sha256')
    target = lab / 'verified' / phase
    target.parent.mkdir(exist_ok=True)
    require(not target.exists(), 'stage already completed')
    with tempfile.TemporaryDirectory(dir=lab) as folder:
        bundle = Path(folder) / phase
        samples = bundle / 'samples'
        samples.mkdir(parents=True)
        if phase == 'complete':
            # Reuse only independently accepted phases, never retry or impute a run.
            for part in FORMAL:
                previous = target.parent / part
                verify(previous, part, revision, (lab / (part + '.sha256')).read_text())
                for path in (previous / 'samples').iterdir():
                    require(not (samples / path.name).exists(), 'duplicate run')
                    shutil.copyfile(path, samples / path.name)
        else:
            for case in roster(phase):
                name, group, scenario, number = case
                print('Running', label(case), flush=True)
                sp.run([sys.executable, '-IB', SNI / 'measure.py', name, executables[name], samples,
                        '--ubuntu-kit', lab / 'kit', '--revision', revision, '--runtime', builds[name]['runtime'],
                        '--scenario', scenario, '--group', group, '--round', str(number), '--period', '5'],
                       check=True)
        manifest, report = evaluate(samples, phase, revision, builds, packages)
        (bundle / 'manifest.json').write_bytes(manifest)
        (bundle / 'summary.json').write_bytes(report)
        sha = digest(bundle / 'manifest.json')
        verify(bundle, phase, revision, sha)
        bundle.rename(target)
        (lab / (phase + '.sha256')).write_text(sha)
        print('Verified SNI stage', phase, 'manifest SHA-256', sha, flush=True)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('phase', choices=(*PHASES, 'complete'))
    stage = parser.parse_args().phase
    os.umask(0o077)
    require(os.getuid() != 0 and os.environ.get('NEKO_LAB_RUNNER') == 'github-hosted'
            and os.environ.get('GITHUB_REF') == 'refs/heads/rewrite-v2-lab', 'unexpected runner')
    plan = (HERE / 'plan.txt').read_bytes()
    require(plan == b'full\n' or (stage == 'probe' and plan == b'probe\n'), 'unexpected plan')
    run_phase(Path(os.environ['RUNNER_TEMP']).resolve() / 'neko-lab', stage, os.environ['GITHUB_SHA'])
