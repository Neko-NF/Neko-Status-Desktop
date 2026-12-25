# Fixed numeric pipe protocol. No request data, process errors, arguments or
# local endpoints enter series.jsonl, metadata.json or the Actions console.
$script:seriesKeys = @('reports','confirmed','images','exits','metricProbes','authorizations','metadata','unexpected')

function Get-SeriesZero {
    $counts = [ordered]@{}
    foreach ($name in $script:seriesKeys) { $counts[$name] = 0L }
    $counts
}

function Read-SeriesCounts([string]$Line) {
    if (!$Line -or $Line.Length -gt 512) { throw 'Invalid fixture response' }
    $inputCounts = ConvertFrom-Json -InputObject $Line -AsHashtable -NoEnumerate -Depth 2
    if ($inputCounts -isnot [Collections.IDictionary] -or $inputCounts.Count -ne $script:seriesKeys.Count) {
        throw 'Unexpected fixture response'
    }
    $counts = Get-SeriesZero
    foreach ($key in $script:seriesKeys) {
        $value = $inputCounts[$key]
        if ($value -isnot [long] -or $value -lt 0 -or $value -gt 10000000) { throw 'Invalid fixture counter' }
        $counts[$key] = $value
    }
    return $counts
}

function Get-SeriesDifference($Before, $After) {
    $difference = Get-SeriesZero
    foreach ($key in $script:seriesKeys) {
        $difference[$key] = $After[$key] - $Before[$key]
        if ($difference[$key] -lt 0) { throw 'Non-monotonic counters' }
    }
    return $difference
}

function Read-SeriesLine($Process) {
    $task = $Process.StandardOutput.ReadLineAsync()
    if (!$task.Wait(5000)) { throw 'Fixture timeout' }
    $line = $task.GetAwaiter().GetResult()
    if (!$line) { throw 'Fixture exited' }
    return $line
}

function Start-SeriesService($Context) {
    $relative = if ($Context.Variant -eq 'Baseline') { '../baseline/fixture.mjs' } else { 'fixture.mjs' }
    $node = (Get-Command node -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
    $info = [Diagnostics.ProcessStartInfo]::new($node)
    $info.WorkingDirectory = $Context.Folder.FullName
    $info.UseShellExecute = $false
    $info.RedirectStandardInput = $true
    $info.RedirectStandardOutput = $true
    $info.RedirectStandardError = $true
    $info.ArgumentList.Add([IO.Path]::GetFullPath((Join-Path $PSScriptRoot $relative)))
    $info.Environment.Clear()
    foreach ($key in 'SystemDrive','SystemRoot','windir','ComSpec','OS') {
        $value = [Environment]::GetEnvironmentVariable($key)
        if ($value) { $info.Environment[$key] = $value }
    }
    foreach ($key in 'TEMP','TMP','HOME','USERPROFILE','LOCALAPPDATA','APPDATA') {
        $info.Environment[$key] = $Context.Folder.FullName
    }
    $Context.Service = [Diagnostics.Process]::Start($info)
    $Context.Service.BeginErrorReadLine()
    $origin = Read-SeriesLine $Context.Service
    if ($origin -cnotmatch '^http://127\.0\.0\.1:([1-9][0-9]{3,4})$' -or [int]$Matches[1] -lt 1024 -or [int]$Matches[1] -gt 65535) {
        throw 'Invalid fixture origin'
    }
    $Context.Origin = $origin
}

function Invoke-SeriesService($Context, [ValidateSet('counts','offline','online')][string]$Action = 'counts') {
    $Context.Service.StandardInput.WriteLine($Action)
    $Context.Service.StandardInput.Flush()
    $now = Read-SeriesCounts (Read-SeriesLine $Context.Service)
    $null = Get-SeriesDifference $Context.Counts $now
    $Context.Counts = $now
    if ($now.images -or $now.unexpected -or ($Context.Group -eq 'default' -and
        ($now.reports -or $now.confirmed -or $now.exits -or $now.authorizations -or $now.metadata))) {
        throw 'Unexpected workload'
    }
    return $now
}

function Stop-SeriesService($Context) {
    if (!$Context.Service) { return }
    try {
        $Context.Service.StandardInput.WriteLine('quit')
        $Context.Service.StandardInput.Flush()
        if (!$Context.Service.WaitForExit(6000) -or $Context.Service.ExitCode -ne 0) { throw 'Fixture failed' }
    } finally {
        try {
            if (!$Context.Service.HasExited) {
                $Context.Service.Kill($true)
                if (!$Context.Service.WaitForExit(5000)) { $Context.Unsafe = $true }
            }
        } catch { $Context.Unsafe = $true }
        $Context.Service.Dispose()
        $Context.Service = $null
    }
}
