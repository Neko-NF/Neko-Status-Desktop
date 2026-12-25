#Requires -Version 7.4
using namespace System.Windows.Automation
using namespace System.Diagnostics

# One production Native binary, two disposable profiles. This protocol is
# intentionally independent of the long-running performance measurements.
[CmdletBinding()]
param([Parameter(Mandatory)][string]$Binary)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
if (!$IsWindows -or $env:GITHUB_ACTIONS -cne 'true' -or $env:RUNNER_ENVIRONMENT -cne 'github-hosted' -or
    $env:RUNNER_OS -cne 'Windows' -or $env:RUNNER_ARCH -cne 'X64' -or
    [Runtime.InteropServices.RuntimeInformation]::ProcessArchitecture -ne 'X64' -or
    [Threading.Thread]::CurrentThread.GetApartmentState() -ne 'MTA') {
    throw 'Requires an MTA shell on a disposable GitHub-hosted Windows x64 worker.'
}

function Start-SharingProcess([bool]$Service) {
    $spec = [ProcessStartInfo]::new($(if ($Service) { $node } else { $program }))
    $spec.WorkingDirectory = $run.lab.FullName
    $spec.UseShellExecute = $false
    $spec.RedirectStandardOutput = $true
    $spec.RedirectStandardError = $true
    $spec.RedirectStandardInput = $true
    $spec.Environment.Clear()
    $spec.Environment['SystemRoot'] = $env:SystemRoot
    $spec.Environment['windir'] = $env:SystemRoot
    $spec.Environment['SystemDrive'] = $env:SystemDrive
    $spec.Environment['PATH'] = [Environment]::SystemDirectory
    foreach ($key in 'USERPROFILE','HOME','TEMP','TMP','APPDATA','LOCALAPPDATA') {
        $spec.Environment[$key] = $run.lab.FullName
    }
    if ($Service) {
        $spec.StandardInputEncoding = [Text.UTF8Encoding]::new($false)
        $spec.StandardOutputEncoding = [Text.UTF8Encoding]::new($false)
        $spec.Environment['GITHUB_ACTIONS'] = $env:GITHUB_ACTIONS
        $spec.Environment['RUNNER_ENVIRONMENT'] = $env:RUNNER_ENVIRONMENT
        $spec.ArgumentList.Add((Join-Path $PSScriptRoot 'sharing-fixture.mjs'))
        $spec.ArgumentList.Add($mode)
        $run.service = [Process]::Start($spec)
        $null = $run.service.StandardError.BaseStream.CopyToAsync([IO.Stream]::Null)
    } else {
        $spec.Environment['NEKO_NEXT_HOME'] = $run.home
        $run.owner = [Process]::Start($spec)
        $run.owner.StandardInput.Close()
        $null = $run.owner.StandardError.BaseStream.CopyToAsync([IO.Stream]::Null)
        $null = $run.owner.StandardOutput.BaseStream.CopyToAsync([IO.Stream]::Null)
    }
}

function Read-SharingLine {
    $pending = $run.service.StandardOutput.ReadLineAsync()
    if (!$pending.Wait(5000)) { throw 'Service timeout' }
    $line = $pending.GetAwaiter().GetResult()
    if (!$line -or $line.Length -gt 256) { throw 'Invalid service reply' }
    return $line
}

function Send-SharingCommand([ValidateSet('deny','pair','share','retry','resume','exit','counts','finish')][string]$Action) {
    $run.service.StandardInput.WriteLine($Action)
    $run.service.StandardInput.Flush()
    $counts = ConvertFrom-Json -InputObject (Read-SharingLine) -AsHashtable -NoEnumerate -Depth 2
    if ($counts -isnot [Collections.IDictionary] -or $counts.Count -ne 6) { throw 'Invalid evidence' }
    foreach ($field in 'validations','reports','confirmed','images','exits','retryMs') {
        $number = $counts[$field]
        if ($number -isnot [long] -or $number -lt 0 -or $number -ge 4500 -or
            ($run.last -and $number -lt $run.last[$field])) { throw 'Invalid counter' }
    }
    if ($counts.images -or $counts.confirmed -gt $counts.reports) { throw 'Invalid report' }
    $run.last = $counts
}

