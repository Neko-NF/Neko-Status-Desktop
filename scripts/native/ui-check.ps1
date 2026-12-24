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
    $env:RUNNER_ARCH -cne 'X64' -or [Runtime.InteropServices.RuntimeInformation]::ProcessArchitecture -ne 'X64' -or
    [Threading.Thread]::CurrentThread.GetApartmentState() -ne 'MTA') {
    throw 'Requires an MTA shell on a disposable GitHub-hosted Windows x64 worker.'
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

function Invoke-NekoButton([ValidateSet('设置','退出 Neko','连接服务','隐私试算','分享记录','查看全部',
    '查看','预览导入偏好','新增 1 个应用，保留本机 1 个','确认导入','重新读取')][string]$Name) {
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
    $script:stage = 'password-before-edit'
    $before = Wait-NekoState {
        $password = Find-NekoControl '密码' ([ControlType]::Edit)
        if ($password -and $password.Current.IsPassword) { return ($password.GetRuntimeId() -join '.') }
    }
    $script:stage = 'username-edit'
    [NekoNativeUi]::Backspace($owner,$window)
    $null = Wait-NekoState { Get-NekoTestName '示例用户' }
    $script:stage = 'password-target-retired'
    # Compare opaque control identities only. Never read a password.
    $null = Wait-NekoState {
        $password = Find-NekoControl '密码' ([ControlType]::Edit)
        $password -and $password.Current.IsPassword -and
            ($password.GetRuntimeId() -join '.') -cne $before
    }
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

function Add-NekoGeometry([string]$Phase, $Geometry) {
    $evidence.Add([ordered]@{
        phase=$Phase; requestedDip=$requested; dpi=$Geometry.Dpi
        clientPx=@($Geometry.Width, $Geometry.Height)
        framePx=@($Geometry.FrameWidth, $Geometry.FrameHeight)
        workPx=@($Geometry.WorkWidth, $Geometry.WorkHeight)
        maximized=$Geometry.Maximized; constrained=$Geometry.Constrained
        clientInWorkArea=$Geometry.ClientInWorkArea; frameInWorkArea=$Geometry.FrameInWorkArea
    })
}

function Get-NekoButtonBounds([string]$Name, $Geometry) {
    $button = Find-NekoControl $Name
    if (!$button -or !$button.Current.IsEnabled -or !$button.Current.IsKeyboardFocusable -or
        $button.Current.IsOffscreen -or !$button.GetCurrentPattern([InvokePattern]::Pattern)) { return }
    $box = $button.Current.BoundingRectangle
    $minimum = $Geometry.Pixels(24)
    if ($box.Width -ge $minimum -and $box.Height -ge $minimum -and
        $Geometry.InClient($box.X,$box.Y,$box.Width,$box.Height) -and
        $Geometry.OnDesktop($box.X,$box.Y,$box.Width,$box.Height)) { return $box }
}

function Test-NekoHistory($Geometry) {
    # In wide mode the rail label is a Text node. Only a Button can pass.
    $phase = $script:stage
    $entry, $other = if ($Geometry.Wide) { '查看全部','分享记录' } else { '分享记录','查看全部' }
    $script:stage = "$phase-target"
    $null = Wait-NekoState { (Get-NekoButtonBounds $entry $Geometry) -and !(Find-NekoControl $other) }
    $script:stage = "$phase-open"
    Invoke-NekoButton $entry
    $null = Wait-NekoState {
        (Find-NekoControl '返回') -and (Find-NekoControl '分享记录' ([ControlType]::Text)) -and
        (Find-NekoControl '还没有分享记录' ([ControlType]::Text)) -and !(Find-NekoControl '连接服务')
    }
    $script:stage = "$phase-back"
    [NekoNativeUi]::Escape($owner,$window)
    Assert-NekoHome
    $null = Wait-NekoState { Test-NekoFocus $entry }
    $script:stage = $phase
}

function Assert-NekoFooter($Geometry) {
    $null = Wait-NekoState {
        $left = Get-NekoButtonBounds '隐私试算' $Geometry
        $right = Get-NekoButtonBounds '连接服务' $Geometry
        $left -and $right -and $left.Right -le $right.Left -and
            $left.Top -lt $right.Bottom -and $right.Top -lt $left.Bottom
    }
}

function Assert-NekoOpening([string]$Phase, [int]$Width, [int]$Height) {
    $script:requested = @($Width,$Height)
    $script:stage = "layout-$Phase-natural"
    # No Fit here. The very first measurement and the one after full
    # renderer disposal must reflect the application's own placement.
    $geometry = Wait-NekoState {
        $sample = [NekoNativeUi]::Inspect($owner,$window)
        if ($sample.FitsOpening($Width,$Height)) { return $sample }
    }
    Add-NekoGeometry $Phase $geometry
    if ($geometry.ClientInWorkArea) {
        $script:stage = "layout-$Phase-controls"
        $null = Wait-NekoState { Get-NekoButtonBounds '设置' $geometry }
        Assert-NekoFooter $geometry
    } elseif (!$geometry.Constrained) {
        throw 'Unexpected clipping'
    }
}

function Wait-NekoPlacement($Original, [bool]$Maximized) {
    $state = @{ previous=$null }
    Wait-NekoState {
        if (![NekoNativeUi]::Visible($owner,$window)) { return }
        $now = [NekoNativeUi]::Inspect($owner,$window)
        if ($now.Maximized -ne $Maximized -or $now.Dpi -ne $Original.Dpi) { return }
        if ($Maximized) {
            # The Shell controls maximized borders, taskbar position and size.
            # Require actual growth on axes with room for the normal frame.
            if (($now.WorkWidth -gt $Original.Width + $now.Pixels(80) -and $now.Width -le $Original.Width) -or
                ($now.WorkHeight -gt $Original.Height + $now.Pixels(128) -and $now.Height -le $Original.Height)) { return }
        } elseif ($now.Width -ne $Original.Width -or $now.Height -ne $Original.Height) { return }
        $prior = $state.previous
        $state.previous = $now
        if ($prior -and $prior.Width -eq $now.Width -and $prior.Height -eq $now.Height) { return $now }
    }
}

function Test-NekoWindowCommands($Original) {
    # Entered on the empty pairing form. A real taskbar minimize must keep
    # the HWND but retire the sensitive page, unlike Escape-to-tray.
    $script:stage = 'layout-minimize'
    [NekoNativeUi]::Minimize($owner,$window)
    $null = Wait-NekoState {
        [NekoNativeUi]::Minimized($owner,$window) -and [NekoNativeUi]::Find($owner) -eq [IntPtr]::Zero
    }
    $script:stage = 'layout-restore-minimized'
    [NekoNativeUi]::Restore($owner,$window)
    Add-NekoGeometry 'afterMinimize' (Wait-NekoPlacement $Original $false)
    Assert-NekoHome

    $script:stage = 'layout-maximize'
    [NekoNativeUi]::Maximize($owner,$window)
    $expanded = Wait-NekoPlacement $Original $true
    Add-NekoGeometry 'maximized' $expanded
    Assert-NekoHome
    $script:stage = 'layout-maximized-history'
    Test-NekoHistory $expanded
    $script:stage = 'layout-maximized-footer'
    Assert-NekoFooter $expanded
    $script:stage = 'layout-restore-maximized'
    [NekoNativeUi]::Restore($owner,$window)
    Add-NekoGeometry 'afterMaximize' (Wait-NekoPlacement $Original $false)
    Assert-NekoHome
}

function Test-NekoLayout([int]$Width, [int]$Height) {
    $script:requested = @($Width,$Height)
    $script:stage = "layout-$Width-size"
    $layout = [NekoNativeUi]::Fit($owner,$window,$Width,$Height,$false)
    Add-NekoGeometry 'layout' $layout
    Assert-NekoHome
    $script:stage = "layout-$Width-history"
    Test-NekoHistory $layout

    $script:stage = "layout-$Width-footer"
    if ($layout.Constrained -and !$layout.ClientInWorkArea) {
        # A small hosted desktop may need a second position to expose the
        # bottom row. Do not silently shrink the requested client area.
        $layout = [NekoNativeUi]::Fit($owner,$window,$Width,$Height,$true)
        Add-NekoGeometry 'footer' $layout
    }
    Assert-NekoFooter $layout
    $script:stage = "layout-$Width-trial"
    Invoke-NekoButton '隐私试算'
    $null = Wait-NekoState { (Find-NekoControl '返回') -and (Find-NekoControl '完成') }
    [NekoNativeUi]::Escape($owner,$window)
    Assert-NekoHome
    $null = Wait-NekoState { Test-NekoFocus '隐私试算' }
    $script:stage = "layout-$Width-tab"
    [NekoNativeUi]::Tab($owner,$window)
    $null = Wait-NekoState { Test-NekoFocus '连接服务' }
    $script:stage = "layout-$Width-enter"
    [NekoNativeUi]::Enter($owner,$window)
    $null = Wait-NekoState { (Find-NekoControl '返回') -and (Get-NekoSelection '设备密钥' $true) }
    if ($Width -eq 344) {
        Test-NekoWindowCommands $layout
    } else {
        [NekoNativeUi]::Escape($owner,$window)
        Assert-NekoHome
        $null = Wait-NekoState { Test-NekoFocus '连接服务' }
    }
    if ([IO.File]::Exists($profileFile)) { throw 'Unexpected layout write' }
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

function Get-NekoBackupApproval([bool]$Approved) {
    $confirm = Find-NekoControl '确认导入'
    $choice = Find-NekoControl '已核对来源和排除名单' ([ControlType]::CheckBox)
    if (!$choice -or !$choice.Current.IsEnabled -or !$confirm -or $confirm.Current.IsEnabled -ne $Approved) { return }
    $toggle = $choice.GetCurrentPattern([TogglePattern]::Pattern)
    $expected = if ($Approved) { [ToggleState]::On } else { [ToggleState]::Off }
    if ($toggle.Current.ToggleState -eq $expected) { return $choice }
}

function Confirm-NekoBackup {
    $null = Wait-NekoState {
        (Find-NekoControl '旧版备份' ([ControlType]::Text)) -and
        (Find-NekoControl '主设置不可用。备份可能遗漏近期的排除项。' ([ControlType]::Text)) -and
        (Get-NekoBackupApproval $false)
    }
    Invoke-NekoButton '新增 1 个应用，保留本机 1 个'
    $choice = Wait-NekoState {
        if ((Find-NekoControl '合成备份.exe' ([ControlType]::Text)) -and
            !(Find-NekoControl '合成主文件.exe' ([ControlType]::Text))) { Get-NekoBackupApproval $false }
    }
    if (![NekoNativeUi]::Visible($owner,$window) -or $choice.Current.ProcessId -ne $owner.Id -or
        $choice.Current.IsOffscreen) { throw 'Backup approval unavailable' }
    $choice.GetCurrentPattern([TogglePattern]::Pattern).Toggle()
    $null = Wait-NekoState { Get-NekoBackupApproval $true }
}

function Test-NekoMigration {
    $script:stage = 'migration-fixture'
    # Legacy discovery happens on launch. Give this run a second, empty
    # temporary profile, with no inherited credentials.
    $lab = [IO.Directory]::CreateTempSubdirectory('neko-native-ui-')
    $script:importLab = $lab
    $homeDir = Join-Path $lab.FullName 'profile'
    $profileFile = Join-Path $homeDir 'profile.v1.json'
    $dir = [IO.Directory]::CreateDirectory((Join-Path $homeDir 'legacy'))
    $primary = Join-Path $dir.FullName 'neko-config.json'
    # Latch even a short connection to either loopback fixture endpoint.
    # Never read, reply, forward or record the contents.
    $script:guard = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback,0)
    $guard.Start()
    $script:traffic = $guard.AcceptSocketAsync()
    $port = $guard.LocalEndpoint.Port
    $endpoint = "http://127.0.0.1:$port"
    $previous = "https://127.0.0.1:$port"
    $local = [ordered]@{
        version=1; prefs=@{theme='dark'; reduced=$true; interval=30; channel='stable'}
        endpoint=$endpoint; excluded=@('Local.exe'); migration=$null; protectedKey=$null
    } | ConvertTo-Json -Compress
    $backup = @{
        themeMode='light'; reportInterval=5; privacyRules=@('LOCAL.EXE','合成备份.exe','合成备份.EXE')
        enableScreenshot=$true; enableActivityPublishing=$true; enableAutoServiceStart=$true
        serverUrlProd=$previous; serverUrlLocal=$previous; deviceKey=[Guid]::NewGuid().ToString('N')
    } | ConvertTo-Json -Compress
    [IO.File]::WriteAllText($profileFile,$local)
    [IO.File]::WriteAllText($primary,'{"themeMode":"auto","privacyRules":["合成主文件.exe"]}')
    [IO.File]::WriteAllText("$primary.bak",$backup)

    $script:stage = 'migration-primary'
    $script:importOwner = Start-NekoCandidate
    $owner = $importOwner
    $window = Get-NekoVisibleWindow
    Assert-NekoHome
    $null = [NekoNativeUi]::Fit($owner,$window,520,716,$false)
    $null = Wait-NekoState { Find-NekoControl '旧版偏好可选择导入' ([ControlType]::Text) }
    Invoke-NekoButton '查看'
    Invoke-NekoButton '预览导入偏好'
    $null = Wait-NekoState { Find-NekoControl '旧版主设置' ([ControlType]::Text) }
    Invoke-NekoButton '新增 1 个应用，保留本机 1 个'
    $null = Wait-NekoState { Find-NekoControl '合成主文件.exe' ([ControlType]::Text) }

    $script:stage = 'migration-stale'
    if ([IO.File]::ReadAllText($profileFile) -cne $local -or $traffic.IsCompleted) { throw 'Preview wrote changes' }
    [IO.File]::WriteAllText($primary,'{')
    Invoke-NekoButton '确认导入'
    $null = Wait-NekoState {
        (Find-NekoControl '设置已变化。请重新核对导入内容。 点击关闭提示') -and
        (Find-NekoControl '预览导入偏好') -and !(Find-NekoControl '确认导入')
    }
    if ([IO.File]::ReadAllText($profileFile) -cne $local -or $traffic.IsCompleted) { throw 'Review changed state' }
    $script:stage = 'migration-backup'
    Invoke-NekoButton '预览导入偏好'
    Confirm-NekoBackup
    $script:stage = 'migration-reload'
    Invoke-NekoButton '重新读取'
    # Reload must retire the previous checkbox, expanded list and approval.
    Confirm-NekoBackup
    if ([IO.File]::ReadAllText($profileFile) -cne $local -or $traffic.IsCompleted) { throw 'Unexpected approval write' }
    $script:stage = 'migration-import'
    Invoke-NekoButton '确认导入'
    Assert-NekoHome
    $null = Wait-NekoState { Find-NekoControl '已导入本机偏好，分享仍关闭。 点击关闭提示' }
    $script:stage = 'migration-no-traffic'
    Start-Sleep -Seconds 6 # One full imported reporting interval, plus scheduler margin.
    Assert-NekoHome
    if ($traffic.IsCompleted) { throw 'Unexpected connection' }
    $script:stage = 'migration-theme'
    Invoke-NekoButton '设置'
    $null = Wait-NekoState { (Get-NekoSelection '浅色' $true) -and !(Find-NekoControl '旧版交接') }
    $script:stage = 'migration-exit'
    [NekoNativeUi]::PageDown($owner,$window)
    Invoke-NekoButton '退出 Neko'
    if (!$owner.WaitForExit(11000) -or $owner.ExitCode -ne 0) { throw 'Unclean exit' }

    $script:stage = 'migration-result'
    $result = [IO.File]::ReadAllText($profileFile) | ConvertFrom-Json -AsHashtable
    if ($traffic.IsCompleted -or $result.version -ne 1 -or $result.endpoint -cne $endpoint -or
        $result.migration -cne 'imported' -or $null -ne $result.protectedKey -or
        $result.prefs.theme -cne 'light' -or $result.prefs.interval -ne 5 -or
        !$result.Contains('protectedKey') -or !$result.prefs.reduced -or $result.prefs.channel -cne 'stable' -or
        $result.excluded.Count -ne 2 -or $result.excluded[0] -cne 'Local.exe' -or
        $result.excluded[1] -cne '合成备份.exe' -or
        ![Linq.Enumerable]::SequenceEqual([IO.File]::ReadAllBytes($primary),[Text.Encoding]::UTF8.GetBytes('{')) -or
        ![Linq.Enumerable]::SequenceEqual([IO.File]::ReadAllBytes("$primary.bak"),[Text.Encoding]::UTF8.GetBytes($backup))) {
        throw 'Unexpected migration outcome'
    }
}

$importLab = $importOwner = $guard = $traffic = $null
$owner = $second = $third = $lab = $failure = $null
$evidence = [Collections.Generic.List[object]]::new()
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
    Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes,WindowsBase
    Add-Type -Path (Join-Path $PSScriptRoot 'UiCheck.cs')
    $stage = 'launch'
    $lab = [IO.Directory]::CreateTempSubdirectory('neko-native-ui-')
    $homeDir = Join-Path $lab.FullName 'profile'
    $profileFile = Join-Path $homeDir 'profile.v1.json'
    $owner = Start-NekoCandidate
    $window = Get-NekoVisibleWindow
    $stage = 'home-accessibility'
    Assert-NekoHome
    Assert-NekoOpening 'initial' 520 716
    $stage = 'startup-profile'
    if ([IO.File]::Exists($profileFile)) { throw 'Unexpected startup write' }

    Test-NekoChineseEditing
    Test-NekoLayout 344 401
    Test-NekoLayout 960 716
    Test-NekoLayout 520 716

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
    $stage = 'layout-before-hide'
    $previous = [NekoNativeUi]::Inspect($owner,$window)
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
    $stage = 'layout-quick-return'
    Add-NekoGeometry 'quickReturn' (Wait-NekoPlacement $previous $false)
    $stage = 'restored-theme'
    Invoke-NekoButton '设置'
    Assert-NekoDark

    # Preserve the fast return check above. Now save a non-default width,
    # wait for real HWND disposal and let the application rebuild unaided.
    [NekoNativeUi]::Escape($owner,$window)
    Assert-NekoHome
    $stage = 'layout-before-release'
    $requested = @(960,716)
    $manual = [NekoNativeUi]::Fit($owner,$window,960,716,$false)
    Add-NekoGeometry 'beforeRelease' $manual
    Assert-NekoHome
    $stage = 'layout-release-hide'
    [NekoNativeUi]::Escape($owner,$window)
    $null = Wait-NekoState { [NekoNativeUi]::Hidden($owner,$window) }
    $stage = 'layout-release-window'
    $null = Wait-NekoState {
        [NekoNativeUi]::Released($owner,$window) -and [NekoNativeUi]::Find($owner) -eq [IntPtr]::Zero
    } 32
    $stage = 'third-launch'
    $third = Start-NekoCandidate
    if (!$third.WaitForExit(8000) -or $third.ExitCode -ne 0) { throw 'Not forwarded' }
    $window = Get-NekoVisibleWindow
    $stage = 'rebuilt-home'
    Assert-NekoHome
    Assert-NekoOpening 'rebuilt' 960 716
    $stage = 'rebuilt-theme'
    Invoke-NekoButton '设置'
    Assert-NekoDark
    $stage = 'ordered-exit'
    [NekoNativeUi]::PageDown($owner, $window)
    Invoke-NekoButton '退出 Neko'
    if (!$owner.WaitForExit(11000) -or $owner.ExitCode -ne 0) { throw 'Unclean exit' }
    Test-NekoMigration
} catch {
    # Do not expose exception data, paths, profile contents or UIA labels.
    $failure = $stage
    if ($stage -like 'layout-*') {
        try { Add-NekoGeometry 'failure' ([NekoNativeUi]::Inspect($owner,$window)) } catch {}
    }
} finally {
    foreach ($proc in @($importOwner, $third, $second, $owner)) {
        if ($null -eq $proc) { continue }
        try {
            if (!$proc.HasExited) {
                $proc.Kill()
                if (!$proc.WaitForExit(5000)) { throw 'Process cleanup timeout' }
            }
            $proc.Dispose()
        } catch { $failure = 'process-cleanup' }
    }
    if ($null -ne $guard) {
        try {
            $guard.Stop()
            if ($null -ne $traffic -and $traffic.IsCompletedSuccessfully) { $traffic.Result.Dispose() }
        } catch { $failure = 'migration-guard-cleanup' }
    }
    foreach ($folder in @($importLab,$lab)) {
        if ($null -eq $folder) { continue }
        try { $folder.Delete($true) } catch { $failure = 'temporary-profile-cleanup' }
    }
}
if ($null -ne $failure) {
    if ($evidence.Count) { ConvertTo-Json -InputObject $evidence.ToArray() -Depth 4 -Compress }
    throw "Native UI verification failed at $failure."
}
[ordered]@{
    window='visible'; accessibility='AccessKit'; theme='dark'; escape='back-and-hide'
    editing='synthetic-cjk'; password='tab-and-role'; focus='restored'
    geometry=$evidence.ToArray(); history='header-and-rail'; keyboard='trial-tab-enter'
    minimize='pairing-retired'; maximize='size-restored'
    accountEdit='password-target-retired'
    migration='stale-rejected-backup-reviewed-merged'; migrationConnections=0
    activation='restored'; rebuild='observed'; sharing='off'; exit='clean'
} | ConvertTo-Json -Compress -Depth 4
