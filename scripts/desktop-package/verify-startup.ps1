#Requires -Version 7.4
using namespace System.Diagnostics
using namespace System.Windows.Automation

# Called only by verify.ps1, after it verifies the installed package and
# immediately before it runs the verified uninstaller. No registry writes by
# this probe and no command line is ever obtained from the registry.
[CmdletBinding()]
param([Parameter(Mandatory)][ValidatePattern('^[0-9a-f]{64}\z')][string]$ExpectedDigest)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
if (!$IsWindows -or $env:GITHUB_ACTIONS -cne 'true' -or
    $env:RUNNER_ENVIRONMENT -cne 'github-hosted' -or $env:RUNNER_OS -cne 'Windows' -or
    $env:RUNNER_ARCH -cne 'X64' -or !$env:RUNNER_TEMP -or !$env:GITHUB_WORKSPACE -or
    [Runtime.InteropServices.RuntimeInformation]::ProcessArchitecture -ne 'X64' -or
    [Threading.Thread]::CurrentThread.GetApartmentState() -ne 'MTA') {
    throw 'Requires the disposable hosted Windows x64 package job in MTA.'
}

$probeSource = @'
using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;

public sealed class NekoLoginProbe {
    // Only the unexpanded, complete value including its terminating NUL is
    // ours. Missing, mismatched and unreadable values have distinct outcomes.
    [DllImport("advapi32.dll", CharSet=CharSet.Unicode)]
    static extern int RegOpenKeyEx(IntPtr key, string path, int options, int rights, out IntPtr handle);
    [DllImport("advapi32.dll", CharSet=CharSet.Unicode)]
    static extern int RegQueryValueEx(IntPtr key, string name, IntPtr reserved, out int type, [Out] byte[] buffer, ref int length);
    [DllImport("advapi32.dll")]
    static extern int RegCloseKey(IntPtr key);

    internal static bool Match(int status, int kind, byte[] data, int length, string program) {
        if (status == 2) return false;
        byte[] expected = Encoding.Unicode.GetBytes("\"" + program + "\" --background\0");
        if (status != 0 || kind != 1 || length != expected.Length ||
            !data.AsSpan(0, length).SequenceEqual(expected)) throw new InvalidOperationException();
        return true;
    }
    public static bool Registered(string program) {
        var current = new IntPtr(unchecked((int)0x80000001));
        int rc = RegOpenKeyEx(current, @"Software\Microsoft\Windows\CurrentVersion\Run",
                              0, 0x0101, out IntPtr run); // 64-bit view, query only
        if (rc == 2 || rc == 3) return false;
        if (rc != 0) throw new InvalidOperationException();
        try {
            byte[] bytes = new byte[520];
            int count = bytes.Length;
            rc = RegQueryValueEx(run, "NekoNextRust", IntPtr.Zero, out int kind, bytes, ref count);
            return Match(rc, kind, bytes, count, program);
        } finally { RegCloseKey(run); }
    }

