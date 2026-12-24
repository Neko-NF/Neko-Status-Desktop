#requires -Version 7.4
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string] $Spec,
    [Parameter(Mandatory)][string] $Results,
    [Parameter(Mandatory)][ValidateSet('cold','idle','refresh','tray','reopen','weak','soak','heavy','exit')]
    [string] $Scenario,
    [Parameter(Mandatory)][ValidateRange(1,999)][int] $Round,
    [ValidateRange(0,86400)][int] $DurationSeconds = 0,
    [ValidateRange(-1,3600)][int] $WarmupSeconds = -1,
    [ValidateSet(250,500,1000,2000,5000)][int] $PeriodMs = 1000,
    [ValidateRange(0,65535)][int] $CountPort = 0
)
$ErrorActionPreference = 'Stop'
if (!$IsWindows -or ![Environment]::Is64BitProcess) { throw 'Use 64-bit PowerShell on Windows 10/11.' }
. "$PSScriptRoot/ProcessTree.ps1"
. "$PSScriptRoot/Run.ps1"
Add-Type -Path "$PSScriptRoot/ProcessCounters.cs"
$recipe = Get-NekoRecipe (Get-Content -LiteralPath $Spec -Raw | ConvertFrom-Json -AsHashtable)
$target = $recipe.Target
$settings = $recipe.Public
$Scenario = $Scenario.ToLowerInvariant()
$defaults = Get-Content -LiteralPath "$PSScriptRoot/scenarios.json" -Raw | ConvertFrom-Json -AsHashtable
if (!$DurationSeconds) { $DurationSeconds = $defaults[$Scenario] }
if ($WarmupSeconds -lt 0) { $WarmupSeconds = if ($Scenario -in 'cold','exit') { 0 } else { 30 } }
$settings.scenario = $Scenario
$settings.round = $Round
$settings.warmupSeconds = $WarmupSeconds
$settings.durationSeconds = $DurationSeconds
$settings.periodMs = $PeriodMs
$settings.installBytes = Get-NekoInstallSize $target.Install
$machine = Get-CimInstance Win32_ComputerSystem -Property NumberOfLogicalProcessors,TotalPhysicalMemory
$cpu = @(Get-CimInstance Win32_Processor -Property Family,NumberOfCores,MaxClockSpeed,Architecture)
$settings.system = [ordered]@{
    build = [Environment]::OSVersion.Version.ToString()
    powerShell = $PSVersionTable.PSVersion.ToString()
    ramMiB = [math]::Round($machine.TotalPhysicalMemory / 1MB)
    logical = [int]$machine.NumberOfLogicalProcessors
    cores = [int](($cpu | Measure-Object NumberOfCores -Sum).Sum)
    family = [int]$cpu[0].Family
    architecture = [int]$cpu[0].Architecture
    maxMHz = [int]$cpu[0].MaxClockSpeed
}
$digests = foreach ($file in 'Measure-Neko.ps1','ProcessCounters.cs','ProcessTree.ps1','Run.ps1','scenarios.json','Measure-Interaction.ps1') {
    (Get-FileHash -LiteralPath (Join-Path $PSScriptRoot $file) -Algorithm SHA256).Hash
}
$settings.collector = [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData([Text.Encoding]::UTF8.GetBytes($digests -join '')))
$folder = [IO.Path]::GetFullPath($Results)
if (![IO.Path]::GetRelativePath($target.Install,$folder).StartsWith('..') -and
    [IO.Path]::GetPathRoot($folder) -eq [IO.Path]::GetPathRoot($target.Install)) {
    throw 'Store the results outside the release directory'
}
$null = [IO.Directory]::CreateDirectory($folder)
$stem = @($settings.variant,$settings.revision,$settings.workload,$settings.feature,$Scenario,$Round) -join '-'
$path = Join-Path $folder "$stem.jsonl"
$session = [Diagnostics.Process]::GetCurrentProcess().SessionId
$filter = "SessionId=$session AND (Name='$($target.Name)' OR Name='$($target.AgentName)' OR Name='msedgewebview2.exe')"
$query = [Neko.Bench.ProcessCounters]::new()
try {
    # Probe the provider before starting. A missing counter must not look like zero memory.
    $null = $query.Read()
    # Restrict command-line access to the two known executables and WebView2 in this session.
    Write-NekoRecording $path $recipe $CountPort { $query.Read() } {
        Get-CimInstance Win32_Process -Filter $filter -Property Name,ProcessId,ExecutablePath,CommandLine -OperationTimeoutSec 3
    }
} finally {
    $query.Dispose()
}
