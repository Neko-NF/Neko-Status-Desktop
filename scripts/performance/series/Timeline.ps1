# All action timers start before sending a message or creating a process.
# PowerShell collects the tree independently of the C# window and UIA clocks.
function Get-SeriesPlan([ValidateSet('Probe','Full','Soak')]$Mode, [ValidateSet('default','common')]$Group, [int]$Round) {
    $common = $Group -eq 'common'
    if ($Round -lt 1 -or $Round -gt 3 -or ($Round -ne 1 -and $Mode -ne 'Full') -or ($Mode -eq 'Soak' -and !$common)) {
        throw 'Invalid schedule'
    }
    $plan = @{ Idle=0; Active=0; Hidden=0; Phase='tray'; Cycles=1; Recoveries=0; Grace=24000 }
    if ($Mode -eq 'Probe') {
        if ($common) { $plan.Active = 6000 } else { $plan.Idle = 6000 }
        $plan.Hidden = 6000
    } elseif ($Mode -eq 'Soak') {
        $plan.Phase = 'resident'
        $plan.Hidden = 3600000
    } elseif ($Round -eq 1) {
        $plan.Idle = 300000
        $plan.Hidden = 900000
        if ($common) {
            $plan.Active = 600000
            $plan.Cycles = 30
            $plan.Recoveries = 3
        }
    }
    return $plan
}

function Write-SeriesAction($Run, [string]$Phase, [long]$Ms, [long]$VisibleMs = -1) {
    Write-HostedRecord ([ordered]@{
        kind='action'; phase=$Phase; ms=$Ms; visibleMs=$VisibleMs; atMs=$Run.Clock.ElapsedMilliseconds
    })
}

function Wait-SeriesTask($Run, [string]$Phase, $Watch, $Pending) {
    do {
        $started = $Watch.ElapsedMilliseconds
        Add-HostedTick $Run $Phase
        if ($Watch.ElapsedMilliseconds -gt 45000) { throw 'Task exceeded time limit' }
        $delay = [math]::Max(0L, $script:periodMs - ($Watch.ElapsedMilliseconds - $started))
    } until ($Pending.Wait([int]$delay))
}

function Get-SeriesWindow($Run, [bool]$Shown) {
    $frame = [Neko.Series.Window]::Inspect($Run.Owner, $Run.Variant)
    if ($frame.Minimized -or $frame.Visible -ne $Shown) { throw 'Window state changed' }
    return $frame
}

function Confirm-SeriesWindow($Run, [bool]$Shown) {
    $frame = Get-SeriesWindow $Run $Shown
    if ($Shown -and ($frame.Width -ne $Run.Width -or $frame.Height -ne $Run.Height -or $frame.Dpi -ne $Run.Dpi)) {
        throw 'Display conditions changed'
    }
}

function Measure-SeriesReady($Run, $Watch, [string]$Phase, [string]$Mode) {
    $Run.Stage = $Phase + '-provider'
    $address = if ($Mode -eq 'Pair') { $Run.Origin } else { '' }
    $pending = Start-NekoInteraction -Owner $Run.Owner -Program $Run.Program -Variant $Run.Variant -Mode $Mode -Watch $Watch -Origin $address
    Wait-SeriesTask $Run $Phase $Watch $pending
    $result = Wait-NekoInteraction -Task $pending
    if (!$result.Ok) {
        if ($result.Stage -cmatch '^[a-zA-Z0-9-]{1,54}$') { $Run.Stage = $Phase + '-' + $result.Stage }
        throw 'Control not ready'
    }
    if ($result.VisibleMs -lt 0 -or $result.ReadyMs -lt $result.VisibleMs) { throw 'Invalid readiness time' }
    Write-SeriesAction $Run $Phase $result.ReadyMs $result.VisibleMs
    $Run.Stage = $Phase + '-geometry'
    $frame = Get-SeriesWindow $Run $true
    if ($Run.Group -eq 'common') {
        if ($frame.Width -ne 1200 -or $frame.Height -ne 720) {
            $frame = [Neko.Series.Window]::Fit($Run.Owner, $Run.Variant, 1200, 720)
        }
        if ($frame.Width -ne 1200 -or $frame.Height -ne 720) { throw 'Inconsistent client size' }
    }
    if ($frame.Width -lt 1 -or $frame.Height -lt 1 -or $frame.Dpi -lt 1) { throw 'Invalid client size' }
    $Run.Width = $frame.Width
    $Run.Height = $frame.Height
    $Run.Dpi = $frame.Dpi
    $Run.Frames.Add([ordered]@{
        phase=$Phase; width=$frame.Width; height=$frame.Height; dpi=$frame.Dpi
        screenWidth=$frame.ScreenWidth; screenHeight=$frame.ScreenHeight; verifiedMs=$result.ElapsedMs
    })
}

