#requires -Version 7.4
# Synthetic only. Does not query Windows, start Neko, modify startup or call any live endpoint.
$ErrorActionPreference = 'Stop'
. "$PSScriptRoot/ProcessTree.ps1"
. "$PSScriptRoot/Run.ps1"
$checks = 0
function Assert-That($Ok, [string] $Reason) {
    if (!$Ok) { throw $Reason }
    ++$script:checks
}
foreach ($file in Get-ChildItem "$PSScriptRoot/*.ps1") {
    $errors = $null
    $null = [Management.Automation.Language.Parser]::ParseFile($file.FullName, [ref]$null, [ref]$errors)
    Assert-That (!$errors.Count) "PowerShell syntax in $($file.Name)"
}
. "$PSScriptRoot/ProcessCounters.ps1"
Assert-That ((Get-Command Get-NekoRawCounters).CommandType -eq 'Function') 'PerfProc enumerator loaded'

function Row($Id, $Parent, $Start, $Instance = 'unrelated') {
    [pscustomobject]@{
        Id = $Id; Parent = $Parent; Start = $Start; Instance = $Instance
        PrivateWorkingSet = 300000; PrivateBytes = 500000; Threads = 4; Handles = 77
        CpuTime = 5000000L; Clock = 133000000000000000L
    }
}
function Meta($Id, $Name, $Path, $Command = '') {
    [pscustomobject]@{ ProcessId = $Id; Name = $Name; ExecutablePath = $Path; CommandLine = $Command }
}

$private = 'FAKE_DO_NOT_LOG'
$target = @{
    Application = 'C:\lab\App.exe'; Name = 'App.exe'
    Agent = 'C:\lab\resources\NekoPresenceAgent.exe'; AgentName = 'NekoPresenceAgent.exe'
    WebViewDataDir = 'C:\lab\my profile'
}
$rows = @(
    Row 6 5 33 'msedgewebview2#1'
    Row 5 10 32 'msedgewebview2'
    Row 10 0 30 'App'
    Row 2 10 31 'App#2'
    Row 3 2 32 'powershell#1'
    Row 4 0 20 'NekoPresenceAgent'
    Row 7 0 40 'msedgewebview2#3'
    Row 8 0 41 'msedgewebview2#4'
    Row 9 0 42 'msedgewebview2#5'
    Row 11 0 43 'App#3'
    Row 12 10 12 'stale-child'
    Row 13 10 35 'msedge'
    Row 14 0 21 'msedge'
    Row 15 0 50 'App#4'
)
$meta = @(
    Meta 10 'App.exe' $target.Application $private
    Meta 2 'App.exe' $target.Application "--type=gpu-process $private"
    Meta 4 'NekoPresenceAgent.exe' $target.Agent '--background'
    Meta 5 'msedgewebview2.exe' 'C:\other\msedgewebview2.exe' '--webview-exe-name=App.exe'
    Meta 6 'msedgewebview2.exe' 'C:\other\msedgewebview2.exe' '--type=renderer'
    Meta 7 'msedgewebview2.exe' 'C:\other\msedgewebview2.exe' '--user-data-dir="C:\lab\my profile\" --type=utility'
    Meta 8 'msedgewebview2.exe' 'C:\other\msedgewebview2.exe' '--user-data-dir="C:\lab\my profile2"'
    Meta 9 'msedgewebview2.exe' 'C:\other\msedgewebview2.exe' '--webview-exe-name=App.exe'
    Meta 11 'App.exe' 'C:\other\App.exe' $private
    Meta 15 'App.exe' $null
)
$state = @{ Previous = @{}; Serial = 0 }
$first = @(Get-NekoProcessSample $rows $meta $target $state 4)
$owned = @($first | Where-Object { !$_.shared })
$shared = @($first | Where-Object shared)
Assert-That ($owned.Count -eq 7) 'Exact app, independent agent, descendants and isolated WebView only'
Assert-That ($shared.Count -eq 3) 'Unknown path, external browser and ambiguous profile must be separate'
foreach ($role in 'host','gpu','agent','shell','webview-host','webview-renderer','webview-utility') {
    Assert-That ($owned.role -contains $role) "Missing $role"
}
Assert-That (!($first | Where-Object { $null -ne $_.cpuPct })) 'First CPU delta is unknown'
$serialized = ConvertTo-Json $first
Assert-That ($serialized -notmatch 'FAKE_DO_NOT_LOG|App\.exe|CommandLine|ProcessId|Clock|Path|my profile') 'No sensitive fields at rest'
$old = $state.Previous['6@33'].Serial
$survivor = Row 6 5 33 'msedgewebview2#12'
$survivor.Clock += 10000000
$survivor.CpuTime += 4000000
$second = @(Get-NekoProcessSample @($survivor,(Row 10 0 99 'App')) @() $target $state 4)
Assert-That ($second.Count -eq 1 -and $second[0].instance -eq $old) 'A process can outlive its parent and its instance name may change'
Assert-That ($second[0].cpuPct -eq 10) 'CPU must be normalized to logical processors'
$third = @(Get-NekoProcessSample @((Row 6 0 112 'other'),(Row 17 0 111 'App')) @((Meta 17 'App.exe' $target.Application)) $target $state 4)
Assert-That ($third.Count -eq 1 -and $third[0].role -eq 'host' -and $third[0].instance -ne $old) 'PID recycling and app restart'
$failed = $false
try { $null = Get-NekoProcessSample @($survivor,$survivor) @() $target $state 4 } catch { $failed = $true }
Assert-That $failed 'Duplicate PID is a bad snapshot'

