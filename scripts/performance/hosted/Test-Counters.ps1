#requires -Version 7.4
# Run before expensive builds. Publish only outcomes for this PowerShell
# process. The raw PDH rows and their instance names never leave this scope.
$ErrorActionPreference='Stop'
Set-StrictMode -Version Latest
if (!$IsWindows -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted') { throw 'Disposable Windows only' }
Add-Type -Path "$PSScriptRoot/../ProcessCounters.cs"
$counters=$null
$step='create'
try {
    $counters=[Neko.Bench.ProcessCounters]::new()
    Write-Host "Windows counter set $($counters.CounterSet)"
    $clock=0L
    foreach ($i in 1..3) {
        $step="read-$i"
        $rows=$counters.Read()
        $step="verify-$i"
        $here=@($rows | Where-Object { $_.Id -eq $PID })
        if ($here.Count -ne 1) { throw 'Self missing or duplicated' }
        $row=$here[0]
        if ($row.Start -le 0 -or $row.Clock -le $clock -or $row.CpuTime -lt 0 -or
            $row.PrivateWorkingSet -le 0 -or $row.PrivateBytes -le 0 -or $row.Threads -le 0 -or $row.Handles -le 0) {
            throw 'Incomplete self counters'
        }
        $clock=$row.Clock
        Start-Sleep -Milliseconds 300
    }
    Write-Host 'Three valid process counter observations'
} catch {
    $errorType=$_.Exception.GetBaseException()
    # ProcessCounters uses only fixed strings, field numbers and PDH statuses.
    $detail = switch -Regex ($errorType.Message) {
        '^PDH [a-zA-Z0-9_ ]+ 0x[0-9A-F]{8}$|^Invalid PDH count$|^(?:Empty|Duplicate) PDH instance$|^Self missing or duplicated$|^Incomplete self counters$|^64-bit Windows required$' { $errorType.Message; break }
        default { $errorType.GetType().Name }
    }
    throw "Counter preflight $step failed ($detail)"
} finally {
    if ($counters) { $counters.Dispose() }
}
