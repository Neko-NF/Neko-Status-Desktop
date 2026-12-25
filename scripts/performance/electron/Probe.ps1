#Requires -Version 7.4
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
    if ($plan.Count -ne 2 -or $plan.stage -cne 'Probe' -or $plan.attempt -isnot [long] -or $plan.attempt -lt 1) { throw }

    # Avoid the account's TEMP alias. Both extracted applications, all
    # ephemeral profiles created by Invoke-SeriesRound and the output use
    # this runner-owned root. Upload only the four named evidence files.
    $stage = 'isolation'
    $temp = Get-Item -LiteralPath $env:RUNNER_TEMP
    if (!$temp.PSIsContainer -or ($temp.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw }
    $env:TEMP = $env:TMP = $temp.FullName
    if ([IO.Path]::TrimEndingDirectorySeparator([IO.Path]::GetTempPath()) -ne $temp.FullName) { throw }
    $output = (New-Item -ItemType Directory -Path (Join-Path $temp.FullName 'neko-electron-measure')).FullName
    $packages = [IO.Directory]::CreateTempSubdirectory('neko-packages-').FullName
    $stage = 'packages'
    Copy-Item -Recurse -LiteralPath dist/reference/dist/win-unpacked -Destination (Join-Path $packages 'reference')
    $zip = @(Get-ChildItem -File -Path 'dist/electron-next/NekoNext-Electron-*-win-x64.zip')
    if ($zip.Count -ne 1) { throw }
    $digest = (Get-FileHash -Algorithm SHA256 -LiteralPath $zip[0].FullName).Hash
    $sums = Get-Content -Raw -LiteralPath dist/electron-next/SHA256SUMS.txt
    if ($sums.TrimEnd() -cne ($digest.ToLowerInvariant() + '  ' + $zip[0].Name)) { throw }
    [IO.Compression.ZipFile]::ExtractToDirectory($zip[0].FullName, (Join-Path $packages 'current'))
    $programs = [ordered]@{
        Baseline = Join-Path $packages 'reference/NekoStatus.exe'
        Electron = Join-Path $packages 'current/NekoNextElectron.exe'
    }
    $stage = 'identity'
    $scripts = Get-SeriesScripts
    foreach ($file in 'Probe.ps1','summary.mjs','environment.mjs','plan.json','../../../.github/workflows/electron-measure.yml') {
        $scripts["../electron/$file"] = (Get-FileHash -Algorithm SHA256 -LiteralPath "$PSScriptRoot/$file").Hash
    }
    $metadata = [ordered]@{
        schema=1; mode='Probe'; attempt=$plan.attempt; revision=$env:GITHUB_SHA
        reference='83349259253ccdaaab290e7cbca887b918c30f71'; zipSha256=$digest
        artifacts=@(foreach ($variant in $programs.Keys) { Get-SeriesBinary $programs[$variant] $variant })
        scripts=$scripts; windows=[Collections.Generic.List[object]]::new()
    }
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
        kind='host'; schema=3; revision=$env:GITHUB_SHA; mode='Probe'
        build=[Environment]::OSVersion.Version.ToString(); logical=$logical; ramMiB=[long][math]::Round($machine.TotalPhysicalMemory / 1MB)
        pwsh=$PSVersionTable.PSVersion.ToString(); periodMs=$periodMs
    })
    foreach ($variant in $programs.Keys) {
        foreach ($group in 'default','common') {
            $stage = "$variant/$group"
            Write-Host "Measuring $stage"
            $ok = Invoke-SeriesRound $programs[$variant] $variant $group 1 'Probe'
            if ($ok -isnot [bool] -or !$ok) { $failed = $true }
            [IO.File]::WriteAllText((Join-Path $output 'metadata.json'), (ConvertTo-Json -InputObject $metadata -Depth 8))
        }
    }
    $stage = 'cleanup'
    Assert-SeriesSession

    # No Chromium switches or account profile in the standalone Node check.
    # Run it last so module discovery cannot warm up a measured launch.
    $stage = 'environment'
    $test = @{ Folder=[IO.Directory]::CreateTempSubdirectory('neko-hosted-'); Owner=$null; Forward=$null; Unsafe=$false }
    try {
        $node = (Get-Command node -CommandType Application | Select-Object -First 1).Source
        $info = New-HostedStartInfo $node 'Node' $test.Folder.FullName
        $info.Environment['HOME'] = $test.Folder.FullName
        $info.Environment['NEKO_PROBE'] = '1'
        $info.ArgumentList.Add("$PSScriptRoot/environment.mjs")
        $test.Owner = [Neko.Hosted.Desktop]::Launch($info)
        if (!$test.Owner.WaitForExit(50000) -or $test.Owner.ExitCode -ne 0) { throw }
        Move-Item -LiteralPath (Join-Path $test.Folder.FullName 'environment.json') -Destination $output
    } finally { Stop-SeriesProcesses $test }
    if ($test.Unsafe) { throw }
} catch {
    [Console]::Error.WriteLine("Electron probe failed at $stage.")
    $failed = $true
} finally {
    if ($writer) { $writer.Dispose() }
}
if ($failed) { exit 1 }
