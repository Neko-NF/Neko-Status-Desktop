# Pure projection. Raw PerfProc names, process IDs and CIM metadata never enter the output.
. "$PSScriptRoot/../ProcessTree.ps1"

function Get-HostedProfile([string]$Command) {
    Get-NekoWebProfile $Command
}

function Get-HostedPoint($Rows, $Metadata, $Target, $State, [int]$Owner, [int]$Logical) {
    $present = @{}
    foreach ($row in $Rows) { $present[[long]$row.Id] = $row }
    $missingApp = 0; $missingWeb = 0
    $unreadable = 0
    $stale = [Collections.Generic.HashSet[long]]::new()
    $ownerSeen = $false
    $ownerRow = $present[[long]$Owner]
    if ($ownerRow -and $State['OwnerStart'] -and !(Test-NekoCounterStart $ownerRow.Start $State.OwnerStart)) {
        $null = $stale.Add($Owner)
    }
    $clean = @(
        foreach ($record in $Metadata) {
            $id = [long]$record.ProcessId
            if ($id -eq $Owner) { $ownerSeen = $true }
            # The runner creates a fresh isolated profile for every round.
            # Browsers already alive before that owner cannot be its children.
            # Do not let an unrelated, pre-existing inaccessible WebView block drain.
            if ($record.Name -eq 'msedgewebview2.exe' -and $State['OwnerStart'] -and
                $record.PSObject.Properties['CreationDate'] -and $record.CreationDate -and
                $record.CreationDate.ToFileTimeUtc() + 9L -lt $State.OwnerStart.ToFileTimeUtc()) { continue }
            if ($record.Name -eq 'msedgewebview2.exe' -and !$record.CommandLine) { ++$unreadable }
            $row = $present[$id]
            if (!$row) {
                $origin = Get-ProcessOrigin $record $Target
                if ($origin -and !$origin.Shared) {
                    if ($origin.Web) { ++$missingWeb } else { ++$missingApp }
                }
                continue
            }
            # PerfProc and CIM are separate requests. Never graft a newer
            # process's profile or role onto the older row with a recycled PID.
            if ($record.PSObject.Properties['CreationDate'] -and
                (!$record.CreationDate -or !(Test-NekoCounterStart $row.Start $record.CreationDate))) {
                $null = $stale.Add($id)
            }
            if (!$stale.Contains($id)) { $record }
        }
        # A verified live owner can precede CIM during a short launch.
        if (!$ownerSeen -and $ownerRow -and !$stale.Contains($Owner)) {
            [pscustomobject]@{ Name=$Target.Name; ProcessId=$Owner; ExecutablePath=$Target.Application; CommandLine='' }
        }
    )
    $members = @(Get-NekoProcessSample $Rows $clean $Target $State $Logical)
    $owned = @($members | Where-Object { !$_.shared })
    $main = $false
    if ($ownerRow -and !$stale.Contains($Owner)) {
        $key = "$Owner@$($ownerRow.Start)"
        if (!$State.OwnerKey) { $State.OwnerKey = $key }
        $main = $key -eq $State.OwnerKey -and $State.Previous.ContainsKey($key) -and !$State.Previous[$key].Shared
    }
    $web = 0; $browsers = 0; $renderers = 0
    $linked = 0; $profileHosts = 0; $treeWeb = 0; $cachedWeb = 0; $unknownWeb = 0; $conflicts = 0
    $span = $null
    $keys = @($owned | ForEach-Object { $_.instance } | Sort-Object) -join ','
    $valid = $owned.Count -gt 0 -and $members.Count -eq $owned.Count -and !$missingApp -and !$missingWeb -and !$stale.Count
    $known = $valid -and $keys -eq $State.KeysAtLastTick
    foreach ($entry in $State.Previous.Values) {
        if ($entry.Source -eq 'conflict') { ++$conflicts }
        if ($entry.Shared) { continue }
        if (!$entry.Span) { $known = $false }
        elseif ($null -eq $span) { $span = $entry.Span }
        elseif ($span -ne $entry.Span) { $known = $false }
        if (!$entry.Web) { continue }
        ++$web
        if ($entry.Role -eq 'unknown') { ++$unknownWeb }
        if ($entry.Role -eq 'webview-host') { ++$browsers }
        switch ($entry.Source) {
            'profile' {
                ++$linked
                if ($entry.Role -eq 'webview-host') { ++$profileHosts }
            }
            'tree' { ++$treeWeb }
            'cache' { ++$cachedWeb }
            default { throw 'Invalid WebView source' }
        }
    }
    $pws = 0L; $bytes = 0L; $threads = 0L; $handles = 0L
    $cpu = 0.0
    foreach ($entry in $owned) {
        $pws += $entry.privateWorkingSetBytes
        $bytes += $entry.privateBytes
        $threads += $entry.threads
        $handles += $entry.handles
        if ($null -eq $entry.cpuPct) { $known = $false } else { $cpu += $entry.cpuPct }
        if ($entry.role -in @('renderer','webview-renderer')) { ++$renderers }
    }
    $State.KeysAtLastTick = if ($valid -and !$unknownWeb) { $keys } else { '' }
    $known = $known -and !$unknownWeb -and $cpu -le 100.001
    [ordered]@{
        owner = $main; processes = $owned.Count; ambiguous = $members.Count - $owned.Count
        missingRows = $missingApp + $missingWeb; missingAppRows = $missingApp; missingWebRows = $missingWeb
        staleRows = $stale.Count; conflicts = $conflicts; unreadableWeb = $unreadable
        web = $web; webHosts = $browsers; profileMatches = $linked; profileHosts = $profileHosts
        treeWeb = $treeWeb; cachedWeb = $cachedWeb; unknownWeb = $unknownWeb; renderers = $renderers
        privateWs = $pws; privateBytes = $bytes; threads = $threads; handles = $handles
        cpuPct = if ($known) { [math]::Round([math]::Min($cpu, 100.0), 5) } else { $null }
        cpuSpan100ns = if ($known) { $span } else { $null }
    }
}

function Test-HostedQuiet($Point) {
    # A detached browser with no readable command line cannot be ruled out.
    return $null -ne $Point -and !$Point.processes -and !$Point.ambiguous -and
        !$Point.missingRows -and !$Point.staleRows -and !$Point.unreadableWeb
}
