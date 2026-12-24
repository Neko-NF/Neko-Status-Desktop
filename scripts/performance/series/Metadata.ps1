# All returned values are bounded numeric facts, known labels or digests.
function Get-SeriesBinary([string]$Program, [string]$Variant) {
    $electron = $Variant -in 'Baseline','Web','Electron'
    $name = if ($Variant -eq 'Baseline') { 'NekoStatus' } elseif ($electron) { 'NekoNextElectron' } else { 'NekoNext' + $Variant }
    $product = if ($Variant -eq 'Baseline') { 'NekoStatus' } elseif ($electron) { 'Neko Next' } else { 'Neko Next ' + $Variant }
    $info = [Diagnostics.FileVersionInfo]::GetVersionInfo($Program)
    if ([IO.Path]::GetFileNameWithoutExtension($Program) -cne $name -or [IO.Path]::GetExtension($Program) -cne '.exe' -or $info.ProductName -cne $product) {
        throw 'Unexpected binary identity'
    }
    $asar = $null
    $runtime = $null
    $bytes = (Get-Item -LiteralPath $Program).Length
    if ($electron) {
        $directory = [IO.Path]::GetDirectoryName($Program)
        $resources = Join-Path $directory 'resources'
        if ($Variant -ne 'Baseline' -and ![IO.File]::Exists((Join-Path $resources 'koffi/win32_x64/koffi.node'))) {
            throw 'Missing Windows bindings'
        }
        if ([IO.File]::Exists((Join-Path $resources 'NekoPresenceAgent.exe'))) { throw 'Unexpected agent' }
        $asar = (Get-FileHash -Algorithm SHA256 -LiteralPath (Join-Path $resources 'app.asar')).Hash
        $bytes = [long](Get-ChildItem -LiteralPath $directory -Recurse -File -Force | Measure-Object -Property Length -Sum).Sum
        $package = if ($Variant -eq 'Baseline') { 'dist/reference/node_modules/electron/package.json' } else { 'node_modules/electron/package.json' }
        $runtime = (Get-Content -LiteralPath $package -Raw | ConvertFrom-Json).version
        if ($runtime -isnot [string] -or $runtime -cnotmatch '^\d+\.\d+\.\d+$') { throw 'Invalid Electron version' }
    }
    return [ordered]@{
        variant=$Variant; binary=(Get-FileHash -Algorithm SHA256 -LiteralPath $Program).Hash
        asar=$asar; applicationBytes=$bytes; electron=$runtime
    }
}

function Get-SeriesTools {
    $cpu = (Get-CimInstance Win32_Processor -Property Name | Select-Object -First 1).Name.Trim()
    if ($cpu -cnotmatch '^[a-zA-Z0-9_.() @+\-]{1,120}$') { $cpu = 'other' }
    $node = & node -p 'process.versions.node'
    $compiler = & rustc --version
    if ($node -isnot [string] -or $node -cnotmatch '^\d+\.\d+\.\d+$' -or
        $compiler -isnot [string] -or $compiler -cnotmatch '^rustc (\d+\.\d+\.\d+)\b') { throw 'Tool versions unavailable' }
    $rust = $Matches[1]
    $browser = @()
    $installation = Join-Path ${env:ProgramFiles(x86)} 'Microsoft/EdgeWebView/Application'
    if ([IO.Directory]::Exists($installation)) {
        $browser = @(Get-ChildItem -LiteralPath $installation -Directory | ForEach-Object {
            if ($_.Name -cmatch '^\d+(\.\d+){3}$' -and [IO.File]::Exists((Join-Path $_.FullName 'msedgewebview2.exe'))) { $_.Name }
        })
    }
    return [ordered]@{
        cpu=$cpu; architecture='x64'; node=$node; rustc=$rust
        webViewInstallations=$browser; dotnet=[Environment]::Version.ToString()
    }
}

function Get-SeriesScripts {
    $digest = [ordered]@{}
    $sources = @(
        'Series.ps1','Driver.ps1','Metadata.ps1','Service.ps1','Timeline.ps1','Window.cs','Accounting.cs','fixture.mjs',
        'summary.mjs','metrics.mjs','verify-pair.mjs','../hosted/Driver.ps1','../hosted/Projection.ps1','../hosted/Desktop.cs',
        '../ProcessTree.ps1','../ProcessCounters.ps1','../interaction/Probe.ps1','../interaction/Windows.cs',
        '../interaction/Workflow.cs','../baseline/prepare.mjs','../baseline/fixture.mjs','../baseline/policy.cjs',
        '../baseline/entry.cjs','../../../tests/next/server.mjs','../../next.mjs','../../../.github/workflows/desktop-series.yml'
    )
    foreach ($path in $sources) {
        $digest[$path] = (Get-FileHash -Algorithm SHA256 -LiteralPath (Join-Path $PSScriptRoot $path)).Hash
    }
    return $digest
}
