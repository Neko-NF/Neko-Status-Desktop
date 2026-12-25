#Requires -Version 7.4
# Independent diagnostic. No checkout of the reference app, npm install
# or UI startup needed. Run only after all client sessions on this worker.
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$stage = 'worker'
try {
    . "$PSScriptRoot/../series/Driver.ps1"
    Assert-NekoInteractionHost
    if ($env:GITHUB_REF -cne 'refs/heads/rewrite-v2' -or $env:GITHUB_SHA -cnotmatch '^[a-f0-9]{40}$') { throw }
    Assert-SeriesSession
    $stage = 'isolation'
    $temp = Get-Item -LiteralPath $env:RUNNER_TEMP
    if (!$temp.PSIsContainer -or ($temp.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw }
    $env:TEMP = $env:TMP = $temp.FullName
    if ([IO.Path]::TrimEndingDirectorySeparator([IO.Path]::GetTempPath()) -ne $temp.FullName) { throw }
    $output = [IO.Directory]::CreateDirectory((Join-Path $temp.FullName 'neko-electron-measure'))
    if ($output.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw }
    Add-Type -Path "$PSScriptRoot/../hosted/Desktop.cs"
    $test = @{ Folder=[IO.Directory]::CreateTempSubdirectory('neko-hosted-'); Owner=$null; Forward=$null; Unsafe=$false }
    try {
        # Same cleared and allowlisted environment + shell mappings as the
        # Electron bootstrap. The Chromium switches are inert script arguments.
        $node = (Get-Command node -CommandType Application | Select-Object -First 1).Source
        $info = New-HostedStartInfo $node 'Electron' $test.Folder.FullName
        $info.Environment['NEKO_PROBE'] = '2'
        $info.ArgumentList.Insert(0, "$PSScriptRoot/environment.mjs")
        $stage = 'launch'
        $test.Owner = [Neko.Hosted.Desktop]::Launch($info)
        $stage = 'command-discovery'
        if (!$test.Owner.WaitForExit(300000) -or $test.Owner.ExitCode -ne 0) { throw }
        $stage = 'evidence'
        [IO.File]::Move((Join-Path $test.Folder.FullName 'environment.json'), (Join-Path $output.FullName 'environment.json'))
    } finally { Stop-SeriesProcesses $test }
    $stage = 'cleanup'
    if ($test.Unsafe) { throw }
} catch {
    [Console]::Error.WriteLine("PowerShell diagnostic failed at $stage.")
    exit 1
}
