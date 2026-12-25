#requires -Version 7.4
# Black-box checks for unsigned artifacts built in this disposable GitHub job.
# Run only on clean hosted images. No override or machine registration.
# Only the verified Native app may opt in to startup, just before uninstall.
[CmdletBinding()]
param(
    [Parameter(Mandatory)][ValidateSet('Native','Tauri')][string]$Runtime,
    [string]$Directory = 'dist/desktop-package'
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
if (!$IsWindows -or ![Environment]::Is64BitProcess -or $env:GITHUB_ACTIONS -cne 'true' -or
    $env:RUNNER_ENVIRONMENT -cne 'github-hosted' -or $env:RUNNER_OS -cne 'Windows' -or
    $env:RUNNER_ARCH -cne 'X64' -or !$env:RUNNER_TEMP -or !$env:GITHUB_WORKSPACE) {
    throw 'Use a fresh GitHub-hosted Windows x64 runner under pwsh. Do not run on a workstation.'
}

function Assert-NekoCondition([bool]$Passed, [string]$Rule) {
    if (!$Passed) { throw "Package check failed ($Rule)" }
}

function Assert-NekoLocalPath([string]$Path) {
    Assert-NekoCondition ($Path -match '^[A-Za-z]:\\' -and [IO.Path]::IsPathFullyQualified($Path)) 'local path'
    $drive = [IO.DriveInfo]::new([IO.Path]::GetPathRoot($Path))
    Assert-NekoCondition ($drive.DriveType -eq [IO.DriveType]::Fixed) 'local fixed drive'
    $entry = [IO.DirectoryInfo]::new($Path)
    while ($null -ne $entry) {
        if ($entry.Exists) {
            Assert-NekoCondition (($entry.Attributes -band [IO.FileAttributes]::ReparsePoint) -eq 0) 'redirected path'
        }
        $entry = $entry.Parent
    }
}

function Get-NekoHash([string]$Path) {
    $file = Get-Item -Force -LiteralPath $Path
    Assert-NekoCondition (!$file.PSIsContainer -and $file.Length -gt 0 -and
        ($file.Attributes -band [IO.FileAttributes]::ReparsePoint) -eq 0) 'ordinary package member'
    return (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant()
}

function Assert-NekoUnsigned([string]$Path, [string]$Version) {
    # Read the PE header without loading the candidate. Require a missing
    # certificate table as well as Windows reporting the file as unsigned.
    $inputFile = [IO.BinaryReader]::new([IO.File]::OpenRead($Path))
    try {
        $bytes = $inputFile.BaseStream
        Assert-NekoCondition ($bytes.Length -le 512MB -and $inputFile.ReadUInt16() -eq 0x5a4d) 'DOS header'
        $bytes.Position = 60
        $pe = $inputFile.ReadUInt32()
        $bytes.Position = $pe
        Assert-NekoCondition ($inputFile.ReadUInt32() -eq 0x4550 -and $inputFile.ReadUInt16() -eq 0x8664) 'x64 PE'
        $bytes.Position = $pe + 22
        Assert-NekoCondition (($inputFile.ReadUInt16() -band 0x2002) -eq 2) 'non-DLL executable'
        $bytes.Position = $pe + 24
        Assert-NekoCondition ($inputFile.ReadUInt16() -eq 0x20b) 'PE32+'
        $bytes.Position = $pe + 40
        Assert-NekoCondition ($inputFile.ReadUInt32() -ne 0) 'entry point'
        $bytes.Position = $pe + 24 + 108
        Assert-NekoCondition ($inputFile.ReadUInt32() -ge 5) 'directory count'
        $bytes.Position = $pe + 24 + 112 + 4 * 8
        Assert-NekoCondition ($inputFile.ReadUInt64() -eq 0) 'no embedded signature'
    } finally { $inputFile.Dispose() }
    $metadata = [Diagnostics.FileVersionInfo]::GetVersionInfo($Path)
    Assert-NekoCondition ($metadata.ProductName -ceq $product -and $metadata.ProductVersion -ceq $Version) 'product resource'
    $signature = Get-AuthenticodeSignature -LiteralPath $Path
    Assert-NekoCondition ($signature.Status -eq 'NotSigned' -and $null -eq $signature.SignerCertificate) 'unsigned boundary'
}

function Read-NekoPackage([string]$Folder, [string]$Version, [bool]$Fixture) {
    $label = "NekoNext-$Runtime-$Version-win-x64"
    $setup = Join-Path $Folder "$label.exe"
    $portable = Join-Path $Folder "$label.zip"
    $report = Get-Content -LiteralPath (Join-Path $Folder "$label.json") -Raw | ConvertFrom-Json -AsHashtable
    Assert-NekoCondition ($report.product -ceq $product -and $report.version -ceq $Version -and
        $report.target -ceq 'x86_64-pc-windows-msvc' -and $report.signedByPackager -is [bool] -and
        !$report.signedByPackager -and $report.sha256.Count -eq 2) 'MSVC package identity'
    if ($Fixture) {
        Assert-NekoCondition ($report.inventory.synthetic -eq $true) 'synthetic old package'
    } else {
        Assert-NekoCondition ($report.inventory.crates -gt 0 -and $report.inventory.texts -gt 0 -and
            $report.inventory.metadataOnly.Count -eq 0) 'third-party inventory'
    }
    $lines = [IO.File]::ReadAllLines((Join-Path $Folder "$label.sha256"))
    Assert-NekoCondition ($lines.Count -eq 2) 'two checksums'
    foreach ($suffix in @('exe','zip')) {
        $name = "$label.$suffix"
        $sum = Get-NekoHash (Join-Path $Folder $name)
        Assert-NekoCondition ($sum -ceq $report.sha256[$name] -and $lines -ccontains "$sum  $name") 'artifact digest'
    }
    Assert-NekoUnsigned $setup $Version
    # Do not extract or load archive entries. Hash only the precise flat
    # allowlist, then compare the installed application with its ZIP copy.
    $archive = [IO.Compression.ZipFile]::OpenRead($portable)
    $hashes = @{}
    try {
        Assert-NekoCondition ($archive.Entries.Count -eq $members.Count) 'entry count'
        foreach ($item in $archive.Entries) {
            $name = $item.FullName
            Assert-NekoCondition ($members -ccontains $name -and !$hashes.ContainsKey($name) -and
                $item.Length -gt 0 -and $item.Length -le 512MB) 'unique flat ZIP member'
            $stream = $item.Open()
            try { $hashes[$name] = [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($stream)).ToLowerInvariant() }
            finally { $stream.Dispose() }
        }
    } finally { $archive.Dispose() }
    Assert-NekoCondition ($hashes[$exe] -ceq $report.binarySha256) 'portable executable'
    Assert-NekoCondition ($hashes['LICENSE.txt'] -ceq (Get-NekoHash (Join-Path $PSScriptRoot 'LICENSE.txt'))) 'license'
    if (!$Fixture -and $Runtime -eq 'Native') {
        $license = Join-Path $workspace 'native/desktop/window/assets/FONT-LICENSE.txt'
        Assert-NekoCondition ($hashes['FONT-LICENSE.txt'] -ceq (Get-NekoHash $license)) 'embedded font license'
    }
    return @{ Path = $setup; Version = $Version; Members = $hashes; Digest = $report.sha256["$label.exe"] }
}

function Start-NekoSetup([string]$File, [string]$Digest, [int]$Expected) {
    Assert-NekoCondition ((Get-NekoHash $File) -ceq $Digest) 'unchanged handoff file'
    $start = [Diagnostics.ProcessStartInfo]::new()
    $start.FileName = $File
    $start.UseShellExecute = $false
    $start.WorkingDirectory = $scratch
    $start.Environment['TEMP'] = $scratch
    $start.Environment['TMP'] = $scratch
    $start.ArgumentList.Add('/S')
    $process = [Diagnostics.Process]::Start($start)
    try {
        if (!$process.WaitForExit(90000)) {
            $process.Kill($true)
            throw 'Installer timed out'
        }
        Assert-NekoCondition ($process.ExitCode -eq $Expected) "installer status $($process.ExitCode), expected $Expected"
    } finally { $process.Dispose() }
}

function Assert-NekoNoStartup {
    $run = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Software\Microsoft\Windows\CurrentVersion\Run')
    if ($null -ne $run) {
        try {
            $raw = $run.GetValue('NekoNextRust',$null,[Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
            Assert-NekoCondition ($null -eq $raw) 'unexpected login item'
        } finally { $run.Dispose() }
    }
    $running = Get-Process -Name 'NekoNextNative','NekoNextTauri' -ErrorAction SilentlyContinue
    Assert-NekoCondition ($null -eq $running) 'desktop must not be running'
}

function Assert-NekoRegistration([string]$Version) {
    $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($record)
    if (!$Version) {
        if ($null -ne $key) { $key.Dispose(); throw 'Unexpected uninstall registration' }
        return
    }
    Assert-NekoCondition ($null -ne $key) 'missing uninstall registration'
    $values = @{
        DisplayName = $product; DisplayVersion = $Version; Publisher = 'NF Team'
        InstallLocation = $install; DisplayIcon = $application
        UninstallString = '"{0}"' -f $remover; QuietUninstallString = '"{0}" /S' -f $remover
        NoModify = 1; NoRepair = 1
    }
    try {
        Assert-NekoCondition ($key.SubKeyCount -eq 0 -and $key.ValueCount -eq $values.Count) 'registration shape'
        foreach ($name in $values.Keys) {
            $kind = if ($values[$name] -is [int]) { 'DWord' } else { 'String' }
            Assert-NekoCondition ($key.GetValueKind($name).ToString() -eq $kind -and
                $key.GetValue($name) -ceq $values[$name]) "uninstall value $name"
        }
    } finally { $key.Dispose() }
}

function Assert-NekoProfiles {
    foreach ($file in $profiles) {
        Assert-NekoCondition ([IO.File]::ReadAllText($file) -ceq $canary) 'profile preservation'
    }
    Assert-NekoNoStartup
    Assert-NekoCondition (!(Test-Path -LiteralPath $previous) -and !(Test-Path -LiteralPath $pending) -and
        !(Test-Path -LiteralPath $transaction) -and !(Test-Path -LiteralPath $stagedShortcut)) 'no transaction residue'
}

function Assert-NekoInstalled([hashtable]$Package) {
    Assert-NekoLocalPath $install
    Assert-NekoProfiles
    Assert-NekoRegistration $Package.Version
    Assert-NekoUnsigned $application $Package.Version
    $lines = [IO.File]::ReadAllLines($receipt)
    $names = $members + @('Uninstall.exe','.menu.lnk')
    Assert-NekoCondition ($lines.Count -eq $names.Count + 3 -and $lines[0] -ceq 'neko-package-v1' -and
        $lines[1] -ceq $stem -and $lines[2] -ceq $Package.Version) 'receipt identity'
    for ($i = 0; $i -lt $names.Count; $i++) {
        $name = $names[$i]
        $hash = Get-NekoHash (Join-Path $install $name)
        Assert-NekoCondition ($hash -ceq $lines[$i + 3]) 'receipt member'
        if ($i -lt $members.Count) {
            Assert-NekoCondition ($hash -ceq $Package.Members[$name]) 'ZIP and installed member match'
        }
    }
    Assert-NekoCondition ((Get-NekoHash $shortcut) -ceq $lines[-1]) 'exact Start menu entry'
}

function Assert-NekoUpdateLayout {
    # Run only the ignored layout test. It never creates an update plan
    # or invokes the trust provider. Keep its inputs local to
    # the child process and require an explicit marker even on exit code 0.
    $cargo = Get-Command cargo.exe -CommandType Application | Select-Object -First 1
    $probe = [Diagnostics.ProcessStartInfo]::new($cargo.Source)
    $probe.WorkingDirectory = Join-Path $workspace 'native/desktop'
    $probe.UseShellExecute = $false
    $probe.RedirectStandardOutput = $true
    foreach ($arg in @('test','--frozen','-p','neko-core','--lib','--','--ignored',
        '--exact','update::installation::tests::read_only_hosted_package','--show-output')) {
        $probe.ArgumentList.Add($arg)
    }
    $probe.Environment['NEKO_TEST_PACKAGE_RUNTIME'] = $Runtime
    $probe.Environment['NEKO_TEST_PACKAGE_SHA256'] = $expected
    $probe.Environment['NEKO_TEST_PACKAGE_APP'] = $application
    $probe.Environment['NEKO_TEST_PACKAGE_SCRATCH'] = $scratch
    $worker = [Diagnostics.Process]::Start($probe)
    try {
        $output = $worker.StandardOutput.ReadToEndAsync()
        if (!$worker.WaitForExit(300000)) {
            $worker.Kill($true)
            throw 'Read-only package layout test timed out'
        }
        $lines = $output.GetAwaiter().GetResult() -split '\r?\n'
        Assert-NekoCondition ($worker.ExitCode -eq 0 -and
            $lines -ccontains "Verified hosted package layout for $Runtime") 'installed and portable update boundary'
    } finally { $worker.Dispose() }
}

function Test-NekoBlockedUpgrade([string]$LockedFile, [int]$Expected) {
    $original = Get-NekoHash $receipt
    $lock = [IO.File]::Open($LockedFile, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read)
    try { Start-NekoSetup $candidate.Path $candidate.Digest $Expected }
    finally { $lock.Dispose() }
    Assert-NekoInstalled $old
    Assert-NekoCondition ((Get-NekoHash $receipt) -ceq $original) 'unchanged old receipt'
}

$Runtime = if ($Runtime -eq 'Native') { 'Native' } else { 'Tauri' }
$workspace = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '../..'))
$folder = [IO.Path]::GetFullPath($Directory, $workspace)
$actionsRoot = [IO.Path]::GetFullPath($env:GITHUB_WORKSPACE).TrimEnd('\')
Assert-NekoCondition ($workspace.TrimEnd('\').Equals($actionsRoot,[StringComparison]::OrdinalIgnoreCase) -and
    $folder.StartsWith($actionsRoot + '\',[StringComparison]::OrdinalIgnoreCase)) 'job workspace'
$version = (Get-Content -LiteralPath (Join-Path $workspace 'client/version.json') -Raw | ConvertFrom-Json).version
Assert-NekoCondition ($version -cmatch '^[0-9]{1,5}\.[0-9]{1,5}\.[0-9]{1,5}(?:-(?:alpha|beta|nightly)\.[1-9][0-9]{0,7})?\z' -and
    $version -notlike '0.0.0*') 'current version above the old fixture'
$product = "Neko Next $Runtime"
$stem = "NekoNext$Runtime"
$exe = "$stem.exe"
$members = @($exe,'LICENSE.txt','THIRD-PARTY-NOTICES.txt','README.txt')
if ($Runtime -eq 'Native') { $members += 'FONT-LICENSE.txt' }
$programs = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'Programs'
$install = Join-Path $programs $product
$previous = Join-Path $programs ".$stem-previous"
$pending = Join-Path $programs ".$stem-pending"
$transaction = Join-Path $programs ".$stem-transaction"
$shortcut = Join-Path ([Environment]::GetFolderPath('Programs','DoNotVerify')) "$product.lnk"
$stagedShortcut = Join-Path ([IO.Path]::GetDirectoryName($shortcut)) ".$stem-menu.tmp"
$application = Join-Path $install $exe
$remover = Join-Path $install 'Uninstall.exe'
$receipt = Join-Path $install '.neko-package'
$record = "Software\Microsoft\Windows\CurrentVersion\Uninstall\$stem"
$roaming = [Environment]::GetFolderPath('ApplicationData')
$profiles = @(
    (Join-Path $roaming 'Neko Next Rust/profile.v1.json')
    (Join-Path $roaming 'neko-status-desktop/neko-config.json')
)
$canary = '{"fixture":"' + [Guid]::NewGuid().ToString('N') + '"}'
$scratch = Join-Path $env:RUNNER_TEMP ('neko 打包验证 ' + [Guid]::NewGuid().ToString('N'))
$fixture = Join-Path $scratch 'old'

# Refuse to inspect or clean an existing install, profile or login entry.
Assert-NekoNoStartup
Assert-NekoRegistration ''
foreach ($path in @($folder,$env:RUNNER_TEMP,$programs,$roaming,[IO.Path]::GetDirectoryName($shortcut))) {
    Assert-NekoLocalPath $path
}
$profileFolders = @($profiles | ForEach-Object { [IO.Path]::GetDirectoryName($_) })
foreach ($path in @($scratch,$install,$previous,$pending,$transaction,$shortcut,$stagedShortcut) + $profileFolders) {
    Assert-NekoCondition (!(Test-Path -LiteralPath $path)) 'runner must be clean'
}
$candidate = Read-NekoPackage $folder $version $false
$null = New-Item -ItemType Directory -Path $scratch
try {
    # Only the old-version test EXE is a synthetic build. Never run that
    # fixture. Validate both copies against this job's real release build.
    $buildFolder = if ($Runtime -eq 'Native') { 'native/desktop' } else { 'native/desktop/tauri' }
    $expected = Get-NekoHash (Join-Path $workspace "$buildFolder/target/release/$exe")
    Assert-NekoCondition ($candidate.Members[$exe] -ceq $expected) 'original release executable'
    $python = Get-Command python.exe -CommandType Application | Select-Object -First 1
    & $python.Source -B (Join-Path $PSScriptRoot 'fixtures.py') --runtime ($Runtime.ToLowerInvariant()) --out $fixture
    Assert-NekoCondition ($LASTEXITCODE -eq 0) 'MSVC old fixture build'
    $old = Read-NekoPackage $fixture '0.0.0-alpha.1' $true
    foreach ($file in $profiles) {
        $null = New-Item -ItemType Directory -Path ([IO.Path]::GetDirectoryName($file))
        [IO.File]::WriteAllText($file, $canary)
    }

    Start-NekoSetup $old.Path $old.Digest 0
    Assert-NekoInstalled $old
    Test-NekoBlockedUpgrade $application 10
    # A read-only shared handle lets preflight hash the shortcut but holds up
    # its later replacement. This exercises rollback after the directory swap.
    Test-NekoBlockedUpgrade $shortcut 13
    foreach ($step in @($candidate,$candidate,$old,$candidate)) {
        Start-NekoSetup $step.Path $step.Digest 0
        Assert-NekoInstalled $step
    }

    # Both copies run this job's application with fresh synthetic inputs.
    # The local machine profile canaries must remain unchanged.
    $portable = Join-Path $scratch '便携 版'
    $zip = Join-Path $folder "NekoNext-$Runtime-$version-win-x64.zip"
    $zipHash = Get-NekoHash $zip
    $confirmed = Read-NekoPackage $folder $version $false
    Assert-NekoCondition ($confirmed.Members[$exe] -ceq $expected -and
        (Get-NekoHash $zip) -ceq $zipHash) 'portable before extraction'
    [IO.Compression.ZipFile]::ExtractToDirectory($zip, $portable)
    foreach ($copy in @((Join-Path $portable $exe),$application)) {
        Assert-NekoCondition ((Get-NekoHash $copy) -ceq $expected) 'verified application copy'
        & pwsh -NoProfile -NonInteractive -File (Join-Path $workspace 'scripts/native/window-smoke.ps1') -Runtime $Runtime -Binary $copy -Isolated
        Assert-NekoCondition ($LASTEXITCODE -eq 0) 'window lifecycle for packaged copy'
        Assert-NekoInstalled $candidate
    }

    # Both copies have exited and must still be byte-identical. Check before
    # adding the unrelated file that intentionally invalidates the layout.
    Assert-NekoUpdateLayout
    Assert-NekoInstalled $candidate

    $extra = Join-Path $install 'fixture.keep'
    Assert-NekoCondition (!(Test-Path -LiteralPath $extra)) 'unused canary path'
    [IO.File]::WriteAllText($extra,$canary)
    $uninstallerHash = [IO.File]::ReadAllLines($receipt)[-2]
    $loginChecks = @()
    if ($Runtime -eq 'Native') {
        # All preceding installation, upgrade and window checks still require
        # an absent login item. Bound even an unresponsive UIA call.
        Assert-NekoInstalled $candidate
        $probe = [Diagnostics.ProcessStartInfo]::new((Join-Path $PSHOME 'pwsh.exe'))
        $probe.UseShellExecute = $false
        foreach ($arg in @('-NoProfile','-NonInteractive','-MTA','-File',
            (Join-Path $PSScriptRoot 'verify-startup.ps1'),'-ExpectedDigest',$expected)) {
            $probe.ArgumentList.Add($arg)
        }
        $worker = [Diagnostics.Process]::Start($probe)
        try {
            if (!$worker.WaitForExit(150000)) {
                $worker.Kill($true)
                throw 'Native startup verification timed out'
            }
            Assert-NekoCondition ($worker.ExitCode -eq 0) 'installed startup and reactivation'
        } finally { $worker.Dispose() }
        # The helper leaves exactly the verified application's REG_SZ in
        # place. Assert-NekoProfiles below must observe its removal by NSIS.
        $loginChecks = @('startup-toggle','background-entry','startup-off','uninstall-startup')
    }
    Start-NekoSetup $remover $uninstallerHash 0
    # NSIS may hand off to a temporary child before the first process exits.
    $timer = [Diagnostics.Stopwatch]::StartNew()
    while ((Test-Path -LiteralPath $receipt) -and $timer.Elapsed.TotalSeconds -lt 30) {
        Start-Sleep -Milliseconds 100
    }
    Assert-NekoProfiles
    Assert-NekoRegistration ''
    Assert-NekoCondition (!(Test-Path -LiteralPath $shortcut)) 'shortcut removed'
    Assert-NekoCondition ([IO.File]::ReadAllText($extra) -ceq $canary -and
        [IO.Directory]::GetFileSystemEntries($install).Count -eq 1) 'only the user file remains'
    [IO.File]::Delete($extra)
    [IO.Directory]::Delete($install)
    [ordered]@{
        runtime = $Runtime; version = $version; target = 'x86_64-pc-windows-msvc'
        tested = @('zip','version','unsigned','install','busy','rollback-after-swap',
            'upgrade','repeat','manual-downgrade','reinstall','portable-window','installed-window',
            'installed-update-layout','portable-update-rejected','uninstall','profiles','no-startup') + $loginChecks
    } | ConvertTo-Json -Depth 3
} finally {
    # A failed install is left to the disposable runner. Do not try a second
    # uninstaller, recursively clean an application path, or edit the registry.
    foreach ($file in $profiles) {
        if ([IO.File]::Exists($file) -and [IO.File]::ReadAllText($file) -ceq $canary) {
            [IO.File]::Delete($file)
            $parent = [IO.Path]::GetDirectoryName($file)
            if ([IO.Directory]::GetFileSystemEntries($parent).Count -eq 0) { [IO.Directory]::Delete($parent) }
        }
    }
    Assert-NekoLocalPath $scratch
    [IO.Directory]::Delete($scratch,$true)
}