    delegate bool Visitor(IntPtr hwnd, IntPtr arg);
    [DllImport("user32.dll")] static extern bool EnumThreadWindows(uint thread, Visitor visit, IntPtr arg);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr hwnd);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)]
    static extern int GetClassName(IntPtr hwnd, StringBuilder text, int capacity);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)]
    static extern int GetWindowText(IntPtr hwnd, StringBuilder text, int capacity);

    public IntPtr Observer { get; private set; }
    public IntPtr Tray { get; private set; }
    public IntPtr Main { get; private set; }
    public bool Ready => Observer != IntPtr.Zero && Tray != IntPtr.Zero;
    const string Events = "NekoNextNative.SystemEvents";

    // Distinguish the two hidden windows from the actual winit surface.
    // A minimized or hidden main window is not a window-free startup.
    internal bool Accept(IntPtr hwnd, string kind, string title, bool visible, bool iconic, bool background) {
        if (kind == Events || title == Events) {
            if (kind != Events || title != Events || visible || iconic || Observer != IntPtr.Zero) return false;
            Observer = hwnd;
        } else if (kind == "tray_icon_app") {
            if (title != "" || visible || iconic || Tray != IntPtr.Zero) return false;
            Tray = hwnd;
        } else if (title == "Neko Next" || kind == "Window Class") {
            if (background || kind != "Window Class" || title != "Neko Next" || iconic || Main != IntPtr.Zero) return false;
            if (visible) Main = hwnd;
        }
        return true;
    }
    public static NekoLoginProbe Inspect(Process owner, bool background) {
        if (owner.HasExited) throw new InvalidOperationException();
        owner.Refresh();
        var result = new NekoLoginProbe();
        bool valid = true;
        foreach (ProcessThread thread in owner.Threads) {
            using (thread) {
                EnumThreadWindows((uint)thread.Id, (w, _) => {
                    if (GetWindowThreadProcessId(w, out uint pid) == 0 || pid != owner.Id) return true;
                    var kind = new StringBuilder(80);
                    var title = new StringBuilder(80);
                    if (GetClassName(w, kind, kind.Capacity) == 0) return true;
                    GetWindowText(w, title, title.Capacity);
                    if (GetWindowThreadProcessId(w, out pid) == 0 || pid != owner.Id) return true;
                    valid = result.Accept(w, kind.ToString(), title.ToString(), IsWindowVisible(w), IsIconic(w), background);
                    return valid;
                }, IntPtr.Zero);
                if (!valid) throw new InvalidOperationException();
            }
        }
        if (owner.HasExited) throw new InvalidOperationException();
        return result;
    }
}
'@

function Assert-LoginPath([string]$Path) {
    if ($Path -notmatch '^[a-z]:\\' -or [IO.DriveInfo]::new([IO.Path]::GetPathRoot($Path)).DriveType -ne 'Fixed') {
        throw 'Unsafe root'
    }
    $item = Get-Item -Force -LiteralPath $Path
    while ($null -ne $item) {
        if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Redirected path' }
        $item = if ($item -is [IO.FileInfo]) { $item.Directory } else { $item.Parent }
    }
}

function Start-LoginCandidate([bool]$Background) {
    $info = [ProcessStartInfo]::new($program)
    $info.WorkingDirectory = $scratch
    $info.UseShellExecute = $false
    $info.RedirectStandardOutput = $info.RedirectStandardError = $true
    $info.Environment.Clear()
    $info.Environment['SystemRoot'] = $info.Environment['windir'] = $env:SystemRoot
    $info.Environment['SystemDrive'] = $env:SystemDrive
    $info.Environment['PATH'] = [Environment]::SystemDirectory
    # NEKO_NEXT_HOME disables startup. Use an empty, disposable APPDATA
    # instead. Paths::user resolves both generations beneath that directory.
    $info.Environment['USERPROFILE'] = $scratch
    $info.Environment['APPDATA'] = $roaming
    $info.Environment['LOCALAPPDATA'] = $local
    $info.Environment['TEMP'] = $info.Environment['TMP'] = $temp
    if ($Background) { $info.ArgumentList.Add('--background') }
    $proc = [Process]::Start($info)
    $children.Add($proc)
    $null = $proc.StandardOutput.BaseStream.CopyToAsync([IO.Stream]::Null)
    $null = $proc.StandardError.BaseStream.CopyToAsync([IO.Stream]::Null)
    return $proc
}

function Wait-LoginState([scriptblock]$Probe) {
    $clock = [Stopwatch]::StartNew()
    while ($clock.Elapsed.TotalSeconds -lt 18) {
        if ($owner.HasExited) { throw 'Unexpected exit' }
        try {
            $result = & $Probe
            if ($result) { return $result }
        } catch [ElementNotAvailableException] {
            # Only repeat observations. Never issue a second UI action.
        }
        Start-Sleep -Milliseconds 75
    }
    throw 'Timed out'
}