# Profiles are interpreted identically by the standalone and hosted collector.
$descendants = @(
    Row 31 0 100 'App'
    Row 32 31 110 'msedgewebview2'
    Row 33 32 120 'powershell'
    Row 34 0 115 'msedgewebview2#1'
)
$foreign = @(
    Meta 31 $target.Name $target.Application
    Meta 32 'msedgewebview2.exe' 'C:\other' '--user-data-dir="C:\lab\my profile2" --type=renderer'
    Meta 34 'msedgewebview2.exe' 'C:\other' '--user-data-dir="C:\lab\my profile"junk'
)
$state = @{Previous=@{};Serial=0}
$family = @(Get-NekoProcessSample $descendants $foreign $target $state 4)
Assert-That ($family.Count -eq 2 -and @($family | Where-Object shared).Count -eq 1) 'A foreign profile blocks attribution of its entire branch'
Assert-That ($state.Previous.ContainsKey('32@110') -and !$state.Previous.ContainsKey('34@115')) 'Detached malformed profile never matches'
$foreign[1].CommandLine = ''
$family = @(Get-NekoProcessSample $descendants $foreign $target $state 4)
Assert-That ($family.Count -eq 2 -and @($family | Where-Object shared).Count -eq 1) 'A lost command cannot silently resolve an explicit conflict'
$foreign[1].CommandLine = '"--user-data-dir=C:\lab\my profile\EBWebView" --type=renderer'
$family = @(Get-NekoProcessSample $descendants $foreign $target $state 4)
Assert-That ($family.Count -eq 3 -and $family.role -contains 'webview-renderer' -and $family.role -contains 'shell') 'An exact profile reestablishes the branch'
Assert-That ((ConvertTo-Json $family) -notmatch 'Source|Serial|Span|EBWebView|CommandLine|my profile') 'Attribution details remain local'
$failed = $false
try { $null = Get-NekoProcessSample $descendants @($foreign[0],$foreign[0]) $target $state 4 } catch { $failed = $true }
Assert-That $failed 'Duplicate metadata identities are ambiguous'
$failed = $false
$descendants[0].CpuTime = -1
try { $null = Get-NekoProcessSample $descendants $foreign $target $state 4 } catch { $failed = $true }
Assert-That $failed 'Missing CPU time cannot become an idle sample'

