#!/usr/bin/env python3
"""Pack or audit one pinned Linux experiment without extracting untrusted files."""
import sys
sys.dont_write_bytecode = True

import argparse
from contextlib import contextmanager
from io import BytesIO
import os
from pathlib import Path
import stat
import zipfile

from evidence import Rejected, check, digest, manifest
from linux_summary import validate

MAX_ZIP = 1024 * 1024
MAX_JSON = 64 * 1024
MAX_CSV = 192 * 1024
DIRECTORY = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW


@contextmanager
def directory(path):
    # Resolve each component with openat. O_NOFOLLOW on a leaf alone would
    # permit a symlink in an intermediate directory to redirect a scan.
    parts = path.parts
    check('..' not in parts, 'parent-component')
    fd = os.open('/' if path.is_absolute() else '.', DIRECTORY)
    try:
        for name in parts[int(path.is_absolute()):]:
            child = os.open(name, DIRECTORY, dir_fd=fd)
            os.close(fd)
            fd = child
        yield fd
    finally:
        os.close(fd)


def stamp(info):
    return info.st_dev, info.st_ino, info.st_size, info.st_nlink, info.st_ctime_ns, info.st_mtime_ns


def read_member(folder, name, maximum):
    before = os.stat(name, dir_fd=folder, follow_symlinks=False)
    check(stat.S_ISREG(before.st_mode) and before.st_nlink == 1 and 0 < before.st_size <= maximum,
          'unsafe-file')
    fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=folder)
    with os.fdopen(fd, 'rb') as stream:
        check(stamp(os.fstat(fd)) == stamp(before), 'file-changed')
        data = stream.read(maximum + 1)
        check(len(data) == before.st_size and stamp(os.fstat(fd)) == stamp(before), 'file-changed')
        return data


def read_file(path, maximum=MAX_JSON):
    with directory(path.parent) as folder:
        return read_member(folder, path.name, maximum)


def collect(path, spec):
    with directory(path) as folder:
        before = stamp(os.fstat(folder))
        names = set(spec['samples'])
        check(set(os.listdir(folder)) == names, 'sample-set')
        samples = {name: read_member(folder, name, MAX_CSV if name.endswith('.csv') else MAX_JSON)
                   for name in sorted(names)}
        check(stamp(os.fstat(folder)) == before and set(os.listdir(folder)) == names, 'folder-changed')
    return samples


def compress(inputs):
    stream = BytesIO()
    with zipfile.ZipFile(stream, 'w', allowZip64=False) as archive:
        for name in sorted(inputs):
            entry = zipfile.ZipInfo(name, date_time=(1980, 1, 1, 0, 0, 0))
            entry.create_system = 3
            entry.external_attr = (stat.S_IFREG | 0o644) << 16
            archive.writestr(entry, inputs[name], compress_type=zipfile.ZIP_DEFLATED, compresslevel=9)
    result = stream.getvalue()
    check(len(result) <= MAX_ZIP, 'archive-size')
    return result


def members(pins, samples, report):
    return {'manifest.json': pins, 'summary.json': report,
            **{'samples/' + key: value for key, value in samples.items()}}


def inspect(blob, pins, spec):
    expected = {'manifest.json', 'summary.json', *('samples/' + name for name in spec['samples'])}
    with zipfile.ZipFile(BytesIO(blob)) as archive:
        entries = archive.infolist()
        check(len(entries) == len(expected) and {i.orig_filename for i in entries} == expected, 'archive-set')
        data = {}
        for entry in entries:
            cap = MAX_CSV if entry.filename.endswith('.csv') else MAX_JSON
            check(entry.filename == entry.orig_filename and entry.compress_type == zipfile.ZIP_DEFLATED
                  and stat.S_ISREG(entry.external_attr >> 16) and 0 < entry.file_size <= cap
                  and not entry.comment and not entry.extra and not entry.flag_bits, 'archive-header')
            data[entry.filename] = archive.read(entry)
    check(data['manifest.json'] == pins, 'archive-manifest')
    samples = {name: data['samples/' + name] for name in spec['samples']}
    validate(spec, samples, data['summary.json'])
    # CRC + a valid member list do not rule out leading, trailing or embedded
    # payloads. Reproduce every byte on this recorder's Python/zlib toolchain.
    check(compress(data) == blob, 'noncanonical-archive')


def save(target, filename, blob):
    # Only an entirely new private output directory may receive artifacts.
    with directory(target.parent) as parent:
        check(target.name not in ('', '.', '..'), 'output-name')
        os.mkdir(target.name, mode=0o700, dir_fd=parent)
        out = os.open(target.name, DIRECTORY, dir_fd=parent)
        try:
            checksum = (digest(blob) + '  ' + filename + '\n').encode('ascii')
            for name, payload in [(filename, blob), (filename + '.sha256', checksum)]:
                fd = os.open(name, os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_WRONLY, 0o600, dir_fd=out)
                with os.fdopen(fd, 'wb') as stream:
                    stream.write(payload)
                    stream.flush()
                    os.fsync(fd)
                check(read_member(out, name, MAX_ZIP) == payload, 'output-mismatch')
        finally:
            os.close(out)


class Arguments(argparse.ArgumentParser):
    def error(self, message):
        raise Rejected('usage')


def run(argv):
    parser = Arguments(prog='archive.py', allow_abbrev=False)
    sub = parser.add_subparsers(dest='command', required=True)
    pack = sub.add_parser('pack', allow_abbrev=False, help='check and package a complete Linux series')
    verify = sub.add_parser('verify', allow_abbrev=False, help='audit an archive in memory')
    for cmd in (pack, verify):
        cmd.add_argument('--manifest', type=Path, required=True)
    pack.add_argument('--samples', type=Path, required=True)
    pack.add_argument('--summary', type=Path, required=True)
    pack.add_argument('--output', type=Path, required=True, help='new directory outside the samples')
    verify.add_argument('--archive', type=Path, required=True)
    args = parser.parse_args(argv)
    pins = read_file(args.manifest)
    spec = manifest(pins)
    if args.command == 'pack':
        target = Path(os.path.abspath(args.output))
        check(not target.is_relative_to(os.path.abspath(args.samples)), 'output-in-samples')
        samples = collect(args.samples, spec)
        report = read_file(args.summary)
        validate(spec, samples, report)
        blob = compress(members(pins, samples, report))
    else:
        blob = read_file(args.archive, MAX_ZIP)
    inspect(blob, pins, spec)
    name = 'linux-' + spec['variant'] + '.zip'
    if args.command == 'pack':
        save(args.output, name, blob)
    print(f'{name} bytes={len(blob)} sha256={digest(blob)} integrity=verified verdict=not-assessed')


def main(argv):
    try:
        run(argv)
        return 0
    except Rejected as exc:
        reason = str(exc)
    except Exception:
        # Some malformed ZIPs fail inside a codec or a binary struct reader.
        # Keep this catch at the CLI boundary. Library callers (including the
        # conformance tests) still see the exact failure.
        reason = 'unsafe-or-invalid-input-output'
    # No exception messages, paths, command values or source content in logs.
    print('ARCHIVE_REJECTED ' + reason, file=sys.stderr)
    return 1


if __name__ == '__main__':
    raise SystemExit(main(sys.argv[1:]))
