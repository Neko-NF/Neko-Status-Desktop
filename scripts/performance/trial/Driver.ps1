#Requires -Version 7.4
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
. "$PSScriptRoot/../series/Driver.ps1"

function Initialize-Trial {
    # Same WPF implementation and private identity checks as interaction/Probe.ps1.
    Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes,WindowsBase
    $refs = @(
        foreach ($file in [IO.Directory]::GetFiles((Join-Path $PSHOME 'ref'),'*.dll')) {
            if ([IO.Path]::GetFileName($file) -notin 'WindowsBase.dll','UIAutomationClient.dll','UIAutomationTypes.dll') { $file }
        }
        foreach ($name in 'UIAutomationClient','UIAutomationTypes','WindowsBase') {
            [Reflection.Assembly]::Load([Reflection.AssemblyName]::new($name)).Location
        }
    )
    $source = @("$PSScriptRoot/../interaction/Workflow.cs","$PSScriptRoot/../interaction/Windows.cs",
        "$PSScriptRoot/Layout.cs","$PSScriptRoot/Trial.cs")
    Add-Type -Path $source -ReferencedAssemblies $refs
}

function Start-TrialSwitch($Run, $Begin, $Count) {
    [Neko.Interaction.Trial]::Switch($Run.Owner,$Run.Program,$Run.Clock,$Begin,$Count)
}

function Assert-TrialLayout($Run) {
    Confirm-SeriesWindow $Run $true
    $check = [Neko.Interaction.Trial]::Layout($Run.Owner,$Run.Program,$Run.Clock,$Run.Width,$Run.Height,$Run.Dpi)
    if (!$check.Wait(5000) -or !$check.Result) { throw 'Trial controls outside the visible panel' }
}

function Measure-TrialWindow($Run, $Scene) {
    $Run.Stage = 'settle'
    Measure-HostedInterval $Run 'settle' 5000 $true
    if ($Scene -eq 'probe') {
        $Run.Stage = 'layout'
        Assert-TrialLayout $Run
        Write-HostedRecord ([ordered]@{kind='layout'; radios=4; atMs=$Run.Clock.ElapsedMilliseconds})
    }
    $Run.Stage = 'visible'
    $count = switch ($Scene) { 'switch' { 90 } 'probe' { 4 } default { 0 } }
    $duration = if ($Scene -eq 'probe') { 8000 } else { 180000 }
    $pending = $null
    $begin = $Run.Clock.ElapsedMilliseconds
    if ($count) {
        $pending = Start-TrialSwitch $Run $begin $count
    }
    $next = 0L
    while ($true) {
        $elapsed = $Run.Clock.ElapsedMilliseconds - $begin
        if ($next -gt $elapsed) { Start-Sleep -Milliseconds ($next - $elapsed); continue }
        if ($pending -and $pending.IsFaulted) { $Run.Stage = 'selection'; throw 'Selection failed' }
        Confirm-SeriesWindow $Run $true
        Add-HostedTick $Run 'visible' $begin
        if ($elapsed -ge $duration) { break }
        $after = $Run.Clock.ElapsedMilliseconds - $begin
        $next = [long][math]::Min($duration, ([math]::Floor($after / $script:periodMs) + 1) * $script:periodMs)
    }
    Confirm-SeriesWindow $Run $true
    $Run.Stage = 'verification'
    $trace = @()
    if ($count) {
        if (!$pending.Wait(3000)) { throw 'Selection deadline' }
        $trace = $pending.GetAwaiter().GetResult()
    } else {
        $verified = [Neko.Interaction.Trial]::Verify($Run.Owner,$Run.Program,$Run.Clock,($Scene -eq 'home'))
        if (!$verified.Wait(5000) -or !$verified.Result) { throw 'Unexpected state' }
    }
    Write-HostedRecord ([ordered]@{
        kind='phase'; startMs=$begin; durationMs=$duration; atMs=$Run.Clock.ElapsedMilliseconds; trace=$trace
    })
}

