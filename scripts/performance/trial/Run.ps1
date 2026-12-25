#Requires -Version 7.4
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
. "$PSScriptRoot/Driver.ps1"

$stage = 'worker'
$writer = $null
$failure = $null
$periodMs = 1000
try {
    Assert-NekoInteractionHost
    if ($env:GITHUB_SHA -cnotmatch '^[a-f0-9]{40}$' -or $env:GITHUB_REF -cne 'refs/heads/rewrite-v2' -or
        $env:GITHUB_EVENT_NAME -cne 'push') { throw 'Wrong worker' }
    $stage = 'plan'
    $plan = Get-Content -LiteralPath "$PSScriptRoot/plan.json" -Raw | ConvertFrom-Json -AsHashtable
    if ($plan.Count -ne 2 -or $plan.stage -cne 'Measure' -or $plan.attempt -isnot [long] -or
        $plan.attempt -lt 1 -or $plan.attempt -gt 999) { throw 'Invalid plan' }
    $stage = 'desktop'
    Add-Type -Path "$PSScriptRoot/../hosted/Desktop.cs"
    Add-Type -Path "$PSScriptRoot/../series/Window.cs"
    Add-Type -Path "$PSScriptRoot/../series/Accounting.cs"
    Initialize-Trial
    $stage = 'identity'
    $program = (Resolve-Path -LiteralPath 'native/desktop/target/release/NekoNextNative.exe').Path
    $binary = Get-SeriesBinary $program 'Native'
    $sessionId = [Diagnostics.Process]::GetCurrentProcess().SessionId
    Assert-SeriesSession
    $stage = 'counters'
    $logical = [int](Get-CimInstance Win32_ComputerSystem -Property NumberOfLogicalProcessors).NumberOfLogicalProcessors
    if ($logical -le 0) { throw 'Invalid topology' }
    $null = Get-NekoRawCounters
    $stage = 'output'
    $out = [IO.Directory]::CreateDirectory((Join-Path $PWD.Path 'dist/trial'))
    if ($out.GetFileSystemInfos().Length -or ($out.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'Dirty output' }
    $stream = [IO.File]::Open((Join-Path $out.FullName 'trial.jsonl'),[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::Read)
    $writer = [IO.StreamWriter]::new($stream, [Text.UTF8Encoding]::new($false))
    $writer.AutoFlush = $true
    Write-HostedRecord ([ordered]@{
        kind='host'; schema=1; revision=$env:GITHUB_SHA; attempt=$plan.attempt; binary=$binary.binary
        build=[Environment]::OSVersion.Version.ToString(); logical=$logical; periodMs=$periodMs
    })
    $stage = 'probe'
    Invoke-Trial $program 0 'probe'
    $stage = 'measurement'
    foreach ($round in 1..3) {
        foreach ($scene in (Get-HostedOrder @('home','static','switch') $round)) {
            Invoke-Trial $program $round $scene
        }
    }
    Assert-SeriesSession
} catch { $failure = $stage }
finally { if ($writer) { $writer.Dispose() } }
if ($failure) {
    [Console]::Error.WriteLine("Native trial incomplete at $failure.")
    exit 1
}
