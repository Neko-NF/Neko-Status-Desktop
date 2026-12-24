#requires -Version 7.4
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$Tauri,
    [Parameter(Mandatory)][string]$Electron,
    [string]$Native,
    [Parameter(Mandatory)][string]$Results
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
if (!$IsWindows -or ![Environment]::Is64BitProcess -or $env:RUNNER_OS -ne 'Windows' -or
    $env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted') {
    [Console]::Error.WriteLine('Only disposable GitHub-hosted Windows x64 runners are supported.')
    exit 2
}
. "$PSScriptRoot/Driver.ps1"
$periodMs = 500
$steadyMs = 7000
$variants = if ($Native) { @('Tauri','Native','Electron') } else { @('Tauri','Electron') }
$programs = @{ Tauri=$Tauri; Native=$Native; Electron=$Electron }
$writer = $null
$counters = $null
$failure = $null
$step = 'toolchain'
try {
    Add-Type -Path "$PSScriptRoot/../ProcessCounters.cs"
    Add-Type -Path "$PSScriptRoot/Desktop.cs"
    $null = Get-Command node -CommandType Application
    if ($env:GITHUB_SHA -cnotmatch '^[0-9a-f]{40}$') { throw 'Missing source revision' }
    $step = 'output'
    $output = [IO.Path]::GetFullPath($Results, $PWD.Path)
    $null = [IO.Directory]::CreateDirectory($output)
    if ([IO.Directory]::GetFileSystemEntries($output).Length -or
        ([IO.File]::GetAttributes($output) -band [IO.FileAttributes]::ReparsePoint)) { throw 'Results must be empty' }
    $step = 'identity'
    $artifacts = @()
    foreach ($variant in $variants) {
        $program = (Resolve-Path -LiteralPath $programs[$variant]).Path
        $programs[$variant] = $program
        if ([IO.Path]::GetFileName($program) -cne "NekoNext$variant.exe") { throw 'Unexpected name' }
        $product = [Diagnostics.FileVersionInfo]::GetVersionInfo($program).ProductName
        $asarHash = $null
        if ($variant -eq 'Electron') {
            $resources = Join-Path ([IO.Path]::GetDirectoryName($program)) 'resources'
            if ($product -cne 'Neko Next' -or ![IO.File]::Exists((Join-Path $resources 'koffi/win32_x64/koffi.node'))) {
                throw 'Packaged Electron required'
            }
            $asarHash = (Get-FileHash -Algorithm SHA256 -LiteralPath (Join-Path $resources 'app.asar')).Hash
        } elseif ($product -cne "Neko Next $variant") { throw 'Unexpected Rust product' }
        $artifacts += [ordered]@{
            variant=$variant; binary=(Get-FileHash -Algorithm SHA256 -LiteralPath $program).Hash; asar=$asarHash
        }
    }
    $step = 'session'
    $sessionId = [Diagnostics.Process]::GetCurrentProcess().SessionId
    $existing = @(Get-Process -Name NekoNextElectron,NekoNextNative,NekoNextTauri,NekoStatus,NekoPresenceAgent -ErrorAction SilentlyContinue)
    if ($existing.Count) { throw 'An app is already running' }
    $machine = Get-CimInstance Win32_ComputerSystem -Property NumberOfLogicalProcessors,TotalPhysicalMemory
    $logical = [int]$machine.NumberOfLogicalProcessors
    if ($logical -le 0) { throw 'No logical processor count' }
    $step = 'pdh'
    $counters = [Neko.Bench.ProcessCounters]::new()
    $null = $counters.Read()
    $step = 'record'
    $stream = [IO.File]::Open((Join-Path $output 'ticks.jsonl'),[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::Read)
    $writer = [IO.StreamWriter]::new($stream, [Text.UTF8Encoding]::new($false))
    $writer.AutoFlush = $true
    Write-HostedRecord ([ordered]@{
        kind='host'; schema=1; revision=$env:GITHUB_SHA; artifacts=$artifacts
        build=[Environment]::OSVersion.Version.ToString(); logical=$logical; ramMiB=[math]::Round($machine.TotalPhysicalMemory / 1MB)
        pwsh=$PSVersionTable.PSVersion.ToString(); periodMs=$periodMs; steadyMs=$steadyMs
    })
    foreach ($round in 1..3) {
        foreach ($variant in (Get-HostedOrder $variants $round)) {
            $step = "round $round $variant"
            Write-Host "Measuring $step"
            Invoke-HostedRound $programs[$variant] $variant $round
        }
    }
} catch {
    $failure = $step
} finally {
    if ($writer) { $writer.Dispose() }
    if ($counters) { $counters.Dispose() }
}
if ($writer) {
    & node "$PSScriptRoot/report.mjs" $output
    if ($LASTEXITCODE -ne 0 -and !$failure) { $failure = 'report' }
}
if ($failure) {
    [Console]::Error.WriteLine("Hosted comparison incomplete at $failure.")
    exit 1
}
Write-Host 'Hosted comparison saved. Review warnings and coverage in summary.md.'
