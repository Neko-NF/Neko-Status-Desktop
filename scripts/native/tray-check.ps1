#Requires -Version 7.3
# No Explorer automation, global input, desktop capture, or system settings.
# The ignored Rust test independently enforces the same opt-in and host guard.
[CmdletBinding()]
param()

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
if (!$IsWindows -or $env:GITHUB_ACTIONS -cne 'true' -or
    $env:RUNNER_ENVIRONMENT -cne 'github-hosted' -or $env:RUNNER_OS -cne 'Windows' -or
    $env:RUNNER_ARCH -cne 'X64' -or $env:NEKO_HOSTED_TRAY_CHECK -cne '1' -or
    [Runtime.InteropServices.RuntimeInformation]::ProcessArchitecture -ne 'X64') {
    throw 'Requires explicit opt-in on a disposable GitHub-hosted Windows x64 worker.'
}

# The regular all-targets run has already built the integration test. Avoid
# network access, and refuse a zero-test success if the filter stops matching.
$PSNativeCommandUseErrorActionPreference = $false
Push-Location (Join-Path $PSScriptRoot '../../native/desktop')
try {
    $markers = @(
        & cargo test --offline --locked --quiet -p neko-native --test tray -- --ignored --exact hosted_tray_recovery --nocapture --test-threads=1 2>&1 |
            ForEach-Object {
                if ($_.ToString() -cmatch '^NEKO_TRAY_CHECK=([A-Za-z]{1,40})$') { $Matches[1] }
            }
    )
    $result = $LASTEXITCODE
} finally {
    Pop-Location
}
if ($markers.Count -ne 1) {
    throw 'TrayProbeIncomplete. The dedicated Windows test did not return one result.'
}
switch -CaseSensitive ($markers[0]) {
    'ShellUnavailable' { throw 'TrayShellUnavailable. No Windows Shell is attached to this worker. Notification area recovery is unverified.' }
    'InitialModifyRejected' { throw 'TrayRegistrationUnavailable. The Shell did not accept an initial icon update. Recovery is unverified.' }
    'MissingIconAccepted' { throw 'TrayProbeUnreliable. A tooltip update succeeded after removing the fixture icon.' }
    'RestoreModifyRejected' { throw 'TrayRecoveryFailed. The icon did not accept a tooltip update after a targeted TaskbarCreated message.' }
    'Passed' {
        if ($result -ne 0) { throw 'TrayProbeExitFailed' }
        Write-Output 'Windows Shell accepted the test icon, rejected a change after removal, and accepted it after targeted recovery. The native Pause item followed ready, active and paused states.'
    }
    default { throw "TrayProbeFailed. $($markers[0])" }
}
