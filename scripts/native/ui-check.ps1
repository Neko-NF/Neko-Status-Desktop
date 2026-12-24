#Requires -Version 7.3
using namespace System.Windows.Automation
using namespace System.Diagnostics

# Only run against a freshly built candidate on an ephemeral hosted worker.
# No override, screenshots, UIA tree dumps, clipboard or global input.
[CmdletBinding()]
param([Parameter(Mandatory)][string]$Binary)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
if (!$IsWindows -or $env:GITHUB_ACTIONS -cne 'true' -or
    $env:RUNNER_ENVIRONMENT -cne 'github-hosted' -or $env:RUNNER_OS -cne 'Windows' -or
    $env:RUNNER_ARCH -cne 'X64' -or [Runtime.InteropServices.RuntimeInformation]::ProcessArchitecture -ne 'X64') {
    throw 'Requires a disposable GitHub-hosted Windows x64 worker.'
}

function Start-NekoCandidate {
    $spec = [ProcessStartInfo]::new($program)
    $spec.WorkingDirectory = $lab.FullName
    $spec.UseShellExecute = $false
    $spec.RedirectStandardOutput = $true
    $spec.RedirectStandardError = $true
    # Do not pass repository credentials, network settings or a real home.
    $spec.Environment.Clear()
    $spec.Environment['SystemRoot'] = $env:SystemRoot
    $spec.Environment['windir'] = $env:SystemRoot
    $spec.Environment['SystemDrive'] = $env:SystemDrive
    $spec.Environment['PATH'] = [Environment]::SystemDirectory
    foreach ($key in 'USERPROFILE','TEMP','TMP','APPDATA','LOCALAPPDATA') {
        $spec.Environment[$key] = $lab.FullName
    }
    $spec.Environment['NEKO_NEXT_HOME'] = $homeDir
    $proc = [Process]::Start($spec)
    $null = $proc.StandardOutput.BaseStream.CopyToAsync([IO.Stream]::Null)
    $null = $proc.StandardError.BaseStream.CopyToAsync([IO.Stream]::Null)
    return $proc
}

function Wait-NekoState([scriptblock]$Probe, [int]$Seconds = 15) {
    $clock = [Stopwatch]::StartNew()
    while ($clock.Elapsed.TotalSeconds -lt $Seconds) {
        if ($owner.HasExited) { throw 'Unexpected exit' }
        try {
            $reached = & $Probe
            if ($reached) { return $reached }
        } catch [ElementNotAvailableException] {
            # AccessKit replaces the page's nodes during a transition.
        }
        Start-Sleep -Milliseconds 75
    }
    throw 'UI state did not settle'
}

function Get-NekoVisibleWindow {
    Wait-NekoState {
        $candidate = [NekoNativeUi]::Find($owner)
        if ($candidate -ne [IntPtr]::Zero) { return $candidate }
    } 35
}

function Find-NekoControl([string]$Name, [ControlType]$Kind = [ControlType]::Button) {
    if (![NekoNativeUi]::Visible($owner, $window)) { return }
    $root = [AutomationElement]::FromHandle($window)
    if ($root.Current.ProcessId -ne $owner.Id) { throw 'Different window owner' }
    # Never walk the desktop root or read the names of unrelated controls.
    $query = [AndCondition]::new([Condition[]]@(
        [PropertyCondition]::new([AutomationElement]::ProcessIdProperty, [int]$owner.Id)
        [PropertyCondition]::new([AutomationElement]::ControlTypeProperty, $Kind)
        [PropertyCondition]::new([AutomationElement]::NameProperty, $Name)
    ))
    $element = $root.FindFirst([TreeScope]::Descendants, $query)
    if ($null -ne $element -and $element.Current.ProcessId -eq $owner.Id) { return $element }
}

function Assert-NekoHome {
    $sourceStage = $script:stage
    $script:stage = "$sourceStage-controls"
    $null = Wait-NekoState {
        (Find-NekoControl '设置') -and
        (Find-NekoControl '连接服务') -and
        (Find-NekoControl '隐私试算')
    }
    $script:stage = "$sourceStage-local"
    $null = Wait-NekoState {
        (Find-NekoControl 'Fixture' ([ControlType]::Text)) -and
        (Find-NekoControl '只在本机' ([ControlType]::Text)) -and
        (Find-NekoControl '全部关闭' ([ControlType]::Text)) -and
        !(Find-NekoControl '暂停分享')
    }
    $script:stage = $sourceStage
}

