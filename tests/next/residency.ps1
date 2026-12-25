#Requires -Version 7.4
# Observe the already running packaged fixture. Only the anonymized projection
# goes to the parent. Never print CIM data, command lines, paths or process IDs.
param([Parameter(Mandatory)][int]$OwnerId)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$stageCode = 20
# Only return a fixed stage. Exception messages can include registry,
# process and path information from the host.
trap { exit $stageCode }
if (!$IsWindows -or ![Environment]::Is64BitProcess -or $env:GITHUB_ACTIONS -ne 'true' -or
    $env:RUNNER_OS -ne 'Windows' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted') {
    throw 'A disposable Windows runner is required.'
}
$stageCode = 21
. "$PSScriptRoot/../../scripts/performance/ProcessCounters.ps1"
. "$PSScriptRoot/../../scripts/performance/hosted/Driver.ps1"

$stageCode = 22
$zip = Get-Item -LiteralPath $env:NEKO_SMOKE_ZIP
$temp = Get-Item -LiteralPath $env:RUNNER_TEMP
if (!$zip.PSIsContainer -or $zip.Name -cnotmatch '^neko-zip-[a-zA-Z0-9]{6}$' -or
    $zip.Parent.FullName -ne [IO.Path]::TrimEndingDirectorySeparator($temp.FullName) -or
    ($zip.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
    throw 'Expected a temporary extracted ZIP.'
}
$stageCode = 23
$owner = Get-Process -Id $OwnerId
$program = Join-Path $zip.FullName 'NekoNextElectron.exe'
if ($owner.Path -ne $program) { throw 'Wrong package.' }
$stageCode = 24
if ($owner.SessionId -ne [Diagnostics.Process]::GetCurrentProcess().SessionId) {
    throw 'Expected the packaged client in the current session.'
}
$stageCode = 25
$logical = [int](Get-CimInstance Win32_ComputerSystem -Property NumberOfLogicalProcessors).NumberOfLogicalProcessors
if ($logical -lt 1) { throw 'Invalid processor count.' }
$run = @{
    Owner=$owner; Clock=[Diagnostics.Stopwatch]::new(); LastPoint=$null
    Filter="SessionId=$($owner.SessionId) AND Name='NekoNextElectron.exe'"
    Target=@{ Name='NekoNextElectron.exe'; Application=$program; AgentName=''; Agent=''; WebViewDataDir='' }
    State=@{ Previous=@{}; Serial=0; OwnerKey=''; OwnerStart=$owner.StartTime; KeysAtLastTick='' }
}

# Warm up the collection provider and let Chromium finish renderer teardown.
$stageCode = 26
$null = Get-NekoRawCounters
Start-Sleep -Seconds 4
$stageCode = 27
$writer = [Console]::Out
Write-HostedRecord @{ kind='start'; logical=$logical }
$stageCode = 28
$run.Clock.Start()
$next = 0L
while ($true) {
    $at = $run.Clock.ElapsedMilliseconds
    if ($at -lt $next) { Start-Sleep -Milliseconds ($next - $at); continue }
    if ($owner.HasExited) { throw 'The measured process exited.' }
    Add-HostedTick $run 'resident' 0
    if ($at -ge 60000) { break }
    # Skip missed periods. Include both endpoints for 60 CPU intervals.
    $next = [long][math]::Min(60000, ([math]::Floor($run.Clock.ElapsedMilliseconds / 1000) + 1) * 1000)
}
