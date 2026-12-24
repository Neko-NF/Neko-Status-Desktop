# Also works with Windows PowerShell 5.1 for the desktop UIAutomationClient assemblies.
[CmdletBinding(DefaultParameterSetName = 'UIAutomation')]
param(
    [Parameter(Mandatory)][string] $Run,
    [Parameter(Mandatory)][scriptblock] $Activate,
    [Parameter(Mandatory, ParameterSetName = 'UIAutomation')][string] $Application,
    [Parameter(Mandatory, ParameterSetName = 'UIAutomation')][string] $ReadyName,
    [Parameter(Mandatory, ParameterSetName = 'Probe')][scriptblock] $Probe,
    [scriptblock] $Hide,
    [scriptblock] $IsHidden,
    [ValidateRange(1,60000)][int] $TimeoutMs = 30000,
    [ValidateRange(5,1000)][int] $PollMs = 25,
    [ValidateRange(0,60000)][int] $CycleMs = 9000
)
$ErrorActionPreference = 'Stop'
$path = (Get-Item -LiteralPath $Run).FullName
if ([IO.Path]::GetExtension($path) -ne '.jsonl') { throw 'Use a run JSONL file' }
$header = Get-Content -LiteralPath $path -TotalCount 1 | ConvertFrom-Json
$scenario = $header.settings.scenario
if ($header.schema -ne 1 -or $scenario -notin 'cold','reopen') { throw 'Use a cold or reopen run' }
$cycles = if ($scenario -eq 'cold') { 1 } else { 30 }
if ($cycles -gt 1 -and (!$Hide -or !$IsHidden)) { throw 'Provide the hide action and hidden-state probe' }
$method = 'probe'
if ($PSCmdlet.ParameterSetName -eq 'UIAutomation') {
    Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes
    $method = 'uia'
    $exe = (Get-Item -LiteralPath $Application).FullName
    $processName = [IO.Path]::GetFileNameWithoutExtension($exe)
    $condition = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::NameProperty, $ReadyName)
    $Probe = {
        foreach ($p in Get-Process -Name $processName -ErrorAction SilentlyContinue) {
            if ($p.Path -ne $exe -or !$p.MainWindowHandle.ToInt64()) { continue }
            try {
                $window = [Windows.Automation.AutomationElement]::FromHandle($p.MainWindowHandle)
                $control = $window.FindFirst([Windows.Automation.TreeScope]::Descendants, $condition)
                if ($control -and $control.Current.IsEnabled -and !$control.Current.IsOffscreen -and
                    $control.GetCurrentPropertyValue([Windows.Automation.AutomationElement]::IsInvokePatternAvailableProperty)) {
                    return $true
                }
            } catch [Windows.Automation.ElementNotAvailableException] { continue }
        }
        return $false
    }
}
function Test-Condition([scriptblock] $Condition) {
    $result = & $Condition
    if ($result -isnot [bool]) { throw 'Probe must return a single Boolean' }
    return $result
}
function Wait-Condition([scriptblock] $Condition, [Diagnostics.Stopwatch] $Timer) {
    while ($Timer.ElapsedMilliseconds -lt $TimeoutMs) {
        if ((Test-Condition $Condition) -and $Timer.ElapsedMilliseconds -lt $TimeoutMs) { return }
        Start-Sleep -Milliseconds $PollMs
    }
    throw 'Interaction timed out'
}

$last = Get-Content -LiteralPath $path -Tail 1 | ConvertFrom-Json
if ($last.kind -ne 'tick' -or $last.atMs -lt $header.settings.warmupSeconds * 1000) {
    throw 'Start after warmup and before the end of a live run'
}
if ($cycles -eq 1 -and (Test-Condition $Probe)) { throw 'The target is already interactive' }
$values = [System.Collections.Generic.List[double]]::new()
$file = [IO.File]::Open([IO.Path]::ChangeExtension($path, 'latency.json'), [IO.FileMode]::CreateNew)
try {
    for ($i = 0; $i -lt $cycles; $i++) {
        if ($cycles -gt 1) {
            $null = & $Hide
            Wait-Condition $IsHidden ([Diagnostics.Stopwatch]::StartNew())
        }
        $timer = [Diagnostics.Stopwatch]::StartNew()
        $null = & $Activate
        Wait-Condition $Probe $timer
        $timer.Stop()
        if ((Get-Content -LiteralPath $path -Tail 1 | ConvertFrom-Json).kind -eq 'end') {
            throw 'The recording ended during the interaction'
        }
        $values.Add([math]::Round($timer.Elapsed.TotalMilliseconds, 4))
        $pause = $CycleMs - $timer.ElapsedMilliseconds
        if ($i + 1 -lt $cycles -and $pause -gt 0) { Start-Sleep -Milliseconds $pause }
    }
} finally {
    $payload = @{ method = $method; pollMs = $PollMs; cycleMs = $CycleMs; milliseconds = $values }
    $bytes = [Text.Encoding]::UTF8.GetBytes((ConvertTo-Json $payload -Compress))
    $file.Write($bytes, 0, $bytes.Length)
    $file.Dispose()
}
