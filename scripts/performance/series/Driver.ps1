# Internal routines only. Series.ps1 enforces the isolated worker boundary.
. "$PSScriptRoot/../hosted/Driver.ps1"
. "$PSScriptRoot/../ProcessCounters.ps1"
. "$PSScriptRoot/../interaction/Probe.ps1"
. "$PSScriptRoot/Metadata.ps1"
. "$PSScriptRoot/Service.ps1"
. "$PSScriptRoot/Timeline.ps1"

function Assert-SeriesSession {
    $existing = @(Get-Process -Name NekoNextElectron,NekoNextNative,NekoNextTauri,NekoStatus,NekoPresenceAgent -ErrorAction SilentlyContinue)
    if ($existing.Count) { throw 'Unexpected client already running' }
}

function Close-SeriesClient($Run) {
    $Run.Stage = 'exit'
    $watch = [Diagnostics.Stopwatch]::StartNew()
    if ($Run.Variant -eq 'Baseline') {
        $marker = Join-Path $Run.Folder.FullName 'baseline.exit'
        [IO.File]::Open($marker,[IO.FileMode]::CreateNew).Dispose()
        [Neko.Series.Window]::Hide($Run.Owner, $Run.Variant)
    } else {
        [Neko.Hosted.Desktop]::Notify($Run.Owner, $Run.Runtime, $true)
    }
    $pending = [Neko.Hosted.Desktop]::Watch($Run.Owner, 'exit', $watch)
    Wait-SeriesTask $Run 'exit' $watch $pending
    Write-SeriesAction $Run 'exit' $pending.GetAwaiter().GetResult()
    if ($Run.Owner.ExitCode -ne 0) { throw 'Nonzero exit' }
    $Run.Stage = 'drain'
    Wait-HostedDrain $Run
    $Run.Stage = 'server'
    $counts = Invoke-SeriesService $Run
    if ($Run.Group -eq 'common') {
        if (!$counts.confirmed) { throw 'No acknowledgements' }
        if ($Run.Variant -eq 'Baseline' -and $counts.exits -ne 1) { throw 'Expected close receipt' }
        if ($Run.Variant -ne 'Baseline' -and $counts.exits) { throw 'Unexpected lifecycle on session shutdown' }
        if ($Run.Variant -ne 'Baseline' -and !$counts.authorizations) { throw 'Missing validation' }
    }
}

function Stop-SeriesProcesses($Run) {
    foreach ($proc in @($Run.Forward, $Run.Owner)) {
        if (!$proc) { continue }
        try {
            if (!$proc.HasExited) {
                $proc.Kill($true)
                if (!$proc.WaitForExit(5000)) { $Run.Unsafe = $true }
            }
        } catch { $Run.Unsafe = $true } finally { $proc.Dispose() }
    }
    if ($Run.Folder) {
        $timer = [Diagnostics.Stopwatch]::StartNew()
        while ([IO.Directory]::Exists($Run.Folder.FullName)) {
            try { [IO.Directory]::Delete($Run.Folder.FullName, $true) }
            catch {
                if ($timer.ElapsedMilliseconds -ge 20000) { $Run.Unsafe = $true; break }
                Start-Sleep -Milliseconds 250
            }
        }
    }
}