function Assert-SharingRunning {
    if ($budget.Elapsed.TotalSeconds -ge 135 -or $run.owner.HasExited -or $run.service.HasExited) {
        throw 'Unexpected exit or timeout'
    }
}

function Assert-SharingQuiet {
    # Longer than one complete production interval. During these phases both
    # preflights and status/lifecycle posts are forbidden by the fixture.
    Send-SharingCommand counts
    $before = $run.last
    $watch = [Stopwatch]::StartNew()
    while ($watch.ElapsedMilliseconds -lt 11000) {
        Assert-SharingRunning
        Start-Sleep -Milliseconds 200
    }
    Send-SharingCommand counts
    foreach ($field in $before.Keys) {
        if ($run.last[$field] -ne $before[$field]) { throw 'Unexpected request' }
    }
}

function Wait-SharingState([scriptblock]$Read, [int]$Seconds = 12) {
    # Only observations are retried. A mutation whose reply was lost must
    # never be repeated (especially Toggle, Retry and final consent).
    $clock = [Stopwatch]::StartNew()
    while ($clock.Elapsed.TotalSeconds -lt $Seconds) {
        Assert-SharingRunning
        try {
            $found = & $Read
            if ($found) { return $found }
        } catch [ElementNotAvailableException] {
        } catch [Runtime.InteropServices.COMException] {}
        Start-Sleep -Milliseconds 65
    }
    throw 'UI state did not settle'
}

function Find-SharingControl([string]$Name, [ControlType]$Kind = [ControlType]::Button) {
    if (![NekoNativeUi]::Visible($run.owner,$run.window)) { return }
    $root = [AutomationElement]::FromHandle($run.window)
    if (!$root -or $root.Current.ProcessId -ne $run.owner.Id) { throw 'Invalid owner' }
    $query = [AndCondition]::new([Condition[]]@(
        [PropertyCondition]::new([AutomationElement]::ProcessIdProperty, [int]$run.owner.Id)
        [PropertyCondition]::new([AutomationElement]::ControlTypeProperty, $Kind)
        [PropertyCondition]::new([AutomationElement]::NameProperty, $Name)
    ))
    $item = $root.FindFirst([TreeScope]::Descendants, $query)
    if ($item -and $item.Current.ProcessId -eq $run.owner.Id) { return $item }
}

function Test-SharingText([string]$Name) {
    return $null -ne (Find-SharingControl $Name ([ControlType]::Text))
}

function Assert-SharingTarget($Target) {
    Assert-SharingRunning
    if (![NekoNativeUi]::Visible($run.owner,$run.window) -or $Target.Current.ProcessId -ne $run.owner.Id -or
        !$Target.Current.IsEnabled -or $Target.Current.IsOffscreen) { throw 'Target disappeared' }
}

function Invoke-SharingButton(
    [ValidateSet('连接服务','验证并配对','取消','核对分享范围','确认并开始','现在重试','分享记录','返回',
                 '查看与撤回','撤回全部并停发','暂停分享','设置','退出 Neko')][string]$Name,
    [ValidateSet('','deny','pair','share','retry','resume','exit')][string]$Arm = ''
) {
    $button = Wait-SharingState {
        $item = Find-SharingControl $Name
        if ($item -and $item.Current.IsEnabled -and !$item.Current.IsOffscreen) { return $item }
    }
    $action = $button.GetCurrentPattern([InvokePattern]::Pattern)
    if ($Arm) { Send-SharingCommand $Arm }
    Assert-SharingTarget $button
    try { $action.Invoke() } catch [ElementNotAvailableException] {
        if ($Name -cne '退出 Neko') { throw }
    }
}

function Get-SharingCheck([string]$Name, [bool]$On, [bool]$Enabled) {
    $item = Find-SharingControl $Name ([ControlType]::CheckBox)
    if (!$item -or $item.Current.IsEnabled -ne $Enabled) { return }
    $toggle = $item.GetCurrentPattern([TogglePattern]::Pattern)
    $expected = if ($On) { [ToggleState]::On } else { [ToggleState]::Off }
    if ($toggle.Current.ToggleState -eq $expected) { return $item }
}

function Test-SharingEphemeral {
    $remember = Find-SharingControl '在本机记住设备密钥' ([ControlType]::CheckBox)
    if (!$remember) { return Test-SharingText '此环境不保存密钥，退出后需重新配对。' }
    return $null -ne (Get-SharingCheck '在本机记住设备密钥' $false $true)
}

