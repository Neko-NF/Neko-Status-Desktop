#requires -Version 7.4
# Fail before the builds. Never log raw rows, paths or process names.
$ErrorActionPreference='Stop'
Set-StrictMode -Version Latest
if (!$IsWindows -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted') { throw 'Disposable Windows only' }
. "$PSScriptRoot/../ProcessCounters.ps1"
$step='create'
try {
    $clock=0L
    $start=0L
    $step='self-creation'
    $created=(Get-CimInstance Win32_Process -Filter "ProcessId=$PID" -Property CreationDate -OperationTimeoutSec 3).CreationDate
    foreach ($i in 1..3) {
        $step="read-$i"
        $rows=Get-NekoRawCounters
        $step="verify-$i"
        $here=@($rows | Where-Object { $_.Id -eq $PID })
        if ($here.Count -ne 1) { throw 'Self missing or duplicated' }
        $row=$here[0]
        if ($row.Start -le 0 -or ($start -and $row.Start -ne $start)) { throw 'Invalid start' }
        if (!(Test-NekoCounterStart $row.Start $created)) { throw 'Creation time mismatch' }
        if ($row.Clock -le $clock -or $row.CpuTime -lt 0) { throw 'Invalid timer' }
        if ($row.PrivateWorkingSet -le 0 -or $row.PrivateBytes -le 0 -or $row.Threads -le 0 -or $row.Handles -le 0) {
            throw 'Incomplete self counters'
        }
        $start=$row.Start
        $clock=$row.Clock
        Start-Sleep -Milliseconds 350
    }
    Write-Host 'Three valid process counter observations'
} catch {
    $errorType=$_.Exception.GetBaseException()
    $detail = switch -Regex ($errorType.Message) {
        '^Self missing or duplicated$|^Incomplete self counters$|^Invalid (start|timer|or duplicate process ID)$|^Empty process sample$|^Missing process ID$|^Creation time mismatch$' { $errorType.Message; break }
        default { $errorType.GetType().Name }
    }
    throw "Counter preflight $step failed ($detail)"
}