function Find-LoginControl([string]$Name, [ControlType]$Type = [ControlType]::Button) {
    if (![NekoNativeUi]::Visible($owner, $window)) { throw 'Window lost' }
    $root = [AutomationElement]::FromHandle($window)
    if ($root.Current.ProcessId -ne $owner.Id) { throw 'Wrong owner' }
    $query = [AndCondition]::new([Condition[]]@(
        [PropertyCondition]::new([AutomationElement]::ProcessIdProperty, [int]$owner.Id)
        [PropertyCondition]::new([AutomationElement]::ControlTypeProperty, $Type)
        [PropertyCondition]::new([AutomationElement]::NameProperty, $Name)
    ))
    $item = $root.FindFirst([TreeScope]::Descendants, $query)
    if ($null -ne $item -and $item.Current.ProcessId -eq $owner.Id) { return $item }
}

function Assert-LoginTarget {
    $current = [NekoLoginProbe]::Inspect($owner,$false)
    if (!$current.Ready -or $current.Main -ne $window -or $current.Observer -ne $session.Observer -or
        $current.Tray -ne $session.Tray) { throw 'Replaced target' }
}

function Invoke-LoginButton([ValidateSet('设置','退出 Neko')][string]$Name) {
    $button = Wait-LoginState {
        $item = Find-LoginControl $Name
        if ($item -and $item.Current.IsEnabled -and !$item.Current.IsOffscreen) { return $item }
    }
    $action = $button.GetCurrentPattern([InvokePattern]::Pattern)
    Assert-LoginTarget
    try { $action.Invoke() } catch [ElementNotAvailableException] {
        if ($Name -cne '退出 Neko') { throw }
    }
}

function Get-LoginSwitch([bool]$Enabled) {
    $want = if ($Enabled) { [ToggleState]::On } else { [ToggleState]::Off }
    $control = Wait-LoginState {
        $item = Find-LoginControl '登录 Windows 时启动' ([ControlType]::CheckBox)
        if ($item -and $item.Current.IsEnabled -and !$item.Current.IsOffscreen) {
            $toggle = $item.GetCurrentPattern([TogglePattern]::Pattern)
            if ($toggle.Current.ToggleState -eq $want) { return $toggle }
        }
    }
    Assert-LoginTarget
    if ([NekoLoginProbe]::Registered($program) -ne $Enabled) { throw 'Registry mismatch' }
    return $control
}

function Set-LoginSwitch([bool]$Enabled) {
    $control = Get-LoginSwitch (!$Enabled)
    $control.Toggle()
    $null = Get-LoginSwitch $Enabled
}

function Assert-LoginIdle([bool]$Enabled) {
    if ([Process]::GetProcessesByName('NekoNextNative').Length -ne 0 -or
        [Process]::GetProcessesByName('NekoNextTauri').Length -ne 0 -or
        [NekoLoginProbe]::Registered($program) -ne $Enabled -or
        (Test-Path -LiteralPath (Join-Path $roaming 'Neko Next Rust/profile.v1.json'))) {
        throw 'Unexpected login state'
    }
}

