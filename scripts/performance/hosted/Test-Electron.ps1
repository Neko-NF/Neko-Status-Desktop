#requires -Version 7.4
[CmdletBinding()]
param([Parameter(Mandatory)][string]$Binary)
$ErrorActionPreference='Stop'
Set-StrictMode -Version Latest
if (!$IsWindows -or ![Environment]::Is64BitProcess -or $env:RUNNER_OS -ne 'Windows' -or
    $env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted') {
    throw 'Expected disposable Windows host'
}
. "$PSScriptRoot/Driver.ps1"
Add-Type -Path "$PSScriptRoot/Desktop.cs"
if ([Neko.Hosted.Desktop]::StartupCategory('Uncaught Exception EPERM at X:\synthetic\do-not-log') -cne
        'runtime-error-EPERM-Uncaught_Exception' -or
    [Neko.Hosted.Desktop]::StartupCategory('private synthetic placeholder') -cne 'runtime-error') {
    throw 'Expected fixed startup diagnostic categories'
}
$program=(Resolve-Path -LiteralPath $Binary).Path
if ([IO.Path]::GetFileName($program) -cne 'NekoNextElectron.exe' -or
    [Diagnostics.FileVersionInfo]::GetVersionInfo($program).ProductName -cne 'Neko Next') { throw 'Unexpected executable' }
function Test-ElectronLaunch([string]$Mode) {
    if (Get-Process -Name NekoNextElectron,NekoNextTauri,NekoNextNative -ErrorAction SilentlyContinue) { throw 'Existing instance' }
    $directory=[IO.Directory]::CreateTempSubdirectory('neko-electron-test-')
    $process=$null
    $stage='launch'
    try {
        $info=New-HostedStartInfo $program 'Electron' $directory.FullName
        # Diagnostic retries are never measurements. Keep the isolated app home,
        # synthetic inputs and the loopback proxy in every configuration.
        if ($Mode -in @('explicit-cache')) {
            $info.ArgumentList.Add('--user-data-dir=' + (Join-Path $directory.FullName 'chromium'))
        }
        if ($Mode -in @('app-directory','plain-directory')) {
            $info.WorkingDirectory = [IO.Path]::GetDirectoryName($program)
        }
        if ($Mode -in @('no-dns-switch','plain-directory')) {
            $info.ArgumentList.Clear()
            $info.ArgumentList.Add('--disable-background-networking')
            $info.ArgumentList.Add('--proxy-server=http://127.0.0.1:9')
        }
        if ($Mode -eq 'plain-directory') {
            # Use the disposable hosted Windows account's normal shell directories.
            # The app profile and Chromium cache are still in new fixture folders.
            foreach ($name in 'USERPROFILE','APPDATA','LOCALAPPDATA','HOMEDRIVE','HOMEPATH') {
                $info.Environment[$name] = [Environment]::GetEnvironmentVariable($name)
            }
            $info.ArgumentList.Add('--user-data-dir=' + (Join-Path $directory.FullName 'chromium'))
        }
        $process=[Neko.Hosted.Desktop]::Launch($info)
        $start=[Diagnostics.Stopwatch]::StartNew()
        do {
            Start-Sleep -Milliseconds 150
            $stage=[Neko.Hosted.Desktop]::StartupState($process)
            if ($stage -like 'runtime-error*' -or $stage -in @('start-failed','already-running','navigation-failed','early-exit')) {
                throw 'Unexpected startup dialog or exit'
            }
            if ($start.ElapsedMilliseconds -gt 35000) { throw 'Timed out' }
        } until ([Neko.Hosted.Desktop]::Matches($process,$true))
        Start-Sleep -Milliseconds 2000
        $stage='exit'
        [Neko.Hosted.Desktop]::Notify($process,'Electron',$true)
        if (!$process.WaitForExit(12000) -or $process.ExitCode) { throw 'Session did not end' }
        Write-Host "Isolated packaged Electron startup and exit verified ($Mode)"
        return $true
    } catch {
        $profile=Test-Path -LiteralPath (Join-Path $directory.FullName 'runtime') -PathType Container
        Write-Host "Electron preflight $Mode - $stage (runtime directory created=$profile)"
        return $false
    } finally {
        if ($process) {
            if (!$process.HasExited) { $process.Kill($true); $null=$process.WaitForExit(5000) }
            $process.Dispose()
        }
        for ($i=0;$i -lt 10;$i++) {
            try { $directory.Delete($true); break }
            catch { if ($i -eq 9) { throw 'Temporary directory still in use' } }
            Start-Sleep -Milliseconds 500
        }
    }
}
if (!(Test-ElectronLaunch 'measured')) {
    foreach ($mode in 'explicit-cache','app-directory','no-dns-switch','plain-directory') {
        $null = Test-ElectronLaunch $mode
    }
    throw 'Measured Electron startup profile failed. No fallback is accepted as a measurement.'
}
