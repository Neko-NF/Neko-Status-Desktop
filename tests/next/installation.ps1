# Use the throwaway Windows account on a hosted Actions VM. No live app,
# stored credentials, account, desktop capture or update service is needed.
#Requires -Version 7.0
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
if (!$IsWindows -or ![Environment]::Is64BitProcess -or $env:GITHUB_ACTIONS -ne 'true' -or
    $env:RUNNER_ENVIRONMENT -cne 'github-hosted' -or $env:RUNNER_OS -cne 'Windows' -or
    $env:RUNNER_ARCH -cne 'X64' -or !$env:RUNNER_TEMP -or !$env:GITHUB_WORKSPACE) {
    throw 'This check requires an ephemeral GitHub-hosted Windows runner.'
}
$repo = Split-Path (Split-Path $PSScriptRoot)
$version = (Get-Content (Join-Path $repo 'client/version.json') -Raw | ConvertFrom-Json).version
$build = Join-Path $repo 'dist/electron-next'
$setup = Join-Path $build "NekoNext-Electron-$version-win-x64.exe"
$root = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'Programs\Neko Next Electron'
$binary = Join-Path $root 'NekoNextElectron.exe'
$remove = Join-Path $root 'Uninstall Neko Next.exe'
$marker = Join-Path $root 'neko-electron.install'
$inventory = Join-Path $root 'neko-electron.files'
$shortcut = Join-Path ([Environment]::GetFolderPath('Programs', 'DoNotVerify')) 'Neko Next.lnk'
$registration = 'Software\Microsoft\Windows\CurrentVersion\Uninstall\com.koirin.neko.next.electron'
$runPath = 'Software\Microsoft\Windows\CurrentVersion\Run'
$entry = 'NekoNextElectron'
$command = '"' + $binary + '" --background'
$custom = $command + ' --custom'
$settings = Join-Path ([Environment]::GetFolderPath('ApplicationData')) 'Neko Next Electron'
$legacy = Join-Path ([Environment]::GetFolderPath('ApplicationData')) 'neko-status-desktop'
$mine = Join-Path $root 'user-notes.txt'
$nested = Join-Path $root 'resources\user-notes.txt'
$synthetic = 'synthetic:' + [guid]::NewGuid().ToString('N')
$sentinels = @(
    (Join-Path $settings 'profile.v1.json'),
    (Join-Path $settings 'profile.v1.json.bak'),
    (Join-Path $legacy 'neko-config.json')
)
$hkcu = [Microsoft.Win32.Registry]::CurrentUser
$run = $hkcu.OpenSubKey($runPath, $true)

