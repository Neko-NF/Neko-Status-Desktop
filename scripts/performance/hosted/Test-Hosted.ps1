#requires -Version 7.4
# Synthetic input only. Do not invoke a process, inspect a desktop or query a provider.
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
. "$PSScriptRoot/Driver.ps1"
$checks = 0
function Assert-Hosted([bool]$Ok,[string]$Label) {
    if (!$Ok) { throw "Synthetic check failed: $Label" }
    ++$script:checks
}
foreach ($file in Get-ChildItem -LiteralPath $PSScriptRoot -Filter '*.ps1') {
    $errors = $null
    $null = [Management.Automation.Language.Parser]::ParseFile($file.FullName,[ref]$null,[ref]$errors)
    Assert-Hosted (!$errors.Count) "Syntax $($file.Name)"
}
. "$PSScriptRoot/../ProcessCounters.ps1"
Add-Type -Path "$PSScriptRoot/Desktop.cs"
Assert-Hosted ((Get-Command Get-NekoRawCounters).CommandType -eq 'Function') 'PerfProc enumerator loaded'
Assert-Hosted ([Neko.Hosted.Desktop].GetMethod('Notify').IsStatic) 'Window helper compiled'
$sample = @{ Name='same'; IDProcess=11; CreatingProcessID=10; ElapsedTime=133000000000000011L; WorkingSetPrivate=700000L
    PrivateBytes=800000; ThreadCount=2; HandleCount=31; PercentProcessorTime=140000L; Timestamp_Sys100NS=133000000000000019L }
$another = $sample.Clone()
$another.IDProcess = 12
$another.WorkingSetPrivate = 999999L
$raw = @(Convert-NekoProcessCounters @(@{ IDProcess=0 },$sample,$another))
Assert-Hosted ($raw.Count -eq 2 -and $raw[0].PrivateWorkingSet -eq 700000L -and $raw[1].Id -eq 12 -and $raw[1].PrivateWorkingSet -eq 999999L) 'Same-name processes never merged'
Assert-Hosted ($raw[0].Clock - $raw[0].Start -eq 8 -and $raw[0].CpuTime -eq 140000) 'Exact raw ticks'
Assert-Hosted (Test-NekoCounterStart $raw[0].Start ([datetime]::FromFileTimeUtc($raw[0].Start - 9))) 'DMTF microsecond precision'
Assert-Hosted (!(Test-NekoCounterStart $raw[0].Start ([datetime]::FromFileTimeUtc($raw[0].Start + 10)))) 'Reject a later creation time'
$another.PrivateBytes=$null
Assert-Hosted ((Convert-NekoProcessCounters @($another)).PrivateWorkingSet -lt 0) 'Do not substitute zero for missing bytes'
$rejected = $false
try { $null = Convert-NekoProcessCounters @($sample,$sample) } catch { $rejected = $true }
Assert-Hosted $rejected 'Duplicate process counter row'
$target = @{
    Application='C:\fixture\NekoNextTauri.exe'; Name='NekoNextTauri.exe'; Agent=''; AgentName=''
    WebViewDataDir='C:\private fixture\webview'
}
function New-HostedRow([long]$Id,[long]$Parent,[long]$Start,[string]$Instance='fixture') {
    [pscustomobject]@{ Id=$Id; Parent=$Parent; Start=$Start; Instance=$Instance; PrivateWorkingSet=300000
        PrivateBytes=500000; Threads=4; Handles=77; CpuTime=5000000L; Clock=133000000000000000L }
}
function New-HostedMeta($Id,$Name,$Path,$Command='') {
    [pscustomobject]@{ProcessId=$Id; Name=$Name; ExecutablePath=$Path; CommandLine=$Command}
}