function Invoke-NekoButton([ValidateSet('设置','退出 Neko','连接服务')][string]$Name) {
    $element = Wait-NekoState {
        $button = Find-NekoControl $Name
        if ($null -ne $button -and $button.Current.IsEnabled) { return $button }
    }
    $action = $element.GetCurrentPattern([InvokePattern]::Pattern)
    if (![NekoNativeUi]::Visible($owner, $window) -or $element.Current.ProcessId -ne $owner.Id) {
        throw 'Target no longer available'
    }
    try { $action.Invoke() } catch [ElementNotAvailableException] {
        # An exit can destroy the provider during Invoke. The caller
        # still has to observe exit code zero from the original process.
        if ($Name -cne '退出 Neko') { throw }
    }
}

function Get-NekoSelection([string]$Name, [bool]$Expected) {
    $item = Find-NekoControl $Name ([ControlType]::RadioButton)
    if ($null -eq $item -or !$item.Current.IsEnabled) { return }
    $pattern = $item.GetCurrentPattern([SelectionItemPattern]::Pattern)
    if ($pattern.Current.IsSelected -eq $Expected) { return $pattern }
}

function Test-NekoFocus([string]$Name, [ControlType]$Kind = [ControlType]::Button) {
    $element = Find-NekoControl $Name $Kind
    return $null -ne $element -and $element.Current.IsEnabled -and $element.Current.HasKeyboardFocus
}

function Select-NekoChoice([ValidateSet('深色','账号登录','设备密钥')][string]$Name) {
    $selector = Wait-NekoState { Get-NekoSelection $Name $false }
    if (![NekoNativeUi]::Visible($owner, $window)) { throw 'Target disappeared' }
    $selector.Select()
    $null = Wait-NekoState { Get-NekoSelection $Name $true }
}

function Get-NekoTestName([AllowEmptyString()][string]$Expected) {
    # There is no generic read helper. Never query the value of other fields.
    $field = Find-NekoControl '用户名' ([ControlType]::Edit)
    if (!$field -or !$field.Current.HasKeyboardFocus -or !$field.Current.IsEnabled -or
        $field.Current.IsPassword -or $field.Current.Name -cne '用户名') { return }
    $value = $field.GetCurrentPattern([ValuePattern]::Pattern)
    if (!$value.Current.IsReadOnly -and $value.Current.Value -ceq $Expected) { return $value }
}

function Test-NekoChineseEditing {
    $script:stage = 'connection-form'
    Invoke-NekoButton '连接服务'
    $null = Wait-NekoState { Get-NekoSelection '设备密钥' $true }
    $script:stage = 'login-choice'
    Select-NekoChoice '账号登录'
    $script:stage = 'username-focus'
    $edit = Wait-NekoState { Get-NekoTestName '' }
    $script:stage = 'username-write'
    if (![NekoNativeUi]::Visible($owner, $window)) { throw 'Lost login form' }
    $edit.SetValue('示例用户甲')
    $null = Wait-NekoState { Get-NekoTestName '示例用户甲' }
    $script:stage = 'username-edit'
    [NekoNativeUi]::Backspace($owner,$window)
    $null = Wait-NekoState { Get-NekoTestName '示例用户' }
    $script:stage = 'password-tab'
    [NekoNativeUi]::Tab($owner,$window)
    $null = Wait-NekoState {
        $password = Find-NekoControl '密码' ([ControlType]::Edit)
        $password -and $password.Current.IsPassword -and $password.Current.HasKeyboardFocus
    }
    $script:stage = 'method-reset'
    Select-NekoChoice '设备密钥'
    Select-NekoChoice '账号登录'
    $null = Wait-NekoState { Get-NekoTestName '' }
    $script:stage = 'login-escape'
    [NekoNativeUi]::Escape($owner,$window)
    Assert-NekoHome
    $null = Wait-NekoState { Test-NekoFocus '连接服务' }
    if ([IO.File]::Exists($profileFile)) { throw 'Unsubmitted form persisted' }
}

function Assert-NekoDark {
    $null = Wait-NekoState {
        (Find-NekoControl '返回') -and
        (Get-NekoSelection '深色' $true) -and
        (Get-NekoSelection '跟随系统' $false) -and
        (Get-NekoSelection '浅色' $false)
    }
    # Read only the synthetic settings made in this run. Do not emit them.
    $settings = [IO.File]::ReadAllText($profileFile) | ConvertFrom-Json -AsHashtable
    if ($settings.version -ne 1 -or $settings.prefs.theme -cne 'dark' -or
        !$settings.Contains('protectedKey') -or $null -ne $settings.protectedKey) {
        throw 'Unexpected profile state'
    }
}