function Confirm-Condition([bool]$Condition, [string]$Message) {
    if (!$Condition) { throw $Message }
}
function Get-PayloadLayout {
    $folder = Join-Path $build 'win-unpacked'
    [string[]]$names = [IO.Directory]::EnumerateFiles($folder, '*', 'AllDirectories') |
        ForEach-Object { [IO.Path]::GetRelativePath($folder, $_) }
    [Array]::Sort($names, [StringComparer]::Ordinal)
    $bytes = [Text.Encoding]::UTF8.GetBytes(($names -join "`n") + "`n")
    $sha = [Security.Cryptography.SHA256]::Create()
    try { return [BitConverter]::ToString($sha.ComputeHash($bytes)).Replace('-', '').ToLowerInvariant() }
    finally { $sha.Dispose() }
}
function Confirm-Settings([bool]$Pending = $false) {
    foreach ($file in $sentinels) {
        Confirm-Condition ([IO.File]::ReadAllText($file) -ceq $synthetic) 'Setup modified a user configuration.'
    }
    Confirm-Condition ((Test-Path -LiteralPath "$root.setup") -eq $Pending) 'Unexpected staging or rollback directory state.'
}
function Invoke-Setup([string]$File, [string]$Flags = '/S', [int]$Expected = 0, [bool]$Pending = $false) {
    $start = [Diagnostics.ProcessStartInfo]::new()
    $start.FileName = $File
    $start.WorkingDirectory = $env:RUNNER_TEMP
    $start.UseShellExecute = $false
    # _?= and /D= consume the rest of the raw command line, including spaces.
    $start.Arguments = $Flags
    $process = [Diagnostics.Process]::Start($start)
    try {
        Confirm-Condition ($process.WaitForExit(90000)) 'Setup timed out.'
        Confirm-Condition ($process.ExitCode -eq $Expected) "Unexpected setup exit code $($process.ExitCode), expected $Expected."
    } finally { $process.Dispose() }
    if ($File -ceq $remove -and !$Expected) {
        # NSIS may hand removal to its temporary copy and return immediately.
        $until = [DateTime]::UtcNow.AddSeconds(60)
        do {
            $registered = Test-Path -LiteralPath "HKCU:\$registration"
            $staged = Test-Path -LiteralPath "$root.setup"
            [Threading.Mutex]$held = $null
            $busy = [Threading.Mutex]::TryOpenExisting('Local\NekoDesktopNext-v2', [ref]$held)
            if ($busy) { $held.Dispose() }
            if (!$registered -and !$staged -and !$busy) { break }
            Start-Sleep -Milliseconds 120
        } while ([DateTime]::UtcNow -lt $until)
        Confirm-Condition (!$registered) 'Uninstaller registration remains.'
        Confirm-Condition (!$staged) 'Uninstaller staging directory remains.'
        Confirm-Condition (!$busy) 'Uninstaller still owns the application mutex.'
    }
    Confirm-Settings $Pending
}
function Confirm-Installed {
    foreach ($file in @($binary, $remove, $marker, $inventory, $shortcut)) {
        Confirm-Condition ([IO.File]::Exists($file)) "Missing installed component $([IO.Path]::GetFileName($file))."
    }
    Confirm-Condition ([IO.File]::ReadAllText($marker) -ceq 'com.koirin.neko.next.electron/1') 'Wrong installation marker.'
    Confirm-Condition ([IO.File]::ReadAllText($inventory).StartsWith("[layout]`r`nSHA256=$layout`r`n[files]`r`n")) 'Incorrect package member list.'
    foreach ($name in @('NekoNextElectron.exe', 'resources\app.asar', 'resources\koffi\win32_x64\koffi.node')) {
        $before = (Get-FileHash -Algorithm SHA256 -LiteralPath (Join-Path $build "win-unpacked\$name")).Hash
        $after = (Get-FileHash -Algorithm SHA256 -LiteralPath (Join-Path $root $name)).Hash
        Confirm-Condition ($before -eq $after) "Installed component differs from the input: $name."
    }
    $key = $hkcu.OpenSubKey($registration)
    try {
        Confirm-Condition ($key.GetValue('InstallLocation') -ceq $root) 'Incorrect install directory.'
        Confirm-Condition ($key.GetValue('DisplayVersion') -ceq $version) 'Incorrect installed version.'
        Confirm-Condition ($key.GetValue('UninstallString') -ceq ('"' + $remove + '"')) 'Incorrect uninstaller.'
        Confirm-Condition ($key.GetValue('InventorySHA256') -eq (Get-FileHash -LiteralPath $inventory).Hash) 'Incorrect inventory.'
    } finally { $key.Dispose() }
    Confirm-Condition ($null -eq [Microsoft.Win32.Registry]::LocalMachine.OpenSubKey($registration)) 'Unexpected system-wide installation.'
    Confirm-Condition ($null -eq (Get-Process -Name 'NekoNextElectron' -ErrorAction SilentlyContinue)) 'Setup started the application.'
}
function Confirm-Launch {
    # The installed binary must load its own packaged main, preload and FFI.
    # All profile writes go to a brand new directory under the runner temp.
    Push-Location $repo
    try {
        @'
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { join } from 'node:path';
import { _electron } from 'playwright-core';

const home = await mkdtemp(join(process.env.RUNNER_TEMP, 'neko-installed-'));
const env = { ...process.env, NEKO_NEXT_HOME: home };
delete env.ELECTRON_RUN_AS_NODE;
const client = await _electron.launch({ executablePath:process.argv[2], env, timeout:20000 });
const child = client.process();
try {
  const page = await client.firstWindow({ timeout:15000 });
  await page.waitForSelector('[data-page="home"]', { timeout:10000 });
  const { state } = await page.evaluate(() => window.neko.request({ kind:'read' }));
  assert.equal(state.isolated, true);
  assert.equal(state.packageRoute, 'setup');
  assert.equal(state.windows, true);
  assert.equal(state.stage, 'local');
  assert.equal(state.paired, false);
  assert.equal(state.version, process.argv[3]);
  assert.equal(await client.evaluate(({app}) => app.getPath('userData')), join(home, 'runtime'));
  const closed = client.waitForEvent('close', { timeout:10000 });
  try { await page.keyboard.press('Control+q'); }
  catch (error) {
    if (!/Target page, context or browser has been closed/.test(error.message)) throw error;
  }
  await closed;
  assert.equal(child.exitCode, 0);
} finally {
  if (child.exitCode === null) await client.close();
}
'@ | & node --input-type=module - $binary $version
        Confirm-Condition ($LASTEXITCODE -eq 0) 'Installed Electron did not open and exit normally.'
    } finally { Pop-Location }
    Confirm-Settings
    Write-Host 'Installed Electron opened an isolated home window and exited using Ctrl+Q.'
}
function Confirm-Uninstalled([bool]$ForeignLink = $false) {
    foreach ($file in @($binary, $remove, $marker, $inventory, $shortcut)) {
        if ($ForeignLink -and $file -ceq $shortcut) {
            Confirm-Condition ([IO.File]::ReadAllText($file) -ceq $synthetic) 'Setup replaced an unrelated shortcut.'
            continue
        }
        Confirm-Condition (!(Test-Path -LiteralPath $file)) "Uninstall left a registered component: $([IO.Path]::GetFileName($file))."
    }
    Confirm-Condition ($null -eq $hkcu.OpenSubKey($registration)) 'Uninstall left a registration.'
}
function Confirm-Busy([bool]$Installed) {
    $created = $false
    $lease = [Threading.Mutex]::new($true, 'Local\NekoDesktopNext-v2', [ref]$created)
    try {
        Confirm-Condition $created 'Unexpected running copy.'
        Invoke-Setup $setup '/S' 2
        if ($Installed) {
            # Only use in-place execution for refusal paths. A successful
            # removal must let NSIS run from its temporary copy.
            Invoke-Setup $remove "/S _?=$root" 2
            Confirm-Installed
        } else {
            Confirm-Condition (!(Test-Path -LiteralPath $root)) 'Busy setup created an installation.'
        }
    } finally {
        if ($created) { $lease.ReleaseMutex() }
        $lease.Dispose()
    }
}
function Clear-SyntheticLogin {
    if ($run.GetValue($entry) -cin @($command, $custom)) { $run.DeleteValue($entry, $false) }
}

