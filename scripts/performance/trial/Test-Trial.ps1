#Requires -Version 7.4
# Offline. Never start a target program, read a profile or query the real desktop.
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
. "$PSScriptRoot/Driver.ps1"
foreach ($file in (Get-ChildItem -LiteralPath $PSScriptRoot -Filter '*.ps1')) {
    $errors = $null
    $null = [Management.Automation.Language.Parser]::ParseFile($file.FullName,[ref]$null,[ref]$errors)
    if ($errors.Length) { throw 'Invalid PowerShell' }
}
if ($IsWindows) { Initialize-Trial }
else { Add-Type -Path "$PSScriptRoot/Layout.cs" }
& {
    # Negative virtual screen coordinates, scaled controls, and an exact seam.
    $boxes = [double[][]]@(
        @(-900,0,-100,900), @(-1024,0,0,920), @(-870,8,-820,58), @(-875,830,-120,880),
        @(-850,200,-700,250), @(-700,200,-550,250), @(-550,200,-400,250), @(-400,200,-250,250)
    )
    if (![Neko.Interaction.TrialLayout]::Accept($boxes,192)) { throw 'Valid layout rejected' }
    foreach ($change in @(
        @(4,1,-55), @(4,1,40), @(5,0,-755), @(5,3,243), @(6,3,860), @(7,2,-85),
        @(1,3,859), @(2,2,[double]::NaN), @(4,0,[double]::NegativeInfinity)
    )) {
        $i,$j,$value = $change
        $saved = $boxes[$i][$j]
        $boxes[$i][$j] = $value
        if ([Neko.Interaction.TrialLayout]::Accept($boxes,192)) { throw 'Bad layout accepted' }
        $boxes[$i][$j] = $saved
    }
}
$info = [Diagnostics.ProcessStartInfo]::new((Get-Process -Id $PID).Path)
$info.UseShellExecute = $false
$info.RedirectStandardError = $true
$null = $info.Environment.Remove('GITHUB_ACTIONS')
foreach ($arg in '-NoProfile','-NonInteractive','-File',"$PSScriptRoot/Run.ps1") { $info.ArgumentList.Add($arg) }
$child = [Diagnostics.Process]::Start($info)
try {
    if (!$child.WaitForExit(15000) -or $child.ExitCode -ne 1 -or
        $child.StandardError.ReadToEnd().Trim() -cne 'Native trial incomplete at worker.') { throw 'Missing host guard' }
} finally { $child.Dispose() }

& {
    function Assert-TrialLayout($Run) {
        if ($Run.Stage -cne 'layout' -or $Run.Clock.ElapsedMilliseconds -ne 5000) { throw 'Layout timing' }
    }
    function Measure-HostedInterval($Run) { $Run.Clock.ElapsedMilliseconds += 5000 }
    function Confirm-SeriesWindow($Run, $Shown) { if (!$Shown) { throw 'Hidden fixture' } }
    function Start-TrialSwitch($Run, $Begin, $Count) {
        if ($Begin -ne 5000) { throw 'Missing settle time' }
        $samples = [long[][]]::new($Count)
        for ($i = 0; $i -lt $Count; $i++) {
            $samples[$i] = @((($i + 1) % 4), (500 + 2000 * $i), 100, 200, 1)
        }
        return [Threading.Tasks.Task]::FromResult[long[][]]($samples)
    }
    function Start-Sleep($Milliseconds) { $clock.ElapsedMilliseconds += $Milliseconds }
    function Add-HostedTick($Run, $Phase, $Begin) {
        $offset = $Run.Clock.ElapsedMilliseconds - $Begin
        if ($Phase -cne 'visible' -or $offset % 1000) { throw 'Invalid grid' }
        $times.Add($offset)
        # One slow read. No bursts of catch-up ticks.
        $Run.Clock.ElapsedMilliseconds += $(if ($offset -eq 1000) { 1240 } else { 12 })
    }
    $script:periodMs = 1000
    foreach ($scene in 'probe','switch') {
        $clock = @{ElapsedMilliseconds=0L}
        $times = [Collections.Generic.List[long]]::new()
        $script:writer = [IO.StringWriter]::new()
        Measure-TrialWindow @{ Clock=$clock } $scene
        $raw = $script:writer.ToString().TrimEnd() -split '\r?\n'
        if ($scene -ceq 'probe') {
            if ($raw.Length -ne 2 -or ($raw[0] | ConvertFrom-Json).radios -ne 4) { throw 'Missing preflight' }
        } elseif ($raw.Length -ne 1) { throw 'Repeated geometry query' }
        $record = $raw[-1] | ConvertFrom-Json
        $script:writer.Dispose()
        $count = if ($scene -ceq 'switch') { 90 } else { 4 }
        if ($times.Count -ne 2*$count -or $times[0] -or $times[2] -ne 3000 -or $times[-1] -ne 2000*$count -or
            $record.trace.Count -ne $count -or $record.trace[0].Count -ne 5) { throw 'Timing or trace mismatch' }
    }
}
Write-Host 'Offline trial checks passed.'