$owner = $second = $lab = $failure = $null
$stage = 'candidate'
try {
    $file = Get-Item -LiteralPath $Binary
    if ($file -isnot [IO.FileInfo] -or $file.Name -cne 'NekoNextNative.exe' -or
        ($file.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
        $file.VersionInfo.ProductName -cne 'Neko Next Native' -or
        $file.VersionInfo.OriginalFilename -cne 'NekoNextNative.exe' -or
        [Process]::GetProcessesByName('NekoNextNative').Length -ne 0) {
        throw 'Unexpected candidate or prior instance'
    }
    $program = $file.FullName
    $stage = 'automation-runtime'
    Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes
    Add-Type -Path (Join-Path $PSScriptRoot 'UiCheck.cs')
    $stage = 'launch'
    $lab = [IO.Directory]::CreateTempSubdirectory('neko-native-ui-')
    $homeDir = Join-Path $lab.FullName 'profile'
    $profileFile = Join-Path $homeDir 'profile.v1.json'
    $owner = Start-NekoCandidate
    $window = Get-NekoVisibleWindow
    $stage = 'home-accessibility'
    Assert-NekoHome
    $stage = 'startup-profile'
    if ([IO.File]::Exists($profileFile)) { throw 'Unexpected startup write' }

    Test-NekoChineseEditing

    $stage = 'settings-invoke'
    Invoke-NekoButton '设置'
    $null = Wait-NekoState { (Find-NekoControl '返回') -and (Get-NekoSelection '跟随系统' $true) }
    $stage = 'theme-select'
    Select-NekoChoice '深色'
    Assert-NekoDark
    $stage = 'theme-focus'
    $null = Wait-NekoState { Test-NekoFocus '深色' ([ControlType]::RadioButton) }

    $stage = 'escape-back'
    [NekoNativeUi]::Escape($owner, $window)
    Assert-NekoHome
    $stage = 'focus-return'
    $null = Wait-NekoState { Test-NekoFocus '设置' }
    [NekoNativeUi]::Enter($owner, $window)
    Assert-NekoDark
    [NekoNativeUi]::Escape($owner, $window)
    Assert-NekoHome
    $stage = 'escape-hide'
    [NekoNativeUi]::Escape($owner, $window)
    $null = Wait-NekoState {
        [NekoNativeUi]::Hidden($owner, $window) -and [NekoNativeUi]::Find($owner) -eq [IntPtr]::Zero
    } 10

    $stage = 'second-launch'
    $second = Start-NekoCandidate
    if (!$second.WaitForExit(8000) -or $second.ExitCode -ne 0) { throw 'Not forwarded' }
    $window = Get-NekoVisibleWindow
    $stage = 'restored-home'
    Assert-NekoHome
    $stage = 'restored-theme'
    Invoke-NekoButton '设置'
    Assert-NekoDark
    $stage = 'ordered-exit'
    [NekoNativeUi]::PageDown($owner, $window)
    Invoke-NekoButton '退出 Neko'
    if (!$owner.WaitForExit(11000) -or $owner.ExitCode -ne 0) { throw 'Unclean exit' }
} catch {
    # Do not expose exception data, paths, profile contents or UIA labels.
    $failure = $stage
} finally {
    foreach ($proc in @($second, $owner)) {
        if ($null -eq $proc) { continue }
        try {
            if (!$proc.HasExited) {
                $proc.Kill()
                if (!$proc.WaitForExit(5000)) { throw 'Process cleanup timeout' }
            }
            $proc.Dispose()
        } catch { $failure = 'process-cleanup' }
    }
    if ($null -ne $lab) {
        try { $lab.Delete($true) } catch { $failure = 'temporary-profile-cleanup' }
    }
}
if ($null -ne $failure) { throw "Native UI verification failed at $failure." }
[ordered]@{
    window='visible'; accessibility='AccessKit'; theme='dark'; escape='back-and-hide'
    editing='synthetic-cjk'; password='tab-and-role'; focus='restored'
    activation='restored'; sharing='off'; exit='clean'
} | ConvertTo-Json -Compress
