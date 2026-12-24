# Pure projection over one snapshot. Only anonymized, per-run serials leave this file.
function Get-ChromiumRole([string] $Command, [bool] $WebView) {
    $role = switch -Regex ($Command) {
        '(?:^|\s)--type="?renderer\b'    { 'renderer'; break }
        '(?:^|\s)--type="?gpu-process\b' { 'gpu'; break }
        '(?:^|\s)--type="?crashpad'      { 'crashpad'; break }
        '(?:^|\s)--type='                { 'utility'; break }
        default                          { 'host' }
    }
    if ($WebView) { return "webview-$role" }
    return $role
}

function Get-ProcessOrigin($Metadata, $Target) {
    $file = [string]$Metadata.ExecutablePath
    $command = [string]$Metadata.CommandLine
    if ($file -and $file -eq $Target.Application) {
        return @{ Role = Get-ChromiumRole $command $false; Shared = $false }
    }
    if ($file -and $file -eq $Target.Agent) {
        $helper = $command -match '(?:^|\s)--(clear-activity-identity|shutdown-for-update)\b'
        return @{ Role = $(if ($helper) { 'agent-helper' } else { 'agent' }); Shared = $false }
    }
    if ($Metadata.Name -eq 'msedgewebview2.exe') {
        # A detached WebView runtime belongs to us only with an exact isolated profile.
        # The exe name alone is weak evidence and cannot be used for attribution.
        $profile = ''
        if ($command -match '(?:^|\s)"?--user-data-dir(?:=|\s+)(?:"([^"]+)"|([^"\s]+))') {
            $profile = ([string]$Matches[1] + [string]$Matches[2]).TrimEnd('\', '/')
        }
        if ($Target.WebViewDataDir -and $profile -eq $Target.WebViewDataDir) {
            return @{ Role = Get-ChromiumRole $command $true; Shared = $false }
        }
        if ($command -match '(?:^|\s)"?--webview-exe-name="?([^"]+?\.exe)(?:"|\s|$)' -and
            $Matches[1] -eq $Target.Name) {
            return @{ Role = Get-ChromiumRole $command $true; Shared = $true }
        }
    } elseif (!$file -and $Metadata.Name -in @($Target.Name, $Target.AgentName)) {
        return @{ Role = 'unknown'; Shared = $true }
    }
    return $null
}

function Get-NekoProcessSample($Counters, $Metadata, $Target, $State, [int] $LogicalProcessors) {
    $processes = @{}
    $children = @{}
    $origins = @{}
    $commands = @{}
    $queue = [System.Collections.Generic.Queue[long]]::new()
    foreach ($item in $Metadata) { $commands[[long]$item.ProcessId] = $item }
    foreach ($row in $Counters) {
        $id = [long]$row.Id
        if ($id -le 0) { continue }
        if ($processes.ContainsKey($id)) { throw 'Duplicate process ID in one snapshot' }
        $processes[$id] = $row
        $parent = [long]$row.Parent
        if (!$children.ContainsKey($parent)) { $children[$parent] = [System.Collections.Generic.List[long]]::new() }
        $children[$parent].Add($id)
        $key = "$id@$($row.Start)"
        $prior = $State.Previous[$key]
        $origin = $null
        if ($prior -and !$prior.Shared) {
            # A renderer, shell or agent can outlive its direct parent.
            $origin = $prior
        } elseif ($commands.ContainsKey($id)) {
            $origin = Get-ProcessOrigin $commands[$id] $Target
        }
        if (!$origin -and $prior) { $origin = $prior }
        if ($origin) {
            $origins[$id] = $origin
            if (!$origin.Shared) { $queue.Enqueue($id) }
        }
    }
    # Traverse after all rows have been indexed. Never extend an old PID to a newer parent.
    while ($queue.Count) {
        $parent = $queue.Dequeue()
        foreach ($id in $children[$parent]) {
            if ($origins[$id] -and !$origins[$id].Shared) { continue }
            $child = $processes[$id]
            if ($child.Start -lt $processes[$parent].Start) { continue }
            # Process V2 includes the PID. Match a PID suffix only for this
            # exact instance. Prefer verified same-session metadata if present.
            $name = if ($commands[$id]) { $commands[$id].Name } else { $child.Instance }
            $name = $name -replace "[:_]$id`$", '' -replace '#\d+$', '' -replace '\.exe$', ''
            $role = switch ($name) {
                'msedgewebview2' {
                    $argsText = if ($commands[$id]) { $commands[$id].CommandLine } else { '' }
                    Get-ChromiumRole $argsText $true
                }
                { $_ -in @('powershell','pwsh','cmd','conhost') } { 'shell' }
                { $_ -in @('msedge','chrome','firefox') } { 'external' }
                default { 'helper' }
            }
            $origins[$id] = @{ Role = $role; Shared = ($role -eq 'external') }
            if (!$origins[$id].Shared) { $queue.Enqueue($id) }
        }
    }
    $next = @{}
    $result = foreach ($id in $origins.Keys) {
        $row = $processes[$id]
        $key = "$id@$($row.Start)"
        $last = $State.Previous[$key]
        $serial = if ($last) { $last.Serial } else { ++$State.Serial; $State.Serial }
        $cpu = $null
        if ($row.Start -le 0 -or $row.PrivateWorkingSet -lt 0 -or $row.PrivateBytes -lt 0 -or
            $row.Threads -lt 0 -or $row.Handles -lt 0) { throw 'Missing process counters' }
        if ($last -and $row.Clock -gt $last.Clock -and $row.CpuTime -ge $last.CpuTime) {
            $cpu = [math]::Round(100.0 * ($row.CpuTime - $last.CpuTime) / ($row.Clock - $last.Clock) / $LogicalProcessors, 5)
        }
        $next[$key] = @{
            Serial = $serial; CpuTime = $row.CpuTime; Clock = $row.Clock
            Role = $origins[$id].Role; Shared = $origins[$id].Shared
        }
        [ordered]@{
            instance = $serial
            role = $origins[$id].Role
            shared = $origins[$id].Shared
            privateWorkingSetBytes = $row.PrivateWorkingSet
            privateBytes = $row.PrivateBytes
            threads = $row.Threads
            handles = $row.Handles
            cpuPct = $cpu
        }
    }
    $State.Previous = $next
    return $result
}
