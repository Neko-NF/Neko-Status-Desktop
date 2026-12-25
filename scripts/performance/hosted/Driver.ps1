# Internal helpers. Only Compare.ps1 creates a runner context.
. "$PSScriptRoot/Projection.ps1"

function Get-HostedOrder([string[]]$Variants, [int]$Round) {
    for ($index = 0; $index -lt $Variants.Count; $index++) {
        $Variants[($index + $Round - 1) % $Variants.Count]
    }
}

function New-HostedStartInfo([string]$Program, [string]$Variant, [string]$Directory) {
    $info = [Diagnostics.ProcessStartInfo]::new($Program)
    $info.WorkingDirectory = $Directory
    $info.UseShellExecute = $false
    $info.RedirectStandardOutput = $true
    $info.RedirectStandardError = $true
    # Do not inherit CI credentials, WebView overrides or Electron debug switches.
    $info.Environment.Clear()
    foreach ($name in 'SystemDrive','SystemRoot','windir','OS','Path','PATHEXT','ComSpec','ProgramData',
        'ProgramFiles','ProgramFiles(x86)','ProgramW6432','CommonProgramFiles','CommonProgramFiles(x86)',
        'CommonProgramW6432','ALLUSERSPROFILE','NUMBER_OF_PROCESSORS','PROCESSOR_ARCHITECTURE',
        'PROCESSOR_IDENTIFIER','PROCESSOR_LEVEL','PROCESSOR_REVISION','PROCESSOR_ARCHITEW6432',
        'COMPUTERNAME','USERNAME','USERDOMAIN','SESSIONNAME','System32') {
        $value = [Environment]::GetEnvironmentVariable($name)
        if ($value) { $info.Environment[$name] = $value }
    }
    foreach ($name in 'USERPROFILE','NEKO_NEXT_HOME') {
        $info.Environment[$name] = $Directory
    }
    # Chromium derives relative cache locations from these variables. Keep
    # temp files and application state apart, all within this one fixture.
    foreach ($name in 'TEMP','APPDATA','LOCALAPPDATA') {
        $info.Environment[$name] = [IO.Directory]::CreateDirectory((Join-Path $Directory $name)).FullName
    }
    $info.Environment['TMP'] = $info.Environment['TEMP']
    $info.Environment['HOMEDRIVE'] = [IO.Path]::GetPathRoot($Directory).TrimEnd('\')
    $info.Environment['HOMEPATH'] = $Directory.Substring($info.Environment['HOMEDRIVE'].Length)
    # No fixture server, devtools, proxy auto-discovery or external lookup.
    # .localhost is used internally by the Tauri asset protocol.
    $switches = @('--disable-background-networking','--disable-component-update','--disable-sync','--no-pings',
        '--proxy-server=http://127.0.0.1:9','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE *.localhost')
    if ($Variant -eq 'Tauri') {
        $info.Environment['WEBVIEW2_USER_DATA_FOLDER'] = Join-Path $Directory 'webview'
        $info.Environment['WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS'] = ($switches | ForEach-Object {
            if ($_ -like '--host-resolver-rules=*') { '--host-resolver-rules="' + $_.Substring(22) + '"' } else { $_ }
        }) -join ' '
    } elseif ($Variant -eq 'Electron') {
        # Native Chromium startup uses the shell account before main.cjs can
        # relocate the profile. Keep the disposable runner's folder mapping
        # consistent while explicitly isolating Chromium and all app data.
        if ($IsWindows -and $env:RUNNER_ENVIRONMENT -eq 'github-hosted') {
            foreach ($name in 'USERPROFILE','APPDATA','LOCALAPPDATA','HOMEDRIVE','HOMEPATH') {
                $value = [Environment]::GetEnvironmentVariable($name)
                if ($value) { $info.Environment[$name] = $value }
            }
        }
        $info.ArgumentList.Add('--user-data-dir=' + (Join-Path $Directory 'runtime'))
        foreach ($switch in $switches) { $info.ArgumentList.Add($switch) }
    }
    return $info
}

function Write-HostedRecord($Item) {
    $script:writer.WriteLine((ConvertTo-Json -InputObject $Item -Depth 7 -Compress))
}

function Add-HostedTick($Run, [string]$Phase, [Nullable[long]]$PhaseStartMs = $null) {
    $at = $Run.Clock.ElapsedMilliseconds
    $failure = 'counters'
    $point = $null
    $meter = $Run['Meter']
    $accounting = $null
    if ($meter) {
        try {
            $usage = $meter.Read($Run.Clock)
            $accounting = [ordered]@{
                at100ns=$usage[0]; total100ns=$usage[1]; created=$usage[2]; active=$usage[3]; matched=$false
            }
        } catch { $accounting = $null }
    }
    try {
        $rows = Get-NekoRawCounters
        $failure = 'metadata'
        $meta = @(Get-CimInstance Win32_Process -Filter $Run.Filter -OperationTimeoutSec 3 -Property Name,ProcessId,ExecutablePath,CommandLine,CreationDate -ErrorAction Stop)
        $failure = 'projection'
        $ownerId = if ($Run.Owner.HasExited) { 0 } else { $Run.Owner.Id }
        $point = Get-HostedPoint $rows $meta $Run.Target $Run.State $ownerId $script:logical
        $failure = $null
    } catch {
        # Never include a CIM error, a command line, an instance name or a path.
        # Preserve PID + creation-time attribution across a missed provider
        # read. Break CPU continuity so no delta spans the missing sample.
        $Run.State.KeysAtLastTick = ''
    }
    $Run.LastPoint = $point
    if ($meter -and $accounting -and $point -and $point.processes -eq $accounting.active) {
        # Match the entire attributed set, not merely the count. Do not
        # expose the raw IDs, instance names or the job handle.
        [long[]]$owned = @(foreach ($key in $Run.State.Previous.Keys) {
            if (!$Run.State.Previous[$key].Shared) { [long]$key.Split('@')[0] }
        })
        $accounting.matched = $meter.Matches($owned)
    }
    $record = [ordered]@{
        kind='tick'; phase=$Phase; phaseStartMs=$PhaseStartMs; atMs=$at; readMs=($Run.Clock.ElapsedMilliseconds - $at)
        failure=$failure; point=$point
    }
    if ($meter) {
        $Run.LastJob = $accounting
        $record.job = $accounting
    }
    Write-HostedRecord $record
}

function Measure-HostedTransition($Run, [string]$Phase, $Watch) {
    $pending = [Neko.Hosted.Desktop]::Watch($Run.Owner, $Phase, $Watch)
    do {
        $started = $Watch.ElapsedMilliseconds
        Add-HostedTick $Run $Phase
        $wait = [math]::Max(0L, $script:periodMs - ($Watch.ElapsedMilliseconds - $started))
    } until ($pending.Wait([int]$wait))
    $Run.Times[$Phase] = $pending.GetAwaiter().GetResult()
}

function Measure-HostedInterval($Run, [string]$Phase, [int]$Duration, [bool]$Shown) {
    $begin = $Run.Clock.ElapsedMilliseconds
    $measured = $Phase -in @('visible','tray','again')
    $next = 0L
    while ($true) {
        $elapsed = $Run.Clock.ElapsedMilliseconds - $begin
        $delay = $next - $elapsed
        if ($delay -gt 0) { Start-Sleep -Milliseconds $delay; continue }
        if (!$measured -and $elapsed -ge $Duration) { break }
        if (![Neko.Hosted.Desktop]::Matches($Run.Owner, $Shown)) { throw 'Unexpected window state' }
        if ($measured) {
            # Sample both boundaries. N full CPU intervals need N+1 points.
            Add-HostedTick $Run $Phase $begin
            if ($elapsed -ge $Duration) { break }
        } else { Add-HostedTick $Run $Phase }
        # Skip missed periods. Never present a burst of catch-up samples.
        $after = $Run.Clock.ElapsedMilliseconds - $begin
        $next = [long][math]::Min($Duration, ([math]::Floor($after / $script:periodMs) + 1) * $script:periodMs)
    }
    if (![Neko.Hosted.Desktop]::Matches($Run.Owner, $Shown)) { throw 'Window state changed' }
}

function Wait-HostedDrain($Run) {
    $quiet = 0
    $clock = [Diagnostics.Stopwatch]::StartNew()
    while ($clock.ElapsedMilliseconds -lt 15000) {
        Add-HostedTick $Run 'drain'
        $point = $Run.LastPoint
        if ((Test-HostedQuiet $point) -and (!$Run['Meter'] -or
            ($Run.LastJob -and $Run.LastJob.matched -and !$Run.LastJob.active))) {
            if (++$quiet -ge 2) { $Run.Times.drain = $clock.ElapsedMilliseconds; return }
        } else { $quiet = 0 }
        Start-Sleep -Milliseconds $script:periodMs
    }
    throw 'Unaccounted descendants after shutdown'
}

function Invoke-HostedRound([string]$Program, [string]$Variant, [int]$Round) {
    $title = [IO.Path]::GetFileName($Program)
    $filter = "SessionId=$script:sessionId AND (Name='$title'"
    if ($Variant -eq 'Tauri') { $filter += " OR Name='msedgewebview2.exe'" }
    $filter += ')'
    $run = @{
        Filter=$filter; State=@{ Previous=@{}; Serial=0; OwnerKey=''; KeysAtLastTick='' }
        Owner=$null; LastPoint=$null; Times=[ordered]@{}
    }
    $forward = $null
    $folder = $null
    $stage = 'isolation'
    $success = $false
    $ownerExit = $null
    $forwardExit = $null
    Write-HostedRecord ([ordered]@{ kind='start'; variant=$Variant; round=$Round })
    try {
        $folder = [IO.Directory]::CreateTempSubdirectory('neko-hosted-')
        $info = New-HostedStartInfo $Program $Variant $folder.FullName
        $run.Target = @{
            Name=$title; Application=$Program; AgentName=''; Agent=''
            WebViewDataDir=if ($Variant -eq 'Tauri') { $info.Environment['WEBVIEW2_USER_DATA_FOLDER'] } else { '' }
        }
        $stage = 'launch'
        $run.Clock = [Diagnostics.Stopwatch]::StartNew()
        $run.Owner = [Neko.Hosted.Desktop]::Launch($info)
        $run.State.OwnerStart = $run.Owner.StartTime
        Measure-HostedTransition $run 'launch' $run.Clock
        $stage = 'visible'
        Measure-HostedInterval $run 'settle' 4000 $true
        Measure-HostedInterval $run 'visible' $script:steadyMs $true
        $stage = 'hide'
        $watch = [Diagnostics.Stopwatch]::StartNew()
        [Neko.Hosted.Desktop]::Notify($run.Owner, $Variant, $false)
        Measure-HostedTransition $run 'hide' $watch
        $stage = 'tray'
        Measure-HostedInterval $run 'grace' 24000 $false
        Measure-HostedInterval $run 'tray' $script:steadyMs $false
        $stage = 'reopen'
        $watch = [Diagnostics.Stopwatch]::StartNew()
        $forward = [Neko.Hosted.Desktop]::Launch($info)
        Measure-HostedTransition $run 'reopen' $watch
        if (!$forward.WaitForExit(8000) -or $forward.ExitCode -ne 0) { throw 'Forwarding failed' }
        $stage = 'again'
        Measure-HostedInterval $run 'resettle' 4000 $true
        Measure-HostedInterval $run 'again' $script:steadyMs $true
        $stage = 'exit'
        $watch = [Diagnostics.Stopwatch]::StartNew()
        [Neko.Hosted.Desktop]::Notify($run.Owner, $Variant, $true)
        Measure-HostedTransition $run 'exit' $watch
        if ($run.Owner.ExitCode -ne 0) { throw 'Nonzero owner exit' }
        $stage = 'drain'
        Wait-HostedDrain $run
        $success = $true
    } catch {
        # Stage names below are the entire error vocabulary of the recording.
        $success = $false
    } finally {
        if ($forward -and $forward.HasExited) { $forwardExit = $forward.ExitCode }
        if ($run.Owner -and $run.Owner.HasExited) { $ownerExit = $run.Owner.ExitCode }
        foreach ($proc in @($forward, $run.Owner)) {
            if (!$proc) { continue }
            try {
                if (!$proc.HasExited) { $proc.Kill($true); $null = $proc.WaitForExit(5000) }
            } catch { $success = $false } finally { $proc.Dispose() }
        }
        if ($folder) {
            $cleanup = [Diagnostics.Stopwatch]::StartNew()
            while ([IO.Directory]::Exists($folder.FullName)) {
                try { [IO.Directory]::Delete($folder.FullName, $true) }
                catch {
                    if ($cleanup.ElapsedMilliseconds -ge 20000) {
                        if ($success) { $stage = 'cleanup' }
                        $success = $false
                        break
                    }
                    Start-Sleep -Milliseconds 250
                }
            }
        }
        Write-HostedRecord ([ordered]@{
            kind='end'; times=$run.Times; ownerExit=$ownerExit; forwardExit=$forwardExit
            failure=if (!$success) { $stage } else { $null }
        })
    }
    if (!$success) { throw 'Incomplete round' }
}
