#Requires -Version 7.4
# No desktop, package, credentials or real application needed.
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
. "$PSScriptRoot/Driver.ps1"
$checks = 0
function Assert-SeriesTest([bool]$Check, [string]$Case) {
    if (!$Check) { throw "Synthetic check failed at $Case" }
    $script:checks++
}
function Assert-SeriesRejected([scriptblock]$Block, [string]$Case) {
    $rejected = $false
    try { $null = & $Block } catch { $rejected = $true }
    Assert-SeriesTest $rejected $Case
}

foreach ($file in (Get-ChildItem -LiteralPath $PSScriptRoot -Filter '*.ps1')) {
    $errors = $null
    $null = [Management.Automation.Language.Parser]::ParseFile($file.FullName,[ref]$null,[ref]$errors)
    Assert-SeriesTest ($errors.Count -eq 0) 'script-parse'
}
foreach ($command in 'Get-SeriesTools','Get-SeriesBinary','Get-SeriesScripts','Start-NekoInteraction',
    'Invoke-SeriesRound','Get-HostedPoint','Wait-HostedDrain','Get-NekoRawCounters','Measure-SeriesReady') {
    Assert-SeriesTest ([bool](Get-Command $command -CommandType Function)) 'loaded'
}
$scripts = Get-SeriesScripts
Add-Type -Path "$PSScriptRoot/Accounting.cs"
Assert-SeriesTest ([Neko.Series.Accounting].GetMethod('Read').ReturnType -eq [long[]]) 'job-reader'
& {
    $script:logical = 4
    function Get-NekoRawCounters { @() }
    function Get-CimInstance { @() }
    function Get-HostedPoint { [ordered]@{ processes=1 } }
    $fake = [pscustomobject]@{ Expected=27312897L }
    $fake | Add-Member ScriptMethod Read { param($clock) 10000L,25000L,2L,1L }
    $fake | Add-Member ScriptMethod Matches { param([long[]]$values)
        return $values.Length -eq 1 -and $values[0] -eq $this.Expected
    }
    $run = @{ Meter=$fake; Clock=@{ElapsedMilliseconds=1}; Filter=''; Target=@{}
        Owner=@{ HasExited=$false; Id=27312897 }; State=@{Previous=@{
            '27312897@340'=@{Shared=$false}; '7182915@30'=@{Shared=$true}
        }}
    }
    foreach ($match in $true,$false) {
        $script:writer = [IO.StringWriter]::new()
        try {
            Add-HostedTick $run 'tray' 0
            $json = $writer.ToString()
            $job = (ConvertFrom-Json -InputObject $json).job
            Assert-SeriesTest ($job.matched -eq $match -and $job.total100ns -eq 25000L) 'owned-job'
            Assert-SeriesTest ($json -notmatch '27312897|7182915|Expected') 'job-redaction'
        } finally { $writer.Dispose() }
        $fake.Expected = 5L
    }
}
Assert-SeriesTest ($scripts.Count -ge 20) 'tool-inventory'
foreach ($digest in $scripts.Values) { Assert-SeriesTest ($digest -cmatch '^[A-F0-9]{64}$') 'tool-digest' }
$steady = @{ Probe=120000L; Full=15000000L; Soak=18000000L }
foreach ($mode in 'Probe','Full','Soak') {
    $total = 0L
    foreach ($round in 1..3) {
        $order = @(Get-HostedOrder @('Baseline','Web','Electron','Tauri','Native') $round)
        Assert-SeriesTest ($order.Count -eq 5 -and ($order | Sort-Object -Unique).Count -eq 5) 'variants'
        foreach ($variant in $order) {
            foreach ($group in 'default','common') {
                if (($round -gt 1 -and $mode -ne 'Full') -or ($mode -eq 'Soak' -and $group -eq 'default')) {
                    Assert-SeriesRejected { Get-SeriesPlan $mode $group $round } 'forbidden'
                    continue
                }
                $plan = Get-SeriesPlan $mode $group $round
                $total += $plan.Idle + $plan.Active + $plan.Hidden
                Assert-SeriesTest ($plan.Grace -gt 20000) 'grace'
                if ($mode -eq 'Full' -and $round -eq 1 -and $group -eq 'common') {
                    Assert-SeriesTest ($plan.Cycles -eq 30 -and $plan.Recoveries -eq 3) 'stress'
                } else { Assert-SeriesTest ($plan.Cycles -eq 1 -and !$plan.Recoveries) 'short' }
            }
        }
    }
    Assert-SeriesTest ($total -eq $steady[$mode]) 'duration'
}
$zero = Get-SeriesZero
$serialized = ConvertTo-Json -InputObject $zero -Compress
$valid = Read-SeriesCounts $serialized
Assert-SeriesTest ($valid.Count -eq 8) 'eight-fields'
foreach ($bad in 'null','-1','1.0','false','"123"','10000001','[]','{}') {
    Assert-SeriesRejected { Read-SeriesCounts ($serialized.Replace(':0',':' + $bad)) } 'bad-value'
}
foreach ($bad in '[]','{}','',('x' * 513),$serialized.Replace('images','private'),$serialized.Replace('images','Images')) {
    Assert-SeriesRejected { Read-SeriesCounts $bad } 'unexpected-fields'
}
$valid.reports = 4
Assert-SeriesTest ((Get-SeriesDifference $zero $valid).reports -eq 4) 'delta'
Assert-SeriesRejected { Get-SeriesDifference $valid $zero } 'monotonic'
$writer = [IO.StringWriter]::new()
try {
    Write-SeriesAction @{ Clock=@{ ElapsedMilliseconds=413 } } 'launch' 370 110
    $action = ConvertFrom-Json -InputObject $writer.ToString()
    Assert-SeriesTest ($action.atMs -eq 413 -and $action.ms -eq 370 -and $action.visibleMs -eq 110) 'timer'
} finally { $writer.Dispose() }
foreach ($variant in 'Baseline','Native') {
    $context = @{ Variant=$variant; Group='default'; Folder=[IO.Directory]::CreateTempSubdirectory('neko-hosted-')
        Service=$null; Unsafe=$false; Counts=(Get-SeriesZero) }
    try {
        Start-SeriesService $context
        Assert-SeriesTest ($context.Origin -cmatch '^http://127\.0\.0\.1:\d+$') 'loopback'
        foreach ($command in 'counts','offline','online','counts') {
            $actual = Invoke-SeriesService $context $command
            Assert-SeriesTest ((ConvertTo-Json -InputObject $actual -Compress) -ceq $serialized) 'empty-fixture'
        }
        Assert-SeriesRejected { Invoke-SeriesService $context 'other' } 'non-command'
    } finally {
        Stop-SeriesService $context
        $context.Folder.Delete()
    }
    Assert-SeriesTest (!$context.Service -and !$context.Unsafe) 'fixture-exit'
}
# Exercise the real timeline and JSON serializer with an in-memory
# monotonic clock. Never wait for a desktop or consume real samples here.
& {
    function Confirm-SeriesWindow($Run, $Shown) { if ($Shown) { throw 'Unexpected visible phase' } }
    function Invoke-SeriesService($Context) {
        $counter = Get-SeriesZero
        $counter.reports = $counter.confirmed = [long][math]::Floor($Context.Clock.ElapsedMilliseconds / 10000)
        $Context.Counts = $counter
        $counter
    }
    function Add-HostedTick($Run, $Phase, $Start) {
        if ($Phase -ne 'tray' -or $Start -ne 0L) { throw 'Unexpected timing' }
        $Run.Clock.ElapsedMilliseconds += 50
    }
    function Start-Sleep([int]$Milliseconds) { $clock.ElapsedMilliseconds += $Milliseconds }
    $script:periodMs = 1000
    foreach ($duration in 6000,10000,60000) {
        $clock = @{ ElapsedMilliseconds = 0L }
        $script:writer = [IO.StringWriter]::new()
        try {
            Measure-SeriesPeriod @{Group='common';Clock=$clock} 'tray' $duration $false
            $row = ConvertFrom-Json -InputObject $script:writer.ToString()
            Assert-SeriesTest ($row.confirmedMs -is [array]) 'offset-list'
            Assert-SeriesTest ($row.confirmedMs.Count -eq [math]::Floor($duration/10000)) 'offset-count'
            Assert-SeriesTest ($row.counts.confirmed -eq $row.confirmedMs.Count) 'offset-alignment'
            if ($duration -ge 10000) { Assert-SeriesTest ($row.confirmedMs[-1] -eq $duration + 50) 'offset-end' }
        } finally { $script:writer.Dispose() }
    }
}
Write-Host "Series tests passed ($checks checks)."