$temp = [IO.Directory]::CreateTempSubdirectory('neko-perf-test-')
try {
    $spec = Get-Content "$PSScriptRoot/example.json" -Raw | ConvertFrom-Json -AsHashtable
    $spec.installDir = $temp.FullName
    $spec.application = Join-Path $spec.installDir "$private.exe"
    $spec.Remove('agent')
    $spec.extra = $private
    [IO.File]::WriteAllBytes($spec.application, [byte[]](1,2,3))
    $recipe = Get-NekoRecipe $spec
    Assert-That ((Get-NekoInstallSize $spec.installDir) -eq 3) 'Release size must be counted in bytes'
    Assert-That ((ConvertTo-Json $recipe.Public) -notmatch $private) 'Do not persist paths or unrecognized settings'
    $synthetic = $recipe.Public
    $synthetic.system = @{ logical = 4; cores = 2; family = 6; architecture = 9; maxMHz = 4000; ramMiB = 8192; powerShell = '7.4.0'; build = '10.0.19045' }
    $synthetic.scenario = 'tray'
    $synthetic.round = 1
    $synthetic.collector = 'a' * 64
    $synthetic.installBytes = 3
    $synthetic.durationSeconds = 1
    $synthetic.warmupSeconds = 0
    $synthetic.periodMs = 250
    $fakeCounters = @(Row 1 0 1 'App')
    $fakeMeta = @(Meta 1 'App.exe' $spec.application $private)
    $out = Join-Path $temp.FullName 'synthetic.jsonl'
    Write-NekoRecording $out $recipe 0 { $fakeCounters } { $fakeMeta }
    $lines = Get-Content -LiteralPath $out
    Assert-That ($lines.Count -ge 3 -and !($lines -match $private)) 'End-to-end JSONL is redacted'
    Assert-That (($lines[-1] | ConvertFrom-Json).elapsedMs -ge 1000) 'The duration is measured'
    $summary = node "$PSScriptRoot/report.mjs" $temp.FullName | ConvertFrom-Json
    Assert-That ($LASTEXITCODE -eq 0 -and $summary.runs[0].active -gt 0) 'Node must read actual PowerShell output'
    Assert-That ($summary.runs[0].warnings -contains 'short-duration') 'A synthetic short run is not evidence'
    $failed = $false
    try { Write-NekoRecording $out $recipe 0 {} {} } catch { $failed = $true }
    Assert-That $failed 'Never overwrite an existing recording'
    $spec.runtime = $private
    $failed = $false
    try { $null = Get-NekoRecipe $spec } catch { $failed = $true }
    Assert-That $failed 'Runtime must be a version number'
    foreach ($mode in 'cold','reopen') {
        $path = Join-Path $temp.FullName "$mode.jsonl"
        $head = @{ schema = 1; kind = 'run'; settings = @{ scenario = $mode; warmupSeconds = 0 } }
        Set-Content -LiteralPath $path -Value @((ConvertTo-Json $head -Compress),'{"kind":"tick","atMs":1}')
        $signal = @{ ready = $false }
        $probe = @{
            Run = $path; CycleMs = 0
            Activate = { $signal.ready = $true }; Probe = { $signal.ready }
            Hide = { $signal.ready = $false }; IsHidden = { !$signal.ready }
        }
        & "$PSScriptRoot/Measure-Interaction.ps1" @probe
        $data = Get-Content -Raw -LiteralPath ([IO.Path]::ChangeExtension($path,'latency.json')) | ConvertFrom-Json
        $expected = if ($mode -eq 'cold') { 1 } else { 30 }
        Assert-That ($data.method -eq 'probe' -and $data.milliseconds.Count -eq $expected) 'Every hide/show pair must complete'
    }
} finally {
    $temp.Delete($true)
}
Write-Host "Passed $checks PowerShell checks using synthetic inputs."