foreach ($arg in '--user-data-dir="C:\private fixture\webview"','"--user-data-dir=C:\private fixture\webview"','--user-data-dir "C:\private fixture\webview\"') {
    Assert-Hosted ((Get-HostedProfile "browser $arg --other") -eq $target.WebViewDataDir) 'Quoted option'
}
Assert-Hosted ((Get-HostedProfile '--user-data-dir=C:\no-space') -eq 'C:\no-space') 'Plain option'
Assert-Hosted ((Get-HostedProfile 'ignored--user-data-dir=C:\no-space') -eq '') 'Reject suffix lookalike'
foreach ($arg in '--user-data-dir="C:\private fixture\webview"junk','--user-data-dir=C:\other --user-data-dir=C:\other') {
    Assert-Hosted ((Get-HostedProfile $arg) -eq '') 'Reject malformed or duplicated profile'
}
$rows = @(
    New-HostedRow 10 1 40
    New-HostedRow 11 0 44 'msedgewebview2'
    New-HostedRow 12 11 45 'msedgewebview2#1'
    New-HostedRow 13 10 46 'fixture-helper'
    New-HostedRow 14 10 30 'older'
    New-HostedRow 15 0 48 'msedgewebview2#2'
    New-HostedRow 16 0 49 'msedgewebview2#3'
)
$meta = @(
    New-HostedMeta 10 $target.Name $target.Application 'NEVER_LOG'
    New-HostedMeta 11 'msedgewebview2.exe' 'C:\other' '"--user-data-dir=C:\private fixture\webview\EBWebView" NEVER_LOG'
    New-HostedMeta 12 'msedgewebview2.exe' 'C:\other' '--type=renderer NEVER_LOG'
    New-HostedMeta 15 'msedgewebview2.exe' 'C:\other' '--user-data-dir="C:\private fixture\webview2"'
    New-HostedMeta 16 'msedgewebview2.exe' 'C:\other' '--webview-exe-name=NekoNextTauri.exe'
)
$state = @{Previous=@{};Serial=0;KeysAtLastTick='';OwnerKey=''}
$first=Get-HostedPoint $rows $meta $target $state 10 4
Assert-Hosted ($first.owner -and $first.processes -eq 4 -and $first.ambiguous -eq 1) 'Root, detached profile and surviving descendants'
Assert-Hosted ($first.profileMatches -eq 1 -and $first.webHosts -eq 1 -and $first.renderers -eq 1) 'Chromium roles'
Assert-Hosted ($first.profileHosts -eq 1 -and $first.treeWeb -eq 1 -and !$first.cachedWeb) 'Separate profile and tree evidence'
Assert-Hosted ($first.privateWs -eq 1200000 -and $first.privateBytes -eq 2000000 -and $first.handles -eq 308 -and $first.threads -eq 16) 'Whole family sums'
Assert-Hosted ($null -eq $first.cpuPct) 'First delta unknown'
foreach ($row in $rows) { $row.Clock += 10000000; $row.CpuTime += 1000000 }
$uncertain=Get-HostedPoint $rows $meta $target $state 10 4
Assert-Hosted ($null -eq $uncertain.cpuPct -and $null -eq $uncertain.cpuSpan100ns) 'No CPU interval for an ambiguous snapshot'
$verifiedRows = $rows[0..3]
$null=Get-HostedPoint $verifiedRows $meta[0..2] $target $state 10 4
foreach ($row in $verifiedRows) { $row.Clock += 10000000; $row.CpuTime += 1000000 }
$second=Get-HostedPoint $verifiedRows $meta[0..2] $target $state 10 4
Assert-Hosted ($second.cpuPct -eq 10 -and $second.cpuSpan100ns -eq 10000000) 'Logical CPU normalization and provider clock'
$verifiedRows[0].Clock += 1
foreach ($row in $verifiedRows) { $row.Clock += 10000000; $row.CpuTime += 1000000 }
$skew=Get-HostedPoint $verifiedRows $meta[0..2] $target $state 10 4
Assert-Hosted ($null -eq $skew.cpuPct -and $null -eq $skew.cpuSpan100ns) 'A skewed provider cannot report a common family interval'
$third=Get-HostedPoint @($rows[0],$rows[2]) @() $target $state 10 4
Assert-Hosted ($third.processes -eq 2 -and $null -eq $third.cpuPct) 'Survivor counted, interrupted CPU unavailable'
$reuse=Get-HostedPoint @((New-HostedRow 10 1 51)) @() $target $state 10 4
Assert-Hosted (!$reuse.owner) 'Owner PID reuse'
$missing=Get-HostedPoint @() $meta $target $state 0 4
Assert-Hosted ($missing.missingRows -eq 2) 'CIM appeared after PerfProc'
Assert-Hosted ($missing.missingAppRows -eq 1 -and $missing.missingWebRows -eq 1) 'Distinguish new applications from new profiled browsers'
$empty=Get-HostedPoint @() @() $target $state 0 4
Assert-Hosted (!$empty.processes -and !$empty.owner -and $null -eq $empty.cpuPct) 'No process left'
Assert-Hosted (Test-HostedQuiet $empty) 'Empty, readable drain'
Assert-Hosted (!(Test-HostedQuiet $missing)) 'Late counter rows prevent a clean exit'
$unreadable=Get-HostedPoint @() @((New-HostedMeta 18 'msedgewebview2.exe' '' '')) $target $state 0 4
Assert-Hosted (!(Test-HostedQuiet $unreadable) -and !$unreadable.processes -and !$unreadable.ambiguous) 'Unidentified WebView is not claimed and precludes proof of exit'
$writer=[IO.StringWriter]::new()
Write-HostedRecord ([ordered]@{kind='tick';phase='visible';atMs=100;readMs=2;failure=$null;point=$first})
Assert-Hosted ($writer.ToString() -notmatch 'NEVER_LOG|fixture|\.exe|command|pid|webview2|ProcessId|C:\\') 'No transient metadata'
$writer.Dispose()
$failed=$false
try { $null=Get-HostedPoint @($rows[0],$rows[0]) @() $target $state 10 4 } catch { $failed=$true }
Assert-Hosted $failed 'Duplicate ID blocks snapshot'
$v2 = @(
    New-HostedRow 101 1 1 'app:101'
    New-HostedRow 102 101 2 'msedge:102'
    New-HostedRow 103 101 3 'msedgewebview2:103'
    New-HostedRow 104 101 4 'conhost_104'
)
$classified = @(Get-NekoProcessSample $v2 @((New-HostedMeta 101 $target.Name $target.Application)) $target @{ Previous=@{}; Serial=0 } 4)
Assert-Hosted (@($classified | Where-Object { $_.role -eq 'external' -and $_.shared }).Count -eq 1) 'PID-suffixed external browser stays separate'
Assert-Hosted (@($classified | Where-Object { $_.role -eq 'unknown' -and !$_.shared }).Count -eq 1) 'PID-suffixed WebView2 child has no trustworthy browser role'
Assert-Hosted (@($classified | Where-Object { $_.role -eq 'shell' -and !$_.shared }).Count -eq 1) 'PID-suffixed shell'
$state = @{Previous=@{};Serial=0;KeysAtLastTick='';OwnerKey=''}
$early=Get-HostedPoint $v2[0,2] @() $target $state 101 4
Assert-Hosted ($early.web -eq 1 -and $early.unknownWeb -eq 1 -and !$early.webHosts -and !$early.renderers) 'Missing command line cannot prove a host'
$lateMeta = New-HostedMeta 103 'msedgewebview2.exe' 'C:\other' '--type=renderer'
$late=Get-HostedPoint $v2[0,2] @($lateMeta) $target $state 101 4
Assert-Hosted ($late.renderers -eq 1 -and !$late.webHosts -and !$late.unknownWeb) 'Current role metadata replaces early uncertainty'
$writer=[IO.StringWriter]::new()
$run=@{State=$state;Clock=[Diagnostics.Stopwatch]::StartNew()}
& {
    function Get-NekoRawCounters { throw 'SYNTHETIC_FAILURE_NEVER_LOG' }
    Add-HostedTick $run 'visible' 0
}
$miss=$writer.ToString() | ConvertFrom-Json
Assert-Hosted ($miss.failure -eq 'counters' -and $null -eq $miss.point -and $miss.phaseStartMs -eq 0 -and $writer.ToString() -notmatch 'NEVER_LOG') 'Counter failure is redacted'
$writer.Dispose()
$orphan=Get-HostedPoint @($v2[2]) @() $target $state 0 4
Assert-Hosted ($orphan.cachedWeb -eq 1 -and $orphan.renderers -eq 1 -and $null -eq $orphan.cpuPct) 'Detached renderer survives a failed snapshot without a CPU delta'
$foreignMeta=New-HostedMeta 103 'msedgewebview2.exe' 'C:\other' '--user-data-dir="C:\private fixture\webview2"'
$foreign=Get-HostedPoint $v2[0,2] @($foreignMeta) $target $state 101 4
Assert-Hosted ($foreign.conflicts -eq 1 -and $foreign.ambiguous -eq 1 -and !$foreign.web -and $foreign.processes -eq 1) 'An explicit foreign profile overrides cached and parent-based ownership'
$state = @{Previous=@{};Serial=0;KeysAtLastTick='';OwnerKey=''}
$idRow = New-HostedRow 103 0 $raw[0].Start 'msedgewebview2'
$idMeta = New-HostedMeta 103 'msedgewebview2.exe' 'C:\other' '--user-data-dir="C:\private fixture\webview"'
$idMeta | Add-Member CreationDate ([datetime]::FromFileTimeUtc($idRow.Start + 10000))
$recycled=Get-HostedPoint @($idRow) @($idMeta) $target $state 0 4
Assert-Hosted ($recycled.staleRows -eq 1 -and !$recycled.web -and !(Test-HostedQuiet $recycled)) 'PID reuse between PerfProc and CIM is not ownership'
$state.OwnerStart=$idMeta.CreationDate
$staleMain=Get-HostedPoint @($idRow) @() $target $state 103 4
Assert-Hosted (!$staleMain.owner -and $staleMain.staleRows -eq 1 -and !$state.OwnerKey) 'No synthetic owner before creation matches'
$earlier=New-HostedMeta 999 'msedgewebview2.exe' '' ''
$earlier | Add-Member CreationDate ([datetime]::FromFileTimeUtc($idRow.Start))
$background=Get-HostedPoint @() @($earlier) $target $state 0 4
Assert-Hosted ((Test-HostedQuiet $background) -and !$background.unreadableWeb) 'A browser predating the isolated owner does not block exit'
$state.OwnerStart=[datetime]::FromFileTimeUtc($idRow.Start - 10000)
$idMeta.CreationDate=[datetime]::FromFileTimeUtc($idRow.Start)
$matching=Get-HostedPoint @($idRow) @($idMeta) $target $state 0 4
Assert-Hosted ($matching.profileHosts -eq 1 -and !$matching.staleRows) 'Matching creation time verifies an isolated detached browser'
$folder=[IO.Directory]::CreateTempSubdirectory('neko-hosted-test-')
try {
    $launch=New-HostedStartInfo $target.Application 'Tauri' $folder.FullName
    Assert-Hosted (!$launch.UseShellExecute -and $launch.RedirectStandardOutput -and $launch.RedirectStandardError) 'No inherited streams'
    Assert-Hosted ($launch.Environment['NEKO_NEXT_HOME'] -eq $folder.FullName) 'Temporary profile'
    Assert-Hosted ($launch.Environment['APPDATA'] -ne $launch.Environment['TEMP'] -and $launch.Environment['LOCALAPPDATA'] -ne $launch.Environment['APPDATA']) 'Distinct cache and temporary folders'
    foreach ($path in 'APPDATA','LOCALAPPDATA','TEMP','TMP') {
        Assert-Hosted ([IO.Path]::GetDirectoryName($launch.Environment[$path]) -eq $folder.FullName) 'All writable locations inside fixture'
    }
    Assert-Hosted (!$launch.Environment.ContainsKey('GITHUB_TOKEN') -and !$launch.Environment.ContainsKey('NODE_OPTIONS')) 'No inherited credentials or debugging'
    Assert-Hosted ($launch.Environment['WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS'] -match 'MAP \* ~NOTFOUND') 'WebView2 lookup disabled'
    $other=New-HostedStartInfo 'NekoNextElectron.exe' 'Electron' $folder.FullName
    Assert-Hosted ($other.ArgumentList -contains '--disable-background-networking') 'Electron background traffic disabled'
    Assert-Hosted ($other.ArgumentList -contains ('--user-data-dir=' + (Join-Path $folder.FullName 'runtime'))) 'Explicit Chromium profile from process creation'
    Assert-Hosted ($other.Environment['NEKO_NEXT_HOME'] -eq $folder.FullName -and !$other.Environment.ContainsKey('GITHUB_TOKEN')) 'Isolated Electron application home'
    $native=New-HostedStartInfo 'NekoNextNative.exe' 'Native' $folder.FullName
    Assert-Hosted (!$native.ArgumentList.Count) 'Native has no switches'
} finally { $folder.Delete($true) }
$names=@('Tauri','Native','Electron')
Assert-Hosted (((Get-HostedOrder $names 2) -join ',') -eq 'Native,Electron,Tauri') 'Second order'
Assert-Hosted (((Get-HostedOrder $names 3) -join ',') -eq 'Electron,Tauri,Native') 'Third order'
Assert-Hosted (((Get-HostedOrder @('Tauri','Electron') 3) -join ',') -eq 'Tauri,Electron') 'Two candidates'
Write-Host "Passed $checks hosted synthetic checks."