foreach ($path in @($root, "$root.setup", $settings, $legacy, $shortcut)) {
    Confirm-Condition (!(Test-Path -LiteralPath $path)) 'A pre-existing installation or profile was detected. Nothing has been changed.'
}
Confirm-Condition (![string]::IsNullOrEmpty($version) -and [IO.File]::Exists($setup)) 'No packaged installer.'
$layout = Get-PayloadLayout
Confirm-Condition ($null -eq $hkcu.OpenSubKey($registration)) 'A registration already exists.'
Confirm-Condition (!$run -or $null -eq $run.GetValue($entry)) 'A login item already exists.'
Confirm-Condition ($null -eq (Get-Process -Name 'NekoNextElectron' -ErrorAction SilentlyContinue)) 'Another client is running.'
if (!$run) { $run = $hkcu.CreateSubKey($runPath) }
try {
    foreach ($path in @($legacy, $settings)) { New-Item -ItemType Directory -Path $path | Out-Null }
    foreach ($file in $sentinels) { [IO.File]::WriteAllText($file, $synthetic) }

    Confirm-Busy $false
    Invoke-Setup $setup "/S /D=$legacy" 2
    New-Item -ItemType Directory -Path $root | Out-Null
    [IO.File]::WriteAllText($mine, $synthetic)
    Invoke-Setup $setup '/S' 2
    Confirm-Condition ([IO.File]::ReadAllText($mine) -ceq $synthetic) 'An unowned directory was overwritten.'
    [IO.File]::Delete($mine)
    [IO.Directory]::Delete($root)
    Write-Host 'Busy, redirected and unowned installation blocked.'

    Invoke-Setup $setup
    Confirm-Installed
    Confirm-Condition ($null -eq $run.GetValue($entry)) 'Setup silently enabled login startup.'
    Confirm-Launch
    Confirm-Busy $true
    $run.SetValue($entry, $command, [Microsoft.Win32.RegistryValueKind]::String)
    [IO.File]::WriteAllText($mine, $synthetic)
    [IO.File]::WriteAllText($nested, $synthetic)

    # Never reuse a previous transaction, even with a valid installation.
    $recovery = Join-Path "$root.setup" 'recovery.txt'
    New-Item -ItemType Directory -Path "$root.setup" | Out-Null
    [IO.File]::WriteAllText($recovery, $synthetic)
    Invoke-Setup $setup '/S' 2 $true
    Invoke-Setup $remove "/S _?=$root" 2 $true
    Confirm-Condition ([IO.File]::ReadAllText($recovery) -ceq $synthetic) 'Recovery files were overwritten.'
    [IO.File]::Delete($recovery)
    [IO.Directory]::Delete("$root.setup")
    Confirm-Installed

    # An edited inventory cannot add user files to setup's ownership.
    $index = [IO.File]::ReadAllBytes($inventory)
    [IO.File]::AppendAllText($inventory, "user-notes.txt=$((Get-FileHash $mine).Hash)")
    try {
        Invoke-Setup $setup '/S' 2
        Invoke-Setup $remove "/S _?=$root" 2
        Confirm-Condition ([IO.File]::ReadAllText($mine) -ceq $synthetic) 'Setup trusted an edited inventory.'
    } finally { [IO.File]::WriteAllBytes($inventory, $index) }

    # Simulate the valid registration of a package with different members.
    # No in-place upgrade can safely retire the old build's unknown members.
    $key = $hkcu.OpenSubKey($registration, $true)
    $digest = $key.GetValue('InventorySHA256')
    try {
        $different = [IO.File]::ReadAllText($inventory).Replace($layout, ('0' * 64))
        [IO.File]::WriteAllText($inventory, $different)
        $key.SetValue('InventorySHA256', (Get-FileHash -LiteralPath $inventory).Hash)
        Invoke-Setup $setup '/S' 2
        Invoke-Setup $remove "/S _?=$root" 2
        Confirm-Condition ([IO.File]::ReadAllText($inventory) -ceq $different) 'An incompatible package was replaced.'
        Confirm-Condition ($run.GetValue($entry) -ceq $command) 'Layout refusal changed the login item.'
    } finally {
        [IO.File]::WriteAllBytes($inventory, $index)
        $key.SetValue('InventorySHA256', $digest)
        $key.Dispose()
    }
    Confirm-Installed

    # Redirect a package subdirectory to another test-owned location. The
    # bytes are unchanged, so only a real reparse check can detect this.
    $link = Join-Path $root 'resources\koffi\src'
    $target = Join-Path $root 'source-backup'
    [IO.Directory]::Move($link, $target)
    try {
        New-Item -ItemType Junction -Path $link -Target $target | Out-Null
        Invoke-Setup $setup '/S' 2
        Invoke-Setup $remove "/S _?=$root" 2
        Confirm-Condition ([IO.File]::Exists((Join-Path $target 'static.cjs'))) 'A junction target changed.'
    } finally {
        if ([IO.Directory]::Exists($link)) { [IO.Directory]::Delete($link) }
        [IO.Directory]::Move($target, $link)
    }

    # A modified file at a known path must not become setup's property.
    $textFile = Join-Path $root 'resources\koffi\LICENSE.txt'
    $original = [IO.File]::ReadAllBytes($textFile)
    [IO.File]::WriteAllText($textFile, $synthetic)
    try {
        Invoke-Setup $setup '/S' 2
        Invoke-Setup $remove "/S _?=$root" 2
        Confirm-Condition ([IO.File]::ReadAllText($textFile) -ceq $synthetic) 'A replaced file was removed.'
    } finally { [IO.File]::WriteAllBytes($textFile, $original) }

    # A sharing violation after other members moved must roll back.
    $lock = [IO.File]::Open($textFile, 'Open', 'Read', 'Read')
    try {
        Invoke-Setup $setup '/S' 2
        Invoke-Setup $remove "/S _?=$root" 2
        Confirm-Installed
        Confirm-Condition ($run.GetValue($entry) -ceq $command) 'Failed uninstall changed the login item.'
    } finally { $lock.Dispose() }
    Confirm-Installed
    Invoke-Setup $setup
    Confirm-Installed
    Confirm-Condition ($run.GetValue($entry) -ceq $command) 'An in-place upgrade changed login startup.'
    Write-Host 'Per-user setup, protected members, interrupted replacement and same-version upgrade verified.'

    # Even explicit legacy flags cannot grant the uninstaller permission
    # to remove either generation of preferences or a custom login command.
    $run.SetValue($entry, $custom, [Microsoft.Win32.RegistryValueKind]::String)
    Invoke-Setup $remove '/S --delete-app-data'
    Confirm-Uninstalled
    Confirm-Condition ($run.GetValue($entry) -ceq $custom) 'A customized login command was removed.'
    Invoke-Setup $setup '/S' 2
    Confirm-Uninstalled
    Confirm-Condition ($run.GetValue($entry) -ceq $custom) 'A refused reinstall modified the login command.'
    foreach ($file in @($mine, $nested)) {
        Confirm-Condition ([IO.File]::ReadAllText($file) -ceq $synthetic) 'An unrelated file was removed.'
        [IO.File]::Delete($file)
    }
    [IO.Directory]::Delete((Split-Path $nested))
    [IO.Directory]::Delete($root)
    Clear-SyntheticLogin

    [IO.File]::WriteAllText($shortcut, $synthetic)
    Invoke-Setup $setup
    $run.SetValue($entry, $command, [Microsoft.Win32.RegistryValueKind]::ExpandString)
    Invoke-Setup $remove
    Confirm-Uninstalled $true
    [IO.File]::Delete($shortcut)
    Confirm-Condition ($run.GetValueKind($entry) -eq [Microsoft.Win32.RegistryValueKind]::ExpandString) 'A foreign value type was removed.'
    Clear-SyntheticLogin

    Invoke-Setup $setup
    $run.SetValue($entry, $command, [Microsoft.Win32.RegistryValueKind]::String)
    Invoke-Setup $remove
    Confirm-Uninstalled
    Confirm-Condition ($null -eq $run.GetValue($entry)) 'Uninstall left its own exact login item.'
    Confirm-Condition (!(Test-Path -LiteralPath $root)) 'Uninstall left an empty installation directory.'
    Write-Host 'Uninstall preserved preferences, unrelated files and non-owned Run values. Exact Run value removed.'
} finally {
    Clear-SyntheticLogin
    $run.Dispose()
    # Only remove the exact fixtures this run created. A failure must never
    # expand cleanup to the parent profile, installed app or registry tree.
    foreach ($file in $sentinels) {
        if ([IO.File]::Exists($file) -and [IO.File]::ReadAllText($file) -ceq $synthetic) { [IO.File]::Delete($file) }
    }
    foreach ($path in @($legacy, $settings)) {
        if ([IO.Directory]::Exists($path) -and ![IO.Directory]::GetFileSystemEntries($path).Length) {
            [IO.Directory]::Delete($path)
        }
    }
}