function Measure-SeriesPeriod($Run, [string]$Phase, [int]$Duration, [bool]$Shown) {
    if ($Duration -le 0) { return }
    $Run.Stage = $Phase
    $measured = $Phase -in @('idle','active','tray','resident')
    $before = Invoke-SeriesService $Run
    $confirmations = [Collections.Generic.List[long]]::new()
    $track = $measured -and $Run.Group -eq 'common'
    $begin = $Run.Clock.ElapsedMilliseconds
    $next = 0L
    while ($true) {
        $elapsed = $Run.Clock.ElapsedMilliseconds - $begin
        if ($next -gt $elapsed) { Start-Sleep -Milliseconds ($next - $elapsed); continue }
        if (!$measured -and $elapsed -ge $Duration) { break }
        Confirm-SeriesWindow $Run $Shown
        if ($measured) {
            Add-HostedTick $Run $Phase $begin
            if ($track) {
                # Check the separate loopback service, never the measured
                # client. Retain only arrival offsets to detect silent gaps.
                $observed = (Invoke-SeriesService $Run).confirmed - $before.confirmed
                if ($observed -gt 1000) { throw 'Unexpected report volume' }
                while ($confirmations.Count -lt $observed) {
                    $confirmations.Add($Run.Clock.ElapsedMilliseconds - $begin)
                }
            }
            if ($elapsed -ge $Duration) { break }
        } else { Add-HostedTick $Run $Phase }
        $after = $Run.Clock.ElapsedMilliseconds - $begin
        $next = [long][math]::Min($Duration, ([math]::Floor($after / $script:periodMs) + 1) * $script:periodMs)
    }
    Confirm-SeriesWindow $Run $Shown
    if ($measured) {
        $afterCounts = if ($track) { $Run.Counts } else { Invoke-SeriesService $Run }
        $difference = Get-SeriesDifference $before $afterCounts
        Write-HostedRecord ([ordered]@{
            kind='phase'; name=$Phase; startMs=$begin; durationMs=$Duration; atMs=$Run.Clock.ElapsedMilliseconds
            counts=$difference; confirmedMs=$confirmations
        })
    }
}

function Measure-SeriesCycle($Run, $Plan, [int]$Number) {
    $Run.Stage = 'hide'
    $watch = [Diagnostics.Stopwatch]::StartNew()
    [Neko.Series.Window]::Hide($Run.Owner, $Run.Variant)
    $pending = [Neko.Series.Window]::WaitHidden($Run.Owner, $Run.Variant, $watch)
    Wait-SeriesTask $Run 'hide' $watch $pending
    Write-SeriesAction $Run 'hide' $pending.GetAwaiter().GetResult()
    if ($Number -eq 1) {
        $hidden = Invoke-SeriesService $Run
        Measure-SeriesPeriod $Run 'grace' $Plan.Grace $false
        Measure-SeriesPeriod $Run $Plan.Phase $Plan.Hidden $false
        $Run.Stage = 'background'
        if ($Run.Group -eq 'common' -and (Invoke-SeriesService $Run).confirmed -le $hidden.confirmed) {
            throw 'No background acknowledgement'
        }
    } else {
        # Mix short turns with three more complete window teardown cycles.
        $delay = if ($Number % 10 -eq 0) { $Plan.Grace } else { 2500 }
        Measure-SeriesPeriod $Run 'cycle' $delay $false
    }
    $Run.Stage = 'reopen'
    $mode = if ($Run.Group -eq 'common') { 'Active' } else { 'Ready' }
    $watch = [Diagnostics.Stopwatch]::StartNew()
    $Run.Forward = [Neko.Hosted.Desktop]::Launch($Run.Info)
    Measure-SeriesReady $Run $watch 'reopen' $mode
    $Run.Stage = 'forward'
    if (!$Run.Forward.WaitForExit(8000) -or $Run.Forward.ExitCode -ne 0) { throw 'Forwarding failed' }
    $Run.Forwards++
    $Run.Forward.Dispose()
    $Run.Forward = $null
    Measure-SeriesPeriod $Run 'cycle' 2000 $true
}

function Measure-SeriesRecovery($Run) {
    $Run.Stage = 'outage'
    $before = Invoke-SeriesService $Run 'offline'
    Measure-SeriesPeriod $Run 'outage' 12500 $true
    $cut = Invoke-SeriesService $Run 'online'
    $watch = [Diagnostics.Stopwatch]::StartNew()
    if (($cut.reports + $cut.authorizations -le $before.reports + $before.authorizations) -or
        $cut.confirmed -ne $before.confirmed) { throw 'No failed exchange observed' }
    $Run.Stage = 'recover'
    $next = 0L
    do {
        Confirm-SeriesWindow $Run $true
        if ($watch.ElapsedMilliseconds -ge $next) {
            Add-HostedTick $Run 'recover'
            $next = $watch.ElapsedMilliseconds + $script:periodMs
        }
        $counts = Invoke-SeriesService $Run
        if ($counts.confirmed -gt $cut.confirmed) {
            Write-SeriesAction $Run 'recover' $watch.ElapsedMilliseconds
            # Wait until the response is processed and the retry state reset.
            Measure-SeriesPeriod $Run 'settle' 2000 $true
            return
        }
        Start-Sleep -Milliseconds 100
    } until ($watch.ElapsedMilliseconds -gt 80000)
    throw 'No acknowledgement after recovery'
}