function Invoke-SeriesRound([string]$Program, [string]$Variant, [string]$Group, [int]$Round, [string]$Mode) {
    Assert-NekoInteractionHost
    Assert-SeriesSession
    $plan = Get-SeriesPlan $Mode $Group $Round
    $common = $Group -eq 'common'
    $baseline = $Variant -eq 'Baseline'
    $title = [IO.Path]::GetFileName($Program)
    $filter = "SessionId=$script:sessionId AND (Name='$title'"
    if ($Variant -eq 'Tauri') { $filter += " OR Name='msedgewebview2.exe'" }
    $filter += ')'
    $run = @{
        Filter=$filter; State=@{ Previous=@{}; Serial=0; OwnerKey=''; KeysAtLastTick='' }
        Owner=$null; LastPoint=$null; Times=[ordered]@{}; Forward=$null; Forwards=0
        Program=$Program; Variant=$Variant; Group=$Group; Counts=(Get-SeriesZero)
        Runtime=if ($Variant -in 'Baseline','Web','Electron') { 'Electron' } else { $Variant }
        Clock=[Diagnostics.Stopwatch]::new(); Service=$null; Folder=$null; Unsafe=$false; Stage='isolation'
        Meter=$null; LastJob=$null
        Frames=[Collections.Generic.List[object]]::new()
    }
    $success = $false
    $ownerExit = $null
    Write-HostedRecord ([ordered]@{ kind='start'; variant=$Variant; group=$Group; round=$Round })
    try {
        $run.Folder = [IO.Directory]::CreateTempSubdirectory('neko-hosted-')
        $run.Stage = 'fixture'
        Start-SeriesService $run
        $run.Stage = 'isolation'
        $run.Info = New-HostedStartInfo $Program $run.Runtime $run.Folder.FullName
        if ($baseline) {
            $run.Info.Environment['NEKO_BASELINE_HOSTED'] = '1'
            $run.Info.Environment['NEKO_BASELINE_ORIGIN'] = $run.Origin
            $run.Info.Environment['NEKO_BASELINE_MODE'] = $Group
        }
        $run.Target = @{
            Name=$title; Application=$Program; AgentName=''; Agent=''
            WebViewDataDir=if ($Variant -eq 'Tauri') { $run.Info.Environment['WEBVIEW2_USER_DATA_FOLDER'] } else { '' }
        }
        $run.Stage = 'accounting'
        $run.Meter = [Neko.Series.Accounting]::new()
        $run.Stage = 'launch'
        $first = if ($baseline -and $common) { 'Active' } else { 'Ready' }
        $run.Clock.Start()
        $run.Owner = [Neko.Hosted.Desktop]::Launch($run.Info)
        $run.Stage = 'accounting'
        $run.Meter.Attach($run.Owner)
        $run.Stage = 'launch'
        $run.State.OwnerStart = $run.Owner.StartTime
        Measure-SeriesReady $run $run.Clock 'launch' $first
        if (!$baseline -and $common) {
            Measure-SeriesReady $run ([Diagnostics.Stopwatch]::StartNew()) 'pair' 'Pair'
        }
        Measure-SeriesPeriod $run 'settle' 4500 $true
        Measure-SeriesPeriod $run 'idle' $plan.Idle $true
        Measure-SeriesPeriod $run 'active' $plan.Active $true
        for ($cycle = 1; $cycle -le $plan.Cycles; $cycle++) { Measure-SeriesCycle $run $plan $cycle }
        for ($attempt = 1; $attempt -le $plan.Recoveries; $attempt++) { Measure-SeriesRecovery $run }
        Close-SeriesClient $run
        $success = $true
    } catch {
        # Fixed failure categories only. A failed session is never retried or
        # dropped when calculating coverage, even if other programs succeed.
        $success = $false
    } finally {
        if ($run.Owner -and $run.Owner.HasExited) { $ownerExit = $run.Owner.ExitCode }
        if ($run.Service) {
            try { $null = Invoke-SeriesService $run }
            catch {
                if ($success) { $run.Stage = 'counts' }
                $success = $false
            }
            try { Stop-SeriesService $run }
            catch {
                if ($success) { $run.Stage = 'fixture-exit' }
                $success = $false
            }
        }
        Stop-SeriesProcesses $run
        if ($run.Meter) { $run.Meter.Dispose() }
        if ($run.Unsafe) {
            if ($success) { $run.Stage = 'cleanup' }
            $success = $false
        }
        Write-HostedRecord ([ordered]@{
            kind='end'; success=$success; atMs=$run.Clock.ElapsedMilliseconds; ownerExit=$ownerExit
            failure=if (!$success) { $run.Stage } else { $null }
            forwards=$run.Forwards; counts=$run.Counts
        })
        $script:metadata.windows.Add([ordered]@{
            variant=$Variant; group=$Group; round=$Round; frames=$run.Frames
        })
    }
    if ($run.Unsafe) { throw 'Incomplete cleanup' }
    if (!$success) { Write-Host "Incomplete $Variant $Group at $($run.Stage)" }
    return $success
}
