#requires -Version 7.4
# PerfProc Process.ElapsedTime is the raw creation FILETIME. Win32_Process
# returns a DMTF timestamp rounded to microseconds. Compare in integer ticks,
# without persisting either wall time. The runner checks this on itself first.
function Test-NekoCounterStart([long]$Start, [datetime]$CreationDate) {
    if ($Start -le 0 -or $CreationDate.Year -lt 1601) { return $false }
    return [math]::Abs($Start - $CreationDate.ToFileTimeUtc()) -lt 10L
}

# One raw PerfProc enumeration. Never match array indexes or duplicate instance
# names across counters. Instance is used only in memory by ProcessTree.
function Convert-NekoProcessCounters($Samples) {
    $seen = [Collections.Generic.HashSet[long]]::new()
    $rows = foreach ($sample in $Samples) {
        if ($null -eq $sample.IDProcess) { throw 'Missing process ID' }
        $id = [long]$sample.IDProcess
        if ($id -eq 0) { continue }  # Idle and _Total
        if ($id -lt 0 -or !$seen.Add($id)) { throw 'Invalid or duplicate process ID' }
        # Raw ElapsedTime is the start counter. PercentProcessorTime and
        # Timestamp_Sys100NS use 100 ns units. Do not replace missing data
        # with zero or let double conversion round these 64-bit values.
        $valid = $null -ne $sample.CreatingProcessID -and $null -ne $sample.ElapsedTime -and
            $null -ne $sample.WorkingSetPrivate -and $null -ne $sample.PrivateBytes -and
            $null -ne $sample.ThreadCount -and $null -ne $sample.HandleCount -and
            $null -ne $sample.PercentProcessorTime -and $null -ne $sample.Timestamp_Sys100NS -and
            $sample.Timestamp_Sys100NS -gt 0 -and $sample.PercentProcessorTime -ge 0 -and
            $sample.CreatingProcessID -ge 0 -and $sample.ElapsedTime -gt 0
        [pscustomobject]@{
            Id = $id
            Parent = [long]$sample.CreatingProcessID
            Start = [long]$sample.ElapsedTime
            Instance = [string]$sample.Name
            PrivateWorkingSet = if ($valid) { [long]$sample.WorkingSetPrivate } else { -1L }
            PrivateBytes = [long]$sample.PrivateBytes
            Threads = [long]$sample.ThreadCount
            Handles = [long]$sample.HandleCount
            CpuTime = [long]$sample.PercentProcessorTime
            Clock = [long]$sample.Timestamp_Sys100NS
        }
    }
    if (!$seen.Count) { throw 'Empty process sample' }
    return $rows
}

function Get-NekoRawCounters {
    $samples = Get-CimInstance -ClassName Win32_PerfRawData_PerfProc_Process -OperationTimeoutSec 3 -ErrorAction Stop -Property Name,IDProcess,CreatingProcessID,ElapsedTime,WorkingSetPrivate,PrivateBytes,ThreadCount,HandleCount,PercentProcessorTime,Timestamp_Sys100NS
    Convert-NekoProcessCounters $samples
}
