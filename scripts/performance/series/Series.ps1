#Requires -Version 7.4
[CmdletBinding()]
param(
    [Parameter(Mandatory)][ValidateSet('Probe','Full','Soak',IgnoreCase=$false)][string]$Mode,
    [Parameter(Mandatory)][string]$Results
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
. "$PSScriptRoot/Driver.ps1"
$periodMs = 1000
$variants = @('Baseline','Web','Electron','Tauri','Native')
$programs = @{
    Baseline='dist/reference/dist/win-unpacked/NekoStatus.exe'
    Web='dist/compare-keep/win-unpacked/NekoNextElectron.exe'
    Electron='dist/compare-release/win-unpacked/NekoNextElectron.exe'
    Native='native/desktop/target/release/NekoNextNative.exe'
    Tauri='native/desktop/tauri/target/release/NekoNextTauri.exe'
}
$writer = $null
$metadata = $null
$failure = $null
$stage = 'worker'
$timer = [Diagnostics.Stopwatch]::StartNew()
try {
    Assert-NekoInteractionHost
    if ($env:GITHUB_SHA -cnotmatch '^[a-f0-9]{40}$' -or $env:GITHUB_REF -cne 'refs/heads/rewrite-v2') {
        throw 'Missing development worker'
    }
    $stage = 'output'
    $output = [IO.Path]::GetFullPath($Results, $PWD.Path)
    $null = [IO.Directory]::CreateDirectory($output)
    if ([IO.Directory]::GetFileSystemEntries($output).Length -or
        ([IO.File]::GetAttributes($output) -band [IO.FileAttributes]::ReparsePoint)) { throw 'Results must be empty' }
    $stage = 'desktop'
    Add-Type -Path "$PSScriptRoot/../hosted/Desktop.cs"
    Add-Type -Path "$PSScriptRoot/Window.cs"
    Add-Type -Path "$PSScriptRoot/Accounting.cs"
    $stage = 'UIA'
    Initialize-NekoInteraction
    $stage = 'identity'
    $artifacts = @()
    foreach ($variant in $variants) {
        $programs[$variant] = (Resolve-Path -LiteralPath $programs[$variant]).Path
        $artifacts += Get-SeriesBinary $programs[$variant] $variant
    }
    if ($artifacts[1].asar -ceq $artifacts[2].asar) { throw 'Missing window lifetime difference' }
    $stage = 'tools'
    $metadata = [ordered]@{
        schema=1; mode=$Mode; revision=$env:GITHUB_SHA
        reference='83349259253ccdaaab290e7cbca887b918c30f71'
        tools=(Get-SeriesTools); scripts=(Get-SeriesScripts); artifacts=$artifacts
        windows=[Collections.Generic.List[object]]::new(); elapsedMs=0L
    }
    $stage = 'counters'
    $sessionId = [Diagnostics.Process]::GetCurrentProcess().SessionId
    Assert-SeriesSession
    $machine = Get-CimInstance Win32_ComputerSystem -Property NumberOfLogicalProcessors,TotalPhysicalMemory
    $logical = [int]$machine.NumberOfLogicalProcessors
    if ($logical -le 0) { throw 'Invalid system topology' }
    $null = Get-NekoRawCounters
    $stage = 'record'
    $stream = [IO.File]::Open((Join-Path $output 'series.jsonl'),[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::Read)
    $writer = [IO.StreamWriter]::new($stream, [Text.UTF8Encoding]::new($false))
    $writer.AutoFlush = $true
    Write-HostedRecord ([ordered]@{
        kind='host'; schema=3; revision=$env:GITHUB_SHA; mode=$Mode
        build=[Environment]::OSVersion.Version.ToString(); logical=$logical; ramMiB=[long][math]::Round($machine.TotalPhysicalMemory / 1MB)
        pwsh=$PSVersionTable.PSVersion.ToString(); periodMs=$periodMs
    })
    $rounds = if ($Mode -eq 'Full') { 3 } else { 1 }
    $groups = if ($Mode -eq 'Soak') { 'common' } else { 'default','common' }
    foreach ($round in 1..$rounds) {
        foreach ($variant in (Get-HostedOrder $variants $round)) {
            foreach ($group in $groups) {
                $stage = "round $round $variant $group"
                Write-Host "Measuring $stage"
                $ok = Invoke-SeriesRound $programs[$variant] $variant $group $round $Mode
                if ($ok -isnot [bool] -or !$ok) { $failure = 'incomplete-session' }
                $metadata.elapsedMs = $timer.ElapsedMilliseconds
                [IO.File]::WriteAllText((Join-Path $output 'metadata.json'), (ConvertTo-Json -InputObject $metadata -Depth 8))
            }
        }
    }
    $stage = 'cleanup'
    Assert-SeriesSession
} catch {
    $failure = $stage
} finally {
    if ($writer) { $writer.Dispose() }
}
if ($writer) {
    & node "$PSScriptRoot/summary.mjs" $output
    if ($LASTEXITCODE -ne 0 -and !$failure) { $failure = 'summary' }
}
if ($failure) {
    [Console]::Error.WriteLine("Hosted series incomplete at $failure.")
    exit 1
}
Write-Host 'Series saved. Check sample coverage and warnings before comparing clients.'
