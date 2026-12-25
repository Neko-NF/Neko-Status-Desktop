#requires -Version 7.4
# Download only the pinned, public archives into this hosted job. This script
# does not run any downloaded executable or installer and never requests UAC.
[CmdletBinding()]
param()

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
if (!$IsWindows -or ![Environment]::Is64BitProcess -or $env:GITHUB_ACTIONS -cne 'true' -or
    $env:RUNNER_ENVIRONMENT -cne 'github-hosted' -or $env:RUNNER_OS -cne 'Windows' -or
    $env:RUNNER_ARCH -cne 'X64' -or !$env:RUNNER_TEMP -or !$env:GITHUB_PATH) {
    throw 'Use a disposable GitHub-hosted Windows x64 runner under pwsh.'
}
$root = [IO.Path]::GetFullPath($env:RUNNER_TEMP).TrimEnd('\')
$pathFile = [IO.Path]::GetFullPath($env:GITHUB_PATH)
if ($root -notmatch '^[A-Za-z]:\\' -or $root -match '[;\r\n]' -or
    !$pathFile.StartsWith($root + '\',[StringComparison]::OrdinalIgnoreCase) -or
    ![IO.File]::Exists($pathFile) -or
    ([IO.File]::GetAttributes($pathFile) -band [IO.FileAttributes]::ReparsePoint)) {
    throw 'Expected the current job path file under RUNNER_TEMP.'
}

function Receive-NekoArchive([string]$Source, [string]$File, [long]$Bytes, [string]$Sha) {
    Invoke-WebRequest -Uri $Source -OutFile $File -MaximumRedirection 5 -TimeoutSec 60
    $actual = Get-Item -LiteralPath $File
    if ($actual.Length -ne $Bytes -or (Get-FileHash -LiteralPath $File -Algorithm SHA256).Hash -ne $Sha) {
        throw 'Unexpected archive size or SHA-256. Refusing to unpack.'
    }
}

$tools = Join-Path $root ('neko-nsis-' + [Guid]::NewGuid().ToString('N'))
$null = New-Item -ItemType Directory -Path $tools
$zip = Join-Path $tools 'nsis.zip'
$deb = Join-Path $tools 'nsis-common.deb'
$compiler = Join-Path $tools 'nsis-3.11'
$zipHash = 'c7d27f780ddb6cffb4730138cd1591e841f4b7edb155856901cdf5f214394fa1'
$debHash = '103a3284c1a5356efa0aba90fdfc391c3cde8e7df8726377cef0f98471584047'
$published = $false
try {
    Receive-NekoArchive 'https://github.com/tauri-apps/binary-releases/releases/download/nsis-3.11/nsis-3.11.zip' $zip 2361546 $zipHash
    Receive-NekoArchive 'https://deb.debian.org/debian/pool/main/n/nsis/nsis-common_3.11-1_all.deb' $deb 1168188 $debHash

    # NSIS 3.11's official ZIP has the compiler but only x86 stubs. Supply
    # the four matching x64 components from Debian. Python is also required
    # by build.py. Its ZIP/ar/tar readers never run archive instructions.
    $python = Get-Command python.exe -CommandType Application | Select-Object -First 1
    $extract = @'
import hashlib, io, sys, tarfile, zipfile
from pathlib import Path, PurePosixPath
from struct import unpack_from

zip_path, zip_hash, deb_path, deb_hash, folder = sys.argv[1:]
root = Path(folder)
root.mkdir()
components = {
    "Stubs/zlib-amd64-unicode": "38e725de9e06d4bd0d334ae0dff47dda128348a1967e16615244ed7ef916050d",
    "Stubs/zlib_solid-amd64-unicode": "be502b3c7d4147ccb102a830c5ac7b1b8853977b297f12bdfd0dd7ef6347b8b3",
    "Plugins/amd64-unicode/nsDialogs.dll": "3531cd473ecb438467b5eb36b4b603d7f6f7e6953a0acf956ecc290552ba0e1c",
    "Plugins/amd64-unicode/System.dll": "1c8cb4dcf998ea9311eb80ed13ce9c4bc9e8faf1aaf10e78d33fa04456bc52eb",
}

def require(ok):
    if not ok:
        raise ValueError("Unrecognized NSIS toolchain archive or component")

def archive(file, expected):
    data = Path(file).read_bytes()
    require(hashlib.sha256(data).hexdigest() == expected)
    return io.BytesIO(data)

def write(parts, data):
    output = root.joinpath(*parts)
    require(output.resolve().is_relative_to(root.resolve()))
    output.parent.mkdir(exist_ok=True, parents=True)
    with output.open("xb") as file:
        file.write(data)

with zipfile.ZipFile(archive(zip_path, zip_hash)) as source:
    require(len(source.infolist()) == 441 and source.testzip() is None)
    for item in source.infolist():
        parts = PurePosixPath(item.filename).parts
        require(parts and parts[0] == "nsis-3.11" and ".." not in parts
                and ":" not in item.filename and "\\" not in item.filename)
        if item.is_dir():
            continue
        name = "/".join(parts[1:])
        if parts[1] in {"Contrib", "Include", "Stubs", "Plugins"} or name in {
            "Bin/makensis.exe", "Bin/zlib1.dll", "COPYING", "nsisconf.nsh"
        }:
            write(parts[1:], source.read(item))

# Read just data.tar.xz from the Debian ar container. No maintainer scripts,
# absolute paths, links, directory trees or general tar extraction.
source = archive(deb_path, deb_hash)
require(source.read(8) == b"!<arch>\n")
payload = None
while header := source.read(60):
    require(len(header) == 60 and header[58:] == b"`\n")
    length = int(header[48:58])
    require(0 < length < 2_000_000)
    data = source.read(length)
    require(len(data) == length)
    source.read(length % 2)
    if header[:16].strip().rstrip(b"/") == b"data.tar.xz":
        require(payload is None)
        payload = io.BytesIO(data)
require(payload is not None)
with tarfile.open(fileobj=payload, mode="r:xz") as package:
    for name, digest in components.items():
        member = package.getmember("./usr/share/nsis/" + name)
        require(member.isfile() and 0 < member.size < 200_000)
        data = package.extractfile(member).read()
        require(hashlib.sha256(data).hexdigest() == digest and data[:2] == b"MZ")
        pe = unpack_from("<I", data, 60)[0]
        require(data[pe:pe + 6] == b"PE\0\0\x64\x86")
        write(PurePosixPath(name).parts, data)

for name in [*components, "Stubs/uninst", "Bin/makensis.exe", "Bin/zlib1.dll",
             "Include/MUI2.nsh", "Include/LogicLib.nsh", "Contrib/Modern UI 2/MUI2.nsh",
             "Contrib/Language files/SimpChinese.nlf", "Contrib/Language files/SimpChinese.nsh"]:
    file = root / name
    require(file.is_file() and not file.is_symlink() and file.stat().st_size > 0)
'@
    $extract | & $python.Source -I -B - $zip $zipHash $deb $debHash $compiler
    if ($LASTEXITCODE -ne 0) { throw 'Failed to prepare NSIS 3.11 x64 components.' }
    $bin = Join-Path $compiler 'Bin'
    $exe = Join-Path $bin 'makensis.exe'
    if ((Get-FileHash -LiteralPath $exe -Algorithm SHA256).Hash -ne '42850802704ecb11163f7e0329d35ee54bd288953200d4966e226d572848cfc5') {
        throw 'Unexpected NSIS compiler.'
    }
    [IO.File]::Delete($zip)
    [IO.File]::Delete($deb)
    [IO.File]::AppendAllText($pathFile, $bin + [Environment]::NewLine, [Text.UTF8Encoding]::new($false))
    $published = $true
    Write-Output 'NSIS 3.11 with verified x64 stubs is ready for subsequent job steps.'
} finally {
    if (!$published) { [IO.Directory]::Delete($tools,$true) }
}