function Test-SharingAddress {
    $field = Find-SharingControl '服务地址' ([ControlType]::Edit)
    if (!$field -or $field.Current.IsPassword -or !$field.Current.IsEnabled) { return $false }
    $address = $field.GetCurrentPattern([ValuePattern]::Pattern)
    return !$address.Current.IsReadOnly -and $address.Current.Value -ceq $run.origin
}

function Submit-SharingKey([ValidateSet('deny','pair')][string]$Arm) {
    $key = Wait-SharingState {
        # Committing the address replaces the dependent credential field.
        if (!(Test-SharingAddress) -or !(Test-SharingEphemeral)) { return }
        $field = Find-SharingControl '设备密钥' ([ControlType]::Edit)
        if ($field -and $field.Current.IsEnabled -and $field.Current.IsPassword) { return $field }
    }
    $write = $key.GetCurrentPattern([ValuePattern]::Pattern)
    Assert-SharingTarget $key
    if ($write.Current.IsReadOnly -or !$key.Current.IsPassword) { throw 'Unexpected credential field' }
    # Public test constant from tests/next/server.mjs. Never request Value
    # on the password provider, including after the negative test.
    $write.SetValue('neko-test-only')
    Start-Sleep -Milliseconds 150
    $null = Wait-SharingState {
        (Test-SharingAddress) -and (Test-SharingEphemeral) -and !(Find-SharingControl $denied)
    }
    Invoke-SharingButton '验证并配对' $Arm
}

