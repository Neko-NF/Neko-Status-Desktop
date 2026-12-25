#Requires -Version 7.4
param([ValidateSet('Probe','Full','Soak', IgnoreCase=$false)][string]$Mode = 'Probe')
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$stage = 'worker'
$writer = $null
$failed = $false
try {
    . "$PSScriptRoot/../series/Driver.ps1"
    Assert-NekoInteractionHost
    if ($env:GITHUB_REF -cne 'refs/heads/rewrite-v2' -or $env:GITHUB_SHA -cnotmatch '^[a-f0-9]{40}$') { throw }
    $stage = 'plan'
    $plan = Get-Content -Raw -LiteralPath "$PSScriptRoot/plan.json" | ConvertFrom-Json -AsHashtable
    $expected = if ($Mode -ceq 'Probe') { 'Probe' } else { 'Long' }
    if ($plan.Count -ne 2 -or $plan.stage -cne $expected -or $plan.attempt -isnot [long] -or $plan.attempt -lt 1) { throw }

    # Avoid the account's TEMP alias. All binaries, ephemeral profiles
    # created by Invoke-SeriesRound and output use this runner-owned root.
    $stage = 'isolation'
    $temp = Get-Item -LiteralPath $env:RUNNER_TEMP
    if (!$temp.PSIsContainer -or ($temp.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw }
    $env:TEMP = $env:TMP = $temp.FullName
    if ([IO.Path]::TrimEndingDirectorySeparator([IO.Path]::GetTempPath()) -ne $temp.FullName) { throw }
    $output = (New-Item -ItemType Directory -Path (Join-Path $temp.FullName 'neko-electron-measure')).FullName
    $packages = [IO.Directory]::CreateTempSubdirectory('neko-packages-').FullName
    $stage = 'packages'
    Copy-Item -Recurse -LiteralPath dist/reference/dist/win-unpacked -Destination (Join-Path $packages 'reference')
    $programs = [ordered]@{ Baseline = Join-Path $packages 'reference/NekoStatus.exe' }
    $digest = $null
    if ($Mode -ceq 'Probe') {
        $zip = @(Get-ChildItem -File -Path 'dist/electron-next/NekoNext-Electron-*-win-x64.zip')
        if ($zip.Count -ne 1) { throw }
        $digest = (Get-FileHash -Algorithm SHA256 -LiteralPath $zip[0].FullName).Hash
        $sums = Get-Content -Raw -LiteralPath dist/electron-next/SHA256SUMS.txt
        if ($sums.TrimEnd() -cne ($digest.ToLowerInvariant() + '  ' + $zip[0].Name)) { throw }
        [IO.Compression.ZipFile]::ExtractToDirectory($zip[0].FullName, (Join-Path $packages 'current'))
        $programs.Electron = Join-Path $packages 'current/NekoNextElectron.exe'
    } else {
        $stage = 'window-pair'
        & node "$PSScriptRoot/../series/verify-pair.mjs" *> $null
        if ($LASTEXITCODE) { throw }
        foreach ($policy in 'keep','release') {
            $from = "dist/compare-$policy/win-unpacked"
            $to = Join-Path $packages $policy
            Copy-Item -Recurse -LiteralPath $from -Destination $to
            foreach ($file in 'resources/app.asar','resources/koffi/win32_x64/koffi.node','NekoNextElectron.exe') {
                if ((Get-FileHash -LiteralPath "$from/$file").Hash -cne (Get-FileHash -LiteralPath "$to/$file").Hash) { throw }
            }
        }
        $programs.Web = Join-Path $packages 'keep/NekoNextElectron.exe'
        $programs.Electron = Join-Path $packages 'release/NekoNextElectron.exe'
        $binding = 'resources/koffi/win32_x64/koffi.node'
        if ((Get-FileHash -LiteralPath "$packages/keep/$binding").Hash -cne
            (Get-FileHash -LiteralPath "$packages/release/$binding").Hash) { throw }
    }
    $stage = 'identity'
    $scripts = Get-SeriesScripts
    foreach ($file in 'Probe.ps1','summary.mjs','long.mjs','Environment.ps1','environment.mjs','plan.json','../../../.github/workflows/electron-measure.yml') {
        $scripts["../electron/$file"] = (Get-FileHash -Algorithm SHA256 -LiteralPath "$PSScriptRoot/$file").Hash
    }
    $metadata = [ordered]@{
        schema=1; mode=$Mode; attempt=$plan.attempt; revision=$env:GITHUB_SHA
        reference='83349259253ccdaaab290e7cbca887b918c30f71'; zipSha256=$digest
        tools=[ordered]@{ architecture='x64'; node=(& node -p 'process.versions.node'); dotnet=[Environment]::Version.ToString() }
        artifacts=@(foreach ($variant in $programs.Keys) { Get-SeriesBinary $programs[$variant] $variant })
        scripts=$scripts; windows=[Collections.Generic.List[object]]::new(); elapsedMs=0L
    }
    if ($Mode -cne 'Probe' -and $metadata.artifacts[1].asar -ceq $metadata.artifacts[2].asar) { throw }
    $stage = 'desktop'
    Add-Type -Path "$PSScriptRoot/../hosted/Desktop.cs"
    Add-Type -Path "$PSScriptRoot/../series/Window.cs"
    Add-Type -Path "$PSScriptRoot/../series/Accounting.cs"
    $stage = 'UIA'
    Initialize-NekoInteraction
    $stage = 'counters'
    Assert-SeriesSession
    $periodMs = 1000
    $sessionId = [Diagnostics.Process]::GetCurrentProcess().SessionId
    $machine = Get-CimInstance Win32_ComputerSystem -Property NumberOfLogicalProcessors,TotalPhysicalMemory
    $logical = [int]$machine.NumberOfLogicalProcessors
    if ($logical -lt 1) { throw }
    $null = Get-NekoRawCounters
    $stage = 'record'
    $writer = [IO.StreamWriter]::new((Join-Path $output 'series.jsonl'), $false, [Text.UTF8Encoding]::new($false))
    $writer.AutoFlush = $true
    Write-HostedRecord ([ordered]@{
        kind='host'; schema=3; revision=$env:GITHUB_SHA; mode=$Mode
        build=[Environment]::OSVersion.Version.ToString(); logical=$logical; ramMiB=[long][math]::Round($machine.TotalPhysicalMemory / 1MB)
        pwsh=$PSVersionTable.PSVersion.ToString(); periodMs=$periodMs
    })
    $timer = [Diagnostics.Stopwatch]::StartNew()
    $rounds = if ($Mode -ceq 'Full') { 3 } else { 1 }
    $groups = if ($Mode -ceq 'Soak') { 'common' } else { 'default','common' }
    foreach ($round in 1..$rounds) {
        foreach ($variant in (Get-HostedOrder @($programs.Keys) $round)) {
            foreach ($group in $groups) {
                $stage = "$Mode/$round/$variant/$group"
                Write-Host "Measuring $stage"
                $ok = Invoke-SeriesRound $programs[$variant] $variant $group $round $Mode
                if ($ok -isnot [bool] -or !$ok) { $failed = $true }
                $metadata.elapsedMs = $timer.ElapsedMilliseconds
                [IO.File]::WriteAllText((Join-Path $output 'metadata.json'), (ConvertTo-Json -InputObject $metadata -Depth 8))
            }
        }
    }
    $stage = 'cleanup'
    Assert-SeriesSession
} catch {
    [Console]::Error.WriteLine("Electron measurement failed at $stage.")
    $failed = $true
} finally {
    if ($writer) { $writer.Dispose() }
}
if ($failed) { exit 1 }