$stage = 'preflight'
$children = [Collections.Generic.List[Process]]::new()
$held = $scratch = $failure = $null
try {
    $workspace = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '../..'))
    if (!$workspace.Equals([IO.Path]::GetFullPath($env:GITHUB_WORKSPACE).TrimEnd('\'),[StringComparison]::OrdinalIgnoreCase)) {
        throw 'Workspace mismatch'
    }
    $program = [IO.Path]::GetFullPath((Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'Programs\Neko Next Native\NekoNextNative.exe'))
    $release = Join-Path $workspace 'native/desktop/target/release/NekoNextNative.exe'
    foreach ($path in @($program,$release,$env:RUNNER_TEMP)) { Assert-LoginPath $path }
    # Hold this installation against write and replacement until every
    # launch has ended. No executable path is supplied by a user or UI.
    $held = [IO.File]::Open($program,[IO.FileMode]::Open,[IO.FileAccess]::Read,[IO.FileShare]::Read)
    $metadata = [FileVersionInfo]::GetVersionInfo($program)
    if ($metadata.ProductName -cne 'Neko Next Native' -or $metadata.OriginalFilename -cne 'NekoNextNative.exe' -or
        [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($held)) -ne $ExpectedDigest -or
        (Get-FileHash -LiteralPath $release -Algorithm SHA256).Hash -ne $ExpectedDigest) {
        throw 'Unexpected build'
    }
    $stage = 'runtime'
    Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes
    Add-Type -Path (Join-Path $workspace 'scripts/native/UiCheck.cs')
    Add-Type -TypeDefinition $probeSource
    $scratch = (New-Item -ItemType Directory -Path (Join-Path $env:RUNNER_TEMP ('neko-login-' + [Guid]::NewGuid().ToString('N')))).FullName
    $roaming = Join-Path $scratch 'AppData/Roaming'
    $local = Join-Path $scratch 'AppData/Local'
    $temp = Join-Path $scratch 'Temp'
    foreach ($directory in @($roaming,$local,$temp)) {
        $null = [IO.Directory]::CreateDirectory($directory)
        Assert-LoginPath $directory
    }

    foreach ($background in @($false,$true)) {
        $phase = if ($background) { 'background' } else { 'initial' }
        $stage = "$phase-launch"
        Assert-LoginIdle $background
        $owner = Start-LoginCandidate $background
        $session = Wait-LoginState {
            $seen = [NekoLoginProbe]::Inspect($owner,$background)
            if ($seen.Ready -and ($background -or $seen.Main -ne [IntPtr]::Zero)) { return $seen }
        }
        if ($background) {
            $stage = 'background-window-free'
            # The observer is created before the tray. Require both to
            # remain live across an idle interval without any winit surface.
            if (!$owner.WaitForInputIdle(8000)) { throw 'Window thread not ready' }
            $clock = [Stopwatch]::StartNew()
            do {
                $seen = [NekoLoginProbe]::Inspect($owner,$true)
                if ($seen.Observer -ne $session.Observer -or $seen.Tray -ne $session.Tray) {
                    throw 'Lost background host'
                }
                Start-Sleep -Milliseconds 75
            } while ($clock.ElapsedMilliseconds -lt 1500)
            $stage = 'background-activate'
            $second = Start-LoginCandidate $false
            if (!$second.WaitForExit(8000) -or $second.ExitCode -ne 0) { throw 'Activation not forwarded' }
        }

        $stage = "$phase-local"
        $window = Wait-LoginState {
            $seen = [NekoLoginProbe]::Inspect($owner,$false)
            if ($seen.Main -ne [IntPtr]::Zero) { return $seen.Main }
        }
        Assert-LoginTarget
        $null = Wait-LoginState {
            (Find-LoginControl '只在本机' ([ControlType]::Text)) -and
            (Find-LoginControl '全部关闭' ([ControlType]::Text)) -and
            (Find-LoginControl '连接服务') -and (Find-LoginControl '收回托盘') -and
            !(Find-LoginControl '暂停分享')
        }
        $stage = "$phase-settings"
        Invoke-LoginButton '设置'
        $null = Wait-LoginState { Find-LoginControl '返回' }
        [NekoNativeUi]::PageDown($owner,$window)
        if ($background) {
            $stage = 'background-disable'
            Set-LoginSwitch $false
        }
        $stage = "$phase-enable"
        Set-LoginSwitch $true
        $stage = "$phase-exit"
        [NekoNativeUi]::PageDown($owner,$window)
        Invoke-LoginButton '退出 Neko'
        if (!$owner.WaitForExit(11000) -or $owner.ExitCode -ne 0) { throw 'Unclean exit' }
        Assert-LoginIdle $true
    }
} catch {
    # Never print identities, paths, UIA details, registry data or exceptions.
    $failure = $stage
} finally {
    foreach ($proc in $children) {
        try {
            if (!$proc.HasExited) {
                $proc.Kill()
                if (!$proc.WaitForExit(5000)) { throw 'Cleanup timeout' }
            }
            $proc.Dispose()
        } catch { $failure = 'process-cleanup' }
    }
    if ($null -ne $held) { $held.Dispose() }
    if ($null -ne $scratch) {
        try {
            Assert-LoginPath $scratch
            [IO.Directory]::Delete($scratch,$true)
        } catch { $failure = 'fixture-cleanup' }
    }
}
if ($failure) { throw "Native startup verification failed at $failure." }
Write-Output 'Native startup registered, hidden entry activated, sharing off, disabled and re-enabled for uninstall.'
