# Pure projection. Raw PerfProc names, process IDs and CIM metadata never enter the output.
. "$PSScriptRoot/../ProcessTree.ps1"

function Get-HostedProfile([string]$Command) {
    # Also accept the quoting of a whole Chromium argument, not just its value.
    $pattern = '(?:^|\s)(?:"--user-data-dir=([^"]+)"|--user-data-dir(?:=|\s+)(?:"([^"]+)"|([^\s"]+)))(?=\s|$)'
    if ($Command -match $pattern) {
        return ([string]$Matches[1] + [string]$Matches[2] + [string]$Matches[3]).TrimEnd('\','/')
    }
    return ''
}

function Get-HostedPoint($Rows, $Metadata, $Target, $State, [int]$Owner, [int]$Logical) {
    $present = @{}
    foreach ($row in $Rows) { $present[[long]$row.Id] = $row }
    $uncertain = 0
    $unreadable = 0
    $linked = 0
    $ownerSeen = $false
    $clean = @(
        foreach ($record in $Metadata) {
            $id = [long]$record.ProcessId
            if ($id -eq $Owner) { $ownerSeen = $true }
            if ($record.Name -eq 'msedgewebview2.exe') {
                if (!$record.CommandLine) { ++$unreadable }
                $path = Get-HostedProfile $record.CommandLine
                if ($Target.WebViewDataDir -and $path -in @($Target.WebViewDataDir, "$($Target.WebViewDataDir)\EBWebView")) {
                    if ($present.ContainsKey($id)) { ++$linked } else { ++$uncertain }
                    # ProcessTree treats only an exact isolated user-data directory as conclusive.
                    [pscustomobject]@{
                        Name = $record.Name; ProcessId = $id; ExecutablePath = $record.ExecutablePath
                        CommandLine = ('--user-data-dir="' + $Target.WebViewDataDir + '" ' + $record.CommandLine)
                    }
                    continue
                }
            } elseif ($record.ExecutablePath -eq $Target.Application -and !$present.ContainsKey($id)) {
                ++$uncertain
            }
            $record
        }
        # A known live owner can precede CIM during a short launch.
        if (!$ownerSeen -and $present.ContainsKey([long]$Owner)) {
            [pscustomobject]@{ Name=$Target.Name; ProcessId=$Owner; ExecutablePath=$Target.Application; CommandLine='' }
        }
    )
    $members = @(Get-NekoProcessSample $Rows $clean $Target $State $Logical)
    $owned = @($members | Where-Object { !$_.shared })
    $main = $false
    if ($present.ContainsKey([long]$Owner)) {
        $key = "$Owner@$($present[[long]$Owner].Start)"
        if (!$State.OwnerKey) { $State.OwnerKey = $key }
        $main = $key -eq $State.OwnerKey -and $State.Previous.ContainsKey($key) -and !$State.Previous[$key].Shared
    }
    $keys = @($owned | ForEach-Object { $_.instance } | Sort-Object) -join ','
    $cpu = 0.0
    $known = $owned.Count -gt 0 -and $keys -eq $State.KeysAtLastTick
    $pws = 0L; $bytes = 0L; $threads = 0L; $handles = 0L
    $web = 0; $renderers = 0; $browsers = 0
    foreach ($entry in $owned) {
        $pws += $entry.privateWorkingSetBytes
        $bytes += $entry.privateBytes
        $threads += $entry.threads
        $handles += $entry.handles
        if ($null -eq $entry.cpuPct) { $known = $false } else { $cpu += $entry.cpuPct }
        if ($entry.role -like 'webview-*') { ++$web }
        if ($entry.role -eq 'webview-host') { ++$browsers }
        if ($entry.role -in @('renderer','webview-renderer')) { ++$renderers }
    }
    $State.KeysAtLastTick = $keys
    [ordered]@{
        owner = $main; processes = $owned.Count; ambiguous = $members.Count - $owned.Count
        missingRows = $uncertain; unreadableWeb = $unreadable
        web = $web; webHosts = $browsers; profileMatches = $linked; renderers = $renderers
        privateWs = $pws; privateBytes = $bytes; threads = $threads; handles = $handles
        cpuPct = if ($known -and $cpu -le 100.001) { [math]::Round([math]::Min($cpu, 100.0), 5) } else { $null }
    }
}
