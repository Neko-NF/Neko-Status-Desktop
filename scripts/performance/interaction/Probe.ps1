#Requires -Version 7.4
# Dot-source once, initialize before starting the stopwatch. The caller
# supervises the returned Task and owns the lifetime of the original process.
function Assert-NekoInteractionHost {
    if (!$IsWindows -or $env:GITHUB_ACTIONS -cne 'true' -or
        $env:RUNNER_ENVIRONMENT -cne 'github-hosted' -or $env:RUNNER_OS -cne 'Windows' -or
        $env:RUNNER_ARCH -cne 'X64' -or [Runtime.InteropServices.RuntimeInformation]::ProcessArchitecture -ne 'X64') {
        throw 'Interaction requires a disposable GitHub-hosted Windows x64 worker.'
    }
}

function Initialize-NekoInteraction {
    Assert-NekoInteractionHost
    if ('Neko.Interaction.Probe' -as [type]) { return }
    $stage = 'assemblies'
    try {
        Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes,WindowsBase -ErrorAction Stop
        # Explicit references replace the default Add-Type reference set.
        # Use the WPF WindowsBase implementation instead of the Core shim.
        $stage = 'references'
        $refs = @(
            foreach ($path in [IO.Directory]::GetFiles((Join-Path $PSHOME 'ref'),'*.dll')) {
                if ([IO.Path]::GetFileName($path) -notin 'WindowsBase.dll','UIAutomationClient.dll','UIAutomationTypes.dll') { $path }
            }
            foreach ($name in 'UIAutomationClient','UIAutomationTypes','WindowsBase') {
                [Reflection.Assembly]::Load([Reflection.AssemblyName]::new($name)).Location
            }
        )
        $stage = 'compilation'
        $source = @((Join-Path $PSScriptRoot 'Workflow.cs'),(Join-Path $PSScriptRoot 'Windows.cs'))
        Add-Type -Path $source -ReferencedAssemblies $refs -ErrorAction Stop
        if (!('Neko.Interaction.Probe' -as [type])) { throw 'Missing probe' }
    } catch {
        # Exception text can contain local file names or process metadata.
        throw "Interaction runtime unavailable at $stage."
    }
}

function Start-NekoInteraction {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory)][Diagnostics.Process]$Owner,
        [Parameter(Mandatory)][string]$Program,
        [Parameter(Mandatory)][ValidateSet('Baseline','Web','Electron','Native','Tauri',IgnoreCase=$false)][string]$Variant,
        [Parameter(Mandatory)][ValidateSet('Ready','Active','Pair',IgnoreCase=$false)][string]$Mode,
        [Parameter(Mandatory)][Diagnostics.Stopwatch]$Watch,
        [string]$Origin = ''
    )
    Assert-NekoInteractionHost
    if (!('Neko.Interaction.Probe' -as [type])) { throw 'Initialize interaction before timing.' }
    try {
        return [Neko.Interaction.Probe]::Start($Owner,$Program,$Variant,$Mode,$Watch,$Origin)
    } catch { throw 'Interaction task could not start.' }
}

function Wait-NekoInteraction {
    [CmdletBinding()]
    param([Parameter(Mandatory)][Threading.Tasks.Task]$Task)
    Assert-NekoInteractionHost
    if ($Task -isnot [Threading.Tasks.Task[Neko.Interaction.Result]]) { throw 'Unexpected interaction task.' }
    try {
        $done = $Task.Wait(45000)
        if ($done) { return $Task.GetAwaiter().GetResult() }
    } catch { throw 'Interaction provider task failed.' }
    # A hung UIA provider must never extend the job indefinitely. The caller
    # must stop this round and clean up its own isolated process on timeout.
    throw 'Interaction provider task timed out.'
}