function Invoke-Trial($Program, $Round, $Scene) {
    Assert-NekoInteractionHost
    Assert-SeriesSession
    $run = @{
        Filter="SessionId=$script:sessionId AND Name='NekoNextNative.exe'"
        State=@{ Previous=@{}; Serial=0; OwnerKey=''; KeysAtLastTick='' }
        Owner=$null; LastPoint=$null; Times=[ordered]@{}; Forward=$null
        Program=$Program; Variant='Native'; Group='default'; Stage='isolation'
        Clock=[Diagnostics.Stopwatch]::new(); Folder=$null; Unsafe=$false; Meter=$null; LastJob=$null
        Frames=[Collections.Generic.List[object]]::new()
    }
    $ok = $false
    Write-Host "Measuring $Round $Scene"
    Write-HostedRecord ([ordered]@{kind='start'; round=$Round; scene=$Scene})
    try {
        $run.Folder = [IO.Directory]::CreateTempSubdirectory('neko-hosted-')
        $run.Info = New-HostedStartInfo $Program 'Native' $run.Folder.FullName
        $run.Target = @{Name='NekoNextNative.exe'; Application=$Program; AgentName=''; Agent=''; WebViewDataDir=''}
        $run.Stage = 'accounting'
        $run.Meter = [Neko.Series.Accounting]::new()
        $run.Clock.Start()
        $run.Owner = [Neko.Hosted.Desktop]::Launch($run.Info)
        $run.Meter.Attach($run.Owner)
        $run.State.OwnerStart = $run.Owner.StartTime
        Measure-SeriesReady $run $run.Clock 'launch' 'Ready'
        if ($Scene -ne 'home') {
            $run.Stage = 'open'
            $watch = [Diagnostics.Stopwatch]::StartNew()
            $pending = [Neko.Interaction.Trial]::Open($run.Owner,$Program,$watch)
            Wait-SeriesTask $run 'open' $watch $pending
            Write-SeriesAction $run 'open' $pending.GetAwaiter().GetResult()
        }
        Measure-TrialWindow $run $Scene
        if ($Scene -eq 'home') {
            $run.Stage = 'hide'
            $watch = [Diagnostics.Stopwatch]::StartNew()
            [Neko.Series.Window]::Hide($run.Owner,'Native')
            $pending = [Neko.Series.Window]::WaitHidden($run.Owner,'Native',$watch)
            Wait-SeriesTask $run 'hide' $watch $pending
            Write-SeriesAction $run 'hide' $pending.GetAwaiter().GetResult()
            $run.Stage = 'grace'
            Measure-HostedInterval $run 'grace' 24000 $false
            $run.Stage = 'reopen'
            $watch = [Diagnostics.Stopwatch]::StartNew()
            $run.Forward = [Neko.Hosted.Desktop]::Launch($run.Info)
            Measure-SeriesReady $run $watch 'reopen' 'Ready'
            if (!$run.Forward.WaitForExit(8000) -or $run.Forward.ExitCode -ne 0) { throw 'Forward failed' }
        }
        $run.Stage = 'exit'
        $watch = [Diagnostics.Stopwatch]::StartNew()
        [Neko.Hosted.Desktop]::Notify($run.Owner,'Native',$true)
        Measure-HostedTransition $run 'exit' $watch
        Write-SeriesAction $run 'exit' $run.Times.exit
        if ($run.Owner.ExitCode -ne 0) { throw 'Client failed' }
        $run.Stage = 'drain'
        Wait-HostedDrain $run
        $ok = $true
    } finally {
        Stop-SeriesProcesses $run
        if ($run.Meter) { $run.Meter.Dispose() }
        if ($run.Unsafe) { $run.Stage = 'cleanup'; $ok = $false }
        Write-HostedRecord ([ordered]@{
            kind='end'; success=$ok; atMs=$run.Clock.ElapsedMilliseconds; frames=$run.Frames
            failure=if ($ok) { $null } else { $run.Stage }
        })
        if (!$ok) { Write-Host "Incomplete $Round $Scene at $($run.Stage)" }
    }
    if (!$ok) { throw 'Incomplete trial' }
}
