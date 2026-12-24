# Pure projection over a single snapshot. Source and Web stay in the private
# state. The standalone recorder exports only roles and per-run serials.
function Get-ChromiumRole([string] $Command, [bool] $WebView) {
    if ($WebView -and [string]::IsNullOrWhiteSpace($Command)) { return 'unknown' }
    $role = switch -Regex ($Command) {
        '(?:^|\s)"?--type="?renderer"?(?=\s|$)'    { 'renderer'; break }
        '(?:^|\s)"?--type="?gpu-process"?(?=\s|$)' { 'gpu'; break }
        '(?:^|\s)"?--type="?crashpad'              { 'crashpad'; break }
        '(?:^|\s)"?--type='                        { 'utility'; break }
        default                                    { 'host' }
    }
    if ($WebView) { return "webview-$role" }
    return $role
}

function Get-NekoWebProfile([string]$Command) {
    # Exactly one complete switch. Do not promote truncated, duplicate or
    # suffix-lookalike command lines to an exact isolated profile.
    $switches = [regex]::Matches($Command, '(?i)(?:^|\s)"?--user-data-dir(?==|\s|$)')
    if ($switches.Count -ne 1) { return '' }
    $pattern = '(?:^|\s)(?:"--user-data-dir=([^"]+)"|--user-data-dir(?:=|\s+)(?:"([^"]+)"|([^\s"]+)))(?=\s|$)'
    if ($Command -match $pattern) {
        return ([string]$Matches[1] + [string]$Matches[2] + [string]$Matches[3]).TrimEnd('\','/')
    }
    return ''
}

function Get-ProcessOrigin($Metadata, $Target) {
    $file = [string]$Metadata.ExecutablePath
    $command = [string]$Metadata.CommandLine
    if ($file -and $file -eq $Target.Application) {
        return @{ Role = Get-ChromiumRole $command $false; Shared = $false; Web = $false; Source = 'file' }
    }
    if ($file -and $file -eq $Target.Agent) {
        $helper = $command -match '(?:^|\s)--(clear-activity-identity|shutdown-for-update)\b'
        return @{ Role = $(if ($helper) { 'agent-helper' } else { 'agent' }); Shared = $false; Web = $false; Source = 'file' }
    }
    if ($Metadata.Name -eq 'msedgewebview2.exe') {
        $role = Get-ChromiumRole $command $true
        $profile = Get-NekoWebProfile $command
        if ($Target.WebViewDataDir -and $profile -in @($Target.WebViewDataDir,"$($Target.WebViewDataDir)\EBWebView")) {
            return @{ Role = $role; Shared = $false; Web = $true; Source = 'profile' }
        }
        $tag = $command -match '(?:^|\s)"?--webview-exe-name="?([^"]+?\.exe)"?(?=\s|$)' -and $Matches[1] -eq $Target.Name
        $conflict = $Target.WebViewDataDir -and $command -match '(?:^|\s)"?--user-data-dir(?==|\s|$)'
        # An unrelated browser is ignored unless tagged, previously tracked
        # or a descendant. Explicitly conflicting evidence always stays shared.
        return @{ Role = $role; Shared = $true; Web = $true; Tagged = $tag
            Source = if ($conflict) { 'conflict' } else { 'unverified' } }
    }
    if ($Metadata.Name -in @($Target.Name, $Target.AgentName)) {
        return @{ Role = 'unknown'; Shared = $true; Web = $false; Tagged = !$file
            Source = if ($file) { 'conflict' } else { 'unverified' } }
    }
    return $null
}

function Get-NekoProcessSample($Counters, $Metadata, $Target, $State, [int] $LogicalProcessors) {
    if ($LogicalProcessors -le 0) { throw 'Invalid processor count' }
    $processes = @{}
    $children = @{}
    $origins = @{}
    $commands = @{}
    $candidates = @{}
    $queue = [System.Collections.Generic.Queue[long]]::new()
    foreach ($item in $Metadata) {
        $id = [long]$item.ProcessId
        if ($commands.ContainsKey($id)) { throw 'Duplicate metadata ID in one snapshot' }
        $commands[$id] = $item
    }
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
        $current = $null
        if ($commands.ContainsKey($id)) {
            $current = Get-ProcessOrigin $commands[$id] $Target
            $candidates[$id] = $current
        }
        $origin = $null
        if ($current -and !$current.Shared) {
            $origin = $current
        } elseif ($current -and $current.Source -eq 'conflict') {
            if ($prior -or $current.Tagged) { $origin = $current }
        } elseif ($prior -and !$prior.Shared) {
            # Keep detached survivors by identity. Refresh late role metadata
            # independently from ownership, including after the parent exits.
            $role = $prior.Role
            $web = $prior.Web
            if ($current -and $current.Web) {
                $web = $true
                if ($current.Role -ne 'unknown') { $role = $current.Role }
            }
            $origin = @{ Role = $role; Web = $web; Shared = $false; Source = 'cache' }
        } elseif ($prior -and $prior.Source -eq 'conflict') {
            $origin = $prior
        } elseif ($current -and $current.Tagged) {
            $origin = $current
        } elseif ($prior) {
            $origin = $prior
        }
        if ($origin) {
            $origins[$id] = $origin
            if (!$origin.Shared) { $queue.Enqueue($id) }
        }
    }
    # Traverse after all rows have been indexed. Never attach an older
    # process to a reused parent PID or cross a conflicting browser profile.
    while ($queue.Count) {
        $parent = $queue.Dequeue()
        foreach ($id in $children[$parent]) {
            if ($origins[$id] -and (!$origins[$id].Shared -or $origins[$id].Source -eq 'conflict')) { continue }
            $child = $processes[$id]
            if ($child.Start -lt $processes[$parent].Start) { continue }
            $candidate = $candidates[$id]
            if ($candidate -and $candidate.Source -eq 'conflict') {
                $origins[$id] = $candidate
                continue
            }
            $name = if ($commands[$id]) { $commands[$id].Name } else { $child.Instance }
            $name = $name -replace ('[:_]' + $id + '$'), '' -replace '#\d+$', '' -replace '\.exe$', ''
            $role = switch ($name) {
                'msedgewebview2' {
                    if ($candidate) { $candidate.Role } else { 'unknown' }
                }
                { $_ -in @('powershell','pwsh','cmd','conhost') } { 'shell' }
                { $_ -in @('msedge','chrome','firefox') } { 'external' }
                default { 'helper' }
            }
            $origins[$id] = @{ Role = $role; Shared = ($role -eq 'external'); Web = ($name -eq 'msedgewebview2'); Source = 'tree' }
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
        $span = $null
        if ($row.Start -le 0 -or $row.PrivateWorkingSet -lt 0 -or $row.PrivateBytes -lt 0 -or
            $row.Threads -lt 0 -or $row.Handles -lt 0 -or $row.Clock -le 0 -or $row.CpuTime -lt 0) {
            throw 'Missing process counters'
        }
        if ($last -and $row.Clock -gt $last.Clock -and $row.CpuTime -ge $last.CpuTime) {
            $span = $row.Clock - $last.Clock
            $cpu = [math]::Round(100.0 * ($row.CpuTime - $last.CpuTime) / $span / $LogicalProcessors, 5)
        }
        $next[$key] = @{
            Serial = $serial; CpuTime = $row.CpuTime; Clock = $row.Clock; Span = $span
            Role = $origins[$id].Role; Shared = $origins[$id].Shared
            Source = $origins[$id].Source; Web = $origins[$id].Web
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
