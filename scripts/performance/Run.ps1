# Input is a local lab recipe. Keep paths, commands, hostnames and arbitrary labels out of output.
function Get-NekoRecipe($Spec) {
    foreach ($field in 'application','installDir') {
        if (![IO.Path]::IsPathFullyQualified([string]$Spec[$field])) { throw "Expected absolute $field" }
    }
    $application = [IO.Path]::GetFullPath($Spec.application)
    $install = [IO.Path]::GetFullPath($Spec.installDir)
    if (![IO.File]::Exists($application) -or [IO.Path]::GetExtension($application) -ne '.exe' -or
        [IO.Path]::GetRelativePath($install, $application) -match '^\.\.' -or
        [IO.Path]::GetPathRoot($install) -eq $install) { throw 'Use a dedicated release folder containing the exe' }
    $agent = if ($Spec.agent) { $Spec.agent } else { Join-Path $install 'resources/NekoPresenceAgent.exe' }
    if (![IO.Path]::IsPathFullyQualified($agent)) { throw 'Expected absolute agent path' }
    $web = ''
    if ($Spec.webViewDataDir) {
        if (![IO.Path]::IsPathFullyQualified($Spec.webViewDataDir)) { throw 'Expected absolute WebView data path' }
        $web = [IO.Path]::GetFullPath($Spec.webViewDataDir).TrimEnd('\', '/')
    }
    $target = @{
        Application = $application; Install = $install; Agent = [IO.Path]::GetFullPath($agent)
        Name = [IO.Path]::GetFileName($application); AgentName = [IO.Path]::GetFileName($agent)
        WebViewDataDir = $web
    }
    if ($target.Name -match "['\\]" -or $target.AgentName -match "['\\]") { throw 'Unsupported exe name' }
    $public = [ordered]@{}
    $choices = @{
        variant = @('baseline','web','electron','tauri','native')
        workload = @('common','default','increment')
        feature = @('off','activity','snapshot','preview','lease','diagnostics','other')
        network = @('loopback','offline','flaky')
        package = @('portable','installed')
    }
    foreach ($key in $choices.Keys) {
        if ($Spec[$key] -isnot [string] -or $Spec[$key] -cnotin $choices[$key]) { throw "Invalid $key" }
        $public[$key] = $Spec[$key]
    }
    if ($Spec.revision -isnot [string] -or $Spec.revision -cnotmatch '\A[0-9a-f]{7,40}\z' -or
        $Spec.runtime -isnot [string] -or $Spec.runtime -notmatch '\A\d{1,6}(\.\d{1,6}){1,3}\z') {
        throw 'Set Git revision and numeric runtime version'
    }
    $public.revision = $Spec.revision
    $public.runtime = $Spec.runtime
    foreach ($field in 'rig','fixture','width','height','scale','sampleMs','reportMs') {
        $n = $Spec[$field]
        if (($n -isnot [int] -and $n -isnot [long]) -or $n -lt 1 -or $n -gt 86400000) {
            throw "Invalid $field"
        }
        $public[$field] = $n
    }
    foreach ($field in 'reporting','screenshots','activity','diagnostics','updates') {
        if ($Spec[$field] -isnot [bool]) { throw "Missing switch $field" }
        $public[$field] = $Spec[$field]
    }
    return @{ Target = $target; Public = $public }
}

function Get-NekoCounts([int] $Port) {
    if (!$Port) { return $null }
    $handler = [Net.Http.HttpClientHandler]::new()
    $handler.UseProxy = $false
    $handler.UseCookies = $false
    $handler.AllowAutoRedirect = $false
    $client = [Net.Http.HttpClient]::new($handler)
    try {
        $client.Timeout = [TimeSpan]::FromSeconds(2)
        $client.MaxResponseContentBufferSize = 4096
        $text = $client.GetStringAsync("http://127.0.0.1:$Port/counts").GetAwaiter().GetResult()
        $counts = ConvertFrom-Json -InputObject $text -AsHashtable
        $safe = [ordered]@{}
        foreach ($key in 'reports','confirmed','images','exits') {
            $value = $counts[$key]
            if (($value -isnot [long] -and $value -isnot [int]) -or $value -lt 0 -or $value -gt [int]::MaxValue) {
                return $null
            }
            $safe[$key] = $value
        }
        return $safe
    } catch {
        return $null
    } finally {
        $client.Dispose()
    }
}

function Get-NekoInstallSize([string] $Directory) {
    $options = [IO.EnumerationOptions]::new()
    $options.RecurseSubdirectories = $true
    $options.IgnoreInaccessible = $false
    $options.AttributesToSkip = [IO.FileAttributes]::ReparsePoint
    $total = 0L
    foreach ($file in [IO.DirectoryInfo]::new($Directory).EnumerateFiles('*', $options)) { $total += $file.Length }
    return $total
}

# Only these two in-memory sources depend on the Windows desktop. Synthetic tests use
# the same sampling, attribution, redaction, scheduling and JSONL writer as a real run.
function Write-NekoRecording($Path, $Recipe, [int]$CountPort, [scriptblock]$ReadCounters, [scriptblock]$ReadMetadata) {
    $target = $Recipe.Target
    $settings = $Recipe.Public
    $WarmupSeconds = $settings.warmupSeconds
    $DurationSeconds = $settings.durationSeconds
    $PeriodMs = $settings.periodMs
    $stream = [IO.File]::Open($path, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::Read)
    $writer = [IO.StreamWriter]::new($stream, [Text.UTF8Encoding]::new($false))
    $writer.AutoFlush = $true
    $state = @{ Previous = @{}; Serial = 0 }
    try {
        function Write-Point($Point) { $writer.WriteLine((ConvertTo-Json -InputObject $Point -Depth 6 -Compress)) }
        Write-Point @{ kind = 'run'; schema = 1; settings = $settings }
        Write-Host "Recording $([IO.Path]::GetFileName($path)). Start the scenario when the stable interval begins."
        $warmupMs = $WarmupSeconds * 1000
        $endMs = $warmupMs + $DurationSeconds * 1000
        $before = $null
        $boundary = $null
        $next = 0
        $timer = [Diagnostics.Stopwatch]::StartNew()
        while ($timer.ElapsedMilliseconds -lt $endMs) {
            $wait = $next - $timer.ElapsedMilliseconds
            if ($wait -gt 0) { Start-Sleep -Milliseconds $wait; continue }
            if ($null -eq $boundary -and $timer.ElapsedMilliseconds -ge $warmupMs) {
                $before = Get-NekoCounts $CountPort
                $boundary = $timer.ElapsedMilliseconds
                $endMs = $boundary + $DurationSeconds * 1000
                Write-Host 'Stable interval started.'
            }
            $at = $timer.ElapsedMilliseconds
            try {
                $stage = 'counters'
                $rows = & $ReadCounters
                $stage = 'metadata'
                $meta = @(& $ReadMetadata)
                $stage = 'attribution'
                $members = @(Get-NekoProcessSample $rows $meta $target $state $settings.system.logical)
                $point = @{ kind = 'tick'; atMs = $at; readMs = ($timer.ElapsedMilliseconds - $at); processes = $members }
            } catch {
                # Never persist an exception, path, command line or endpoint response.
                $point = @{ kind = 'missing'; atMs = $at; stage = $stage }
                Write-Warning 'Skipped one unreadable counter snapshot.'
            }
            Write-Point $point
            $base = if ($null -eq $boundary) { 0 } else { $boundary }
            $next = [long]($base + ([math]::Floor(($timer.ElapsedMilliseconds - $base) / $PeriodMs) + 1) * $PeriodMs)
            if ($null -eq $boundary) { $next = [Math]::Min([long]$warmupMs,$next) }
            $next = [Math]::Min([long]$endMs,$next)
        }
        $finished = $timer.ElapsedMilliseconds
        $after = Get-NekoCounts $CountPort
        Write-Point @{ kind = 'end'; startMs = $boundary; elapsedMs = $finished; before = $before; after = $after }
        Write-Host "Completed $([IO.Path]::GetFileName($path))"
    } finally {
        $writer.Dispose()
    }
}
