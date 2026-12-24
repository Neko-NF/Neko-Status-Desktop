#Requires -Version 7.4
# No UIA calls or fresh processes. Compile the Windows adapter on a hosted
# Windows runner. Exercise the same control flow on all hosts with fake frames.
$ErrorActionPreference='Stop'
Set-StrictMode -Version Latest
. "$PSScriptRoot/Probe.ps1"
if ($IsWindows -and $env:GITHUB_ACTIONS -ceq 'true' -and $env:RUNNER_ENVIRONMENT -ceq 'github-hosted') {
    Initialize-NekoInteraction
}
$policy = [IO.File]::ReadAllText((Join-Path $PSScriptRoot 'Workflow.cs'))
$tests = [IO.File]::ReadAllText((Join-Path $PSScriptRoot 'Synthetic.cs'))
# Keep fixtures outside the assembly used by the real driver.
$source = $policy.Replace('namespace Neko.Interaction','namespace Neko.Interaction.Synthetic') + [Environment]::NewLine + $tests
Add-Type -TypeDefinition $source -ErrorAction Stop
$count = [Neko.Interaction.Synthetic.Checks]::Run()
Write-Host "Passed $count synthetic interaction checks."
