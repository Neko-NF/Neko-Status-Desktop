# On a disposable Windows runner, address only windows created by this process.
# No global keyboard or mouse input, clipboard reads, screenshots or broadcast.
[CmdletBinding()]
param(
    [Parameter(Mandatory)][ValidateSet("Tauri","Native")][string]$Runtime,
    [Parameter(Mandatory)][string]$Binary,
    [switch]$Isolated
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
if (!$IsWindows -or (!$Isolated -and $env:RUNNER_ENVIRONMENT -ne 'github-hosted')) {
    throw 'Requires PowerShell 7 on a disposable Windows host. Use -Isolated only on that host.'
}
$program = (Resolve-Path -LiteralPath $Binary).Path
$stem = "NekoNext$Runtime"
if ([IO.Path]::GetFileName($program) -ne "$stem.exe" -or
    [Diagnostics.FileVersionInfo]::GetVersionInfo($program).ProductName -ne "Neko Next $Runtime") {
    throw 'Unexpected candidate identity'
}
if (Get-Process -Name $stem -ErrorAction SilentlyContinue) { throw 'The test requires its own desktop' }
Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class NekoWindows {
    delegate bool Callback(IntPtr window, IntPtr arg);
    [DllImport("user32")] static extern bool EnumWindows(Callback fn, IntPtr arg);
    [DllImport("user32")] static extern uint GetWindowThreadProcessId(IntPtr window, out uint owner);
    [DllImport("user32")] static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr window, StringBuilder text, int size);
    [DllImport("user32", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr window, StringBuilder text, int size);
    [DllImport("user32", CharSet = CharSet.Unicode)] static extern bool PostMessage(IntPtr window, uint msg, IntPtr wParam, IntPtr lParam);

    public static IntPtr Find(int pid, string hiddenClass) {
        IntPtr match = IntPtr.Zero;
        EnumWindows((w, arg) => {
            uint owner;
            GetWindowThreadProcessId(w, out owner);
            if (owner != pid) return true;
            var name = new StringBuilder(128);
            if (String.IsNullOrEmpty(hiddenClass)) {
                if (!IsWindowVisible(w)) return true;
                GetWindowText(w, name, name.Capacity);
                if (name.ToString() != "Neko Next") return true;
            } else {
                GetClassName(w, name, name.Capacity);
                if (name.ToString() != hiddenClass) return true;
            }
            match = w;
            return false;
        }, IntPtr.Zero);
        return match;
    }

    public static bool Notify(int pid, string hiddenClass, uint message, int arg) {
        var w = Find(pid, hiddenClass);
        uint current;
        return w != IntPtr.Zero && GetWindowThreadProcessId(w, out current) != 0 &&
            current == pid && PostMessage(w, message, new IntPtr(arg), IntPtr.Zero);
    }
}
'@

$baseline = $env:NEKO_NEXT_HOME
$folder = [IO.Directory]::CreateTempSubdirectory('neko-lab-')
$env:NEKO_NEXT_HOME = $folder.FullName
$observer = "$stem.SystemEvents"
$owner = $null
$second = $null
function Wait-NekoWindowState([bool]$Visible) {
    $clock = [Diagnostics.Stopwatch]::StartNew()
    while ($clock.Elapsed.TotalSeconds -lt 40) {
        if ($owner.HasExited) { throw "Owner exited early with code $($owner.ExitCode)" }
        $shown = [NekoWindows]::Find($owner.Id,'') -ne [IntPtr]::Zero
        if ($shown -eq $Visible) { return $clock.ElapsedMilliseconds }
        Start-Sleep -Milliseconds 40
    }
    throw "Timed out waiting for visible=$Visible"
}
function Send-NekoSystemEvent([uint32]$Code,[int]$Argument) {
    if (![NekoWindows]::Notify($owner.Id,$observer,$Code,$Argument)) { throw 'No dedicated service observer' }
}
try {
    $owner = Start-Process -PassThru -FilePath $program
    $first = Wait-NekoWindowState $true
    # An unready WebView closes itself on startup failure.
    Start-Sleep -Seconds 3
    if (![NekoWindows]::Notify($owner.Id,'',0x10,0)) { throw 'Visible desktop did not accept WM_CLOSE' }
    $hidden = Wait-NekoWindowState $false
    Send-NekoSystemEvent 0x02b1 7 # WTS_SESSION_LOCK, targeted simulation
    Send-NekoSystemEvent 0x0218 4 # PBT_APMSUSPEND
    Start-Sleep -Seconds 1
    Send-NekoSystemEvent 0x0218 18
    Send-NekoSystemEvent 0x02b1 8
    Start-Sleep -Seconds 22
    if ($owner.HasExited -or [NekoWindows]::Find($owner.Id,'') -ne [IntPtr]::Zero) {
        throw 'Background lifetime violated'
    }
    $second = Start-Process -PassThru -FilePath $program
    $restored = Wait-NekoWindowState $true
    if (!$second.WaitForExit(8000) -or $second.ExitCode -ne 0) { throw 'Second launch was not forwarded' }
    Start-Sleep -Seconds 2
    Send-NekoSystemEvent 0x16 1 # Only this application's hidden HWND receives the synthetic end-session message.
    if (!$owner.WaitForExit(9000) -or $owner.ExitCode -ne 0) { throw 'Unclean shutdown' }
    [ordered]@{runtime=$Runtime; visibleMs=$first; hiddenMs=$hidden; visibleAgainMs=$restored; exit=$owner.ExitCode} | ConvertTo-Json
} finally {
    foreach ($proc in @($second,$owner)) {
        if ($null -ne $proc) {
            if (!$proc.HasExited) { $proc.Kill($true); $null=$proc.WaitForExit(5000) }
            $proc.Dispose()
        }
    }
    $env:NEKO_NEXT_HOME = $baseline
    # The only removable files are under the directory created above for this run.
    # WebView2 may still be flushing its profile after the owner has exited.
    # Do not terminate other applications' shared browser processes.
    $cleanup = [Diagnostics.Stopwatch]::StartNew()
    while ([IO.Directory]::Exists($folder.FullName)) {
        try {
            [IO.Directory]::Delete($folder.FullName, $true)
        } catch [IO.IOException], [UnauthorizedAccessException] {
            if ($cleanup.Elapsed.TotalSeconds -ge 20) { throw }
            Start-Sleep -Milliseconds 250
        }
    }
}