function Assert-SharingProfile {
    $file = Get-Item -LiteralPath $run.profile
    if ($file -isnot [IO.FileInfo] -or ($file.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
        $file.Length -gt 65536 -or ([IO.File]::GetAttributes($run.home) -band [IO.FileAttributes]::ReparsePoint)) {
        throw 'Unexpected profile'
    }
    $raw = [IO.File]::ReadAllText($run.profile)
    $data = ConvertFrom-Json -InputObject $raw -AsHashtable -Depth 4
    if ($data.version -ne 1 -or $data.endpoint -cne $run.origin -or $data.prefs.interval -ne 10 -or
        !$data.Contains('protectedKey') -or $null -ne $data.protectedKey -or $raw.Contains('neko-test-only')) {
        throw 'Unexpected persistence'
    }
}

function Wait-SharingConsent([bool]$Selected) {
    Wait-SharingState {
        $start = Find-SharingControl '确认并开始'
        $basic = Get-SharingCheck '设备状态' $Selected $true
        if ($start -and $start.Current.IsEnabled -eq $Selected -and $basic -and
            (Get-SharingCheck '应用与窗口标题' $false $false) -and
            (Get-SharingCheck '屏幕截图' $false $false) -and
            (Test-SharingText $run.origin) -and
            (Test-SharingText '每 10 秒 发送一次。CPU 和内存读数始终留在本机。') -and
            !(Find-SharingControl '暂停分享')) { return $basic }
    }
}

function Select-SharingBasic {
    $basic = Wait-SharingConsent $false
    $toggle = $basic.GetCurrentPattern([TogglePattern]::Pattern)
    Assert-SharingTarget $basic
    if ($toggle.Current.ToggleState -ne [ToggleState]::Off) { throw 'Consent changed' }
    $toggle.Toggle()
    $null = Wait-SharingConsent $true
}

function Assert-SharingHome([string]$Heading) {
    $null = Wait-SharingState {
        if (!(Test-SharingText $Heading)) { return }
        if ($Heading -eq '正在分享') {
            return (Test-SharingText '允许 1 项') -and (Find-SharingControl '暂停分享') -and
                (Find-SharingControl '查看与撤回') -and !(Find-SharingControl '现在重试')
        }
        return (Test-SharingText '全部关闭') -and (Find-SharingControl '核对分享范围') -and
            !(Find-SharingControl '暂停分享') -and !(Find-SharingControl '查看与撤回')
    }
}

function Connect-SharingFixture {
    $script:stage = 'initial'
    $null = Wait-SharingState {
        (Test-SharingText 'Fixture') -and (Test-SharingText '只在本机') -and
        (Test-SharingText '全部关闭') -and (Find-SharingControl '连接服务') -and
        !(Find-SharingControl '暂停分享')
    }
    if ([IO.File]::Exists($run.profile)) { throw 'Previous profile' }
    $script:stage = 'address'
    Invoke-SharingButton '连接服务'
    $address = Wait-SharingState {
        $field = Find-SharingControl '服务地址' ([ControlType]::Edit)
        if ($field -and !$field.Current.IsPassword -and $field.Current.IsEnabled -and
            (Test-SharingEphemeral)) { return $field }
    }
    $write = $address.GetCurrentPattern([ValuePattern]::Pattern)
    Assert-SharingTarget $address
    if ($write.Current.IsReadOnly -or $address.Current.IsPassword) { throw 'Unexpected address field' }
    $write.SetValue($run.origin)
    if ($mode -eq 'paused') {
        $script:stage = 'denied'
        Submit-SharingKey deny
        $null = Wait-SharingState {
            $retry = Find-SharingControl '设备密钥' ([ControlType]::Edit)
            $retry -and $retry.Current.IsPassword -and $retry.Current.HasKeyboardFocus -and
            (Find-SharingControl $denied) -and (Find-SharingControl '验证并配对') -and
            !(Find-SharingControl '确认并开始') -and !(Find-SharingControl '暂停分享')
        }
        if ([IO.File]::Exists($run.profile)) { throw 'Rejected credential persisted' }
    }
    $script:stage = 'pair'
    Submit-SharingKey pair
    $script:stage = 'consent'
    $null = Wait-SharingConsent $false
    Assert-SharingProfile
    if ($mode -eq 'paused') {
        $script:stage = 'unconfirmed'
        Select-SharingBasic
        Assert-SharingQuiet
        Invoke-SharingButton '取消'
        Assert-SharingHome '只在本机'
        Invoke-SharingButton '核对分享范围'
    }
    $script:stage = 'share'
    Select-SharingBasic
    $run.interval = [Stopwatch]::StartNew()
    Invoke-SharingButton '确认并开始' share
    Assert-SharingHome '正在分享'
}

function Test-SharingRecovery {
    $script:stage = 'lost-receipt'
    # Leave the first success untouched for one real interval. A missing
    # response to the *next* POST maps to Offline, not a rejected credential.
    $null = Wait-SharingState { (Find-SharingControl '现在重试') -and (Test-SharingText '连接中断') } 18
    if ($run.interval.ElapsedMilliseconds -lt 9500) { throw 'Premature second report' }
    $script:stage = 'manual-retry'
    Invoke-SharingButton '现在重试' retry
    Assert-SharingHome '正在分享'
    $script:stage = 'receipts'
    Invoke-SharingButton '分享记录'
    $null = Wait-SharingState {
        (Find-SharingControl '返回') -and (Test-SharingText '结果未知') -and
        (Test-SharingText '设备状态 · 标题关闭 · 截图关闭') -and !(Test-SharingText '服务拒绝')
    }
    Invoke-SharingButton '返回'
    Assert-SharingHome '正在分享'

    $script:stage = 'withdraw'
    Invoke-SharingButton '查看与撤回'
    $null = Wait-SharingState {
        (Find-SharingControl '撤回全部并停发') -and (Test-SharingText '基础项') -and
        !(Find-SharingControl '撤回标题') -and !(Find-SharingControl '撤回截图')
    }
    Invoke-SharingButton '撤回全部并停发'
    Assert-SharingHome '已暂停'
    $script:stage = 'withdraw-quiet'
    Assert-SharingQuiet

    $script:stage = 'fresh-consent'
    Invoke-SharingButton '核对分享范围'
    Select-SharingBasic
    Invoke-SharingButton '确认并开始' resume
    Assert-SharingHome '正在分享'
    $script:stage = 'pause'
    Invoke-SharingButton '暂停分享'
    Assert-SharingHome '已暂停'
    $script:stage = 'pause-quiet'
    Assert-SharingQuiet
}

function Invoke-SharingScenario {
    $script:stage = 'isolation'
    foreach ($name in 'NekoNextNative','NekoNextTauri','NekoNextElectron','NekoStatus','NekoPresenceAgent') {
        if ([Process]::GetProcessesByName($name).Length) { throw 'Existing application' }
    }
    $run.lab = [IO.Directory]::CreateTempSubdirectory('neko-native-ui-')
    $run.home = Join-Path $run.lab.FullName 'profile'
    $run.profile = Join-Path $run.home 'profile.v1.json'
    $script:stage = 'loopback'
    Start-SharingProcess $true
    $origin = Read-SharingLine
    if ($origin -cnotmatch '\Ahttp://127\.0\.0\.1:([1-9][0-9]{3,4})\z' -or
        [int]$Matches[1] -lt 1024 -or [int]$Matches[1] -gt 65535) { throw 'Invalid local service' }
    $run.origin = $origin
    $script:stage = 'launch'
    Start-SharingProcess $false
    $run.window = Wait-SharingState {
        $candidate = [NekoNativeUi]::Find($run.owner)
        if ($candidate -ne [IntPtr]::Zero) { return $candidate }
    } 25
    # Fit requires the original process, private profile, window class and title.
    $null = [NekoNativeUi]::Fit($run.owner,$run.window,520,716,$false)
    Connect-SharingFixture
    if ($mode -eq 'paused') { Test-SharingRecovery }

    $script:stage = 'settings'
    Invoke-SharingButton '设置'
    $null = Wait-SharingState { (Find-SharingControl '返回') -and (Test-SharingText '设置') }
    [NekoNativeUi]::PageDown($run.owner,$run.window)
    $script:stage = 'exit'
    if ($mode -eq 'active') { Invoke-SharingButton '退出 Neko' exit }
    else { Invoke-SharingButton '退出 Neko' }
    if (!$run.owner.WaitForExit(11000) -or $run.owner.ExitCode -ne 0) { throw 'Abnormal exit' }
    $script:stage = 'evidence'
    Send-SharingCommand finish
    if (!$run.service.WaitForExit(6000) -or $run.service.ExitCode -ne 0) { throw 'Incomplete service' }
    Assert-SharingProfile
}

function Stop-SharingScenario {
    $unsafe = $false
    foreach ($child in $run.owner,$run.service) {
        if (!$child) { continue }
        try {
            if (!$child.HasExited) {
                # Only the two Process objects started above. Never kill
                # by name or assume a successful test after forced cleanup.
                if (!$failure) { $unsafe = $true }
                try { $child.Kill() } catch { if (!$child.HasExited) { throw } }
                if (!$child.WaitForExit(5000)) { $unsafe = $true }
            }
        } catch { $unsafe = $true }
        try { $child.Dispose() } catch { $unsafe = $true }
    }
    if ($run.lab) {
        $cleanup = [Stopwatch]::StartNew()
        while ([IO.Directory]::Exists($run.lab.FullName)) {
            try { $run.lab.Delete($true) }
            catch {
                if ($cleanup.ElapsedMilliseconds -ge 6000) { throw 'Profile cleanup' }
                Start-Sleep -Milliseconds 200
            }
        }
    }
    if ($unsafe) { throw 'Process cleanup' }
}

$budget = [Stopwatch]::StartNew()
$stage = 'candidate'
$mode = 'setup'
$failure = $null
$denied = '验证未通过，请核对凭据和设备绑定。 点击关闭提示'
$results = [ordered]@{}
try {
    $file = Get-Item -LiteralPath $Binary
    if ($file -isnot [IO.FileInfo] -or $file.Name -cne 'NekoNextNative.exe' -or
        ($file.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
        $file.VersionInfo.ProductName -cne 'Neko Next Native' -or
        $file.VersionInfo.OriginalFilename -cne 'NekoNextNative.exe') { throw 'Invalid candidate' }
    $program = $file.FullName
    $stage = 'runtime'
    $node = (Get-Command node.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
    Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes,WindowsBase
    Add-Type -Path (Join-Path $PSScriptRoot 'UiCheck.cs')
    foreach ($mode in 'paused','active') {
        $run = @{ owner=$null; service=$null; lab=$null; last=$null }
        try {
            Invoke-SharingScenario
            $results[$mode] = $run.last
        } catch { $failure = "$mode-$stage" }
        finally {
            try { Stop-SharingScenario } catch { $failure = "$mode-cleanup" }
        }
        if ($failure) { break }
    }
} catch { $failure = "$mode-$stage" }
# No exception messages, UIA content, addresses or per-session identifiers.
if ($failure) { throw "Native sharing verification failed at $failure." }
$results | ConvertTo-Json -Depth 3 -Compress
