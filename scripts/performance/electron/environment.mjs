// Only resolve local commands. No CIM/WMI requests, profile scripts or output
// forwarding. Both the launcher and this child use positive environment lists.
import { execFile } from 'node:child_process';
import { release } from 'node:os';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join, parse } from 'node:path';
import { folder } from '../baseline/policy.cjs';

const command = String.raw`
$ErrorActionPreference = 'Stop'
$watch = [Diagnostics.Stopwatch]::StartNew()
$self = [Diagnostics.Process]::GetCurrentProcess()
function Mark([string]$step) {
  [Console]::Out.WriteLine(('probe/{0}/{1}/{2}' -f $step, $watch.ElapsedMilliseconds, [long]$self.TotalProcessorTime.TotalMilliseconds))
  [Console]::Out.Flush()
}
Mark 'enter'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
Mark 'encoding'
if ($explicit) {
  $manifest = "$PSHOME\Modules\CimCmdlets\CimCmdlets.psd1"
  if (![IO.File]::Exists($manifest)) { Mark 'missingCim'; exit 2 }
  Mark 'importCim'
  Import-Module -Name $manifest -WarningAction SilentlyContinue
  Mark 'importedCim'
}
if (!$adapterFirst) {
  Mark 'findCim'
  $null = Get-Command Get-CimInstance
  Mark 'findWmi'
  $null = Get-Command Get-WmiObject
  Mark 'batteryResolved'
}
if ($explicit) {
  $manifest = "$PSHOME\Modules\NetAdapter\NetAdapter.psd1"
  if (![IO.File]::Exists($manifest)) { Mark 'missingNet'; exit 2 }
  Mark 'importNet'
  Import-Module -Name $manifest -WarningAction SilentlyContinue
  Mark 'importedNet'
}
Mark 'findNet'
$null = Get-Command Get-NetAdapterStatistics
Mark 'done'
`;

const stages = [...command.matchAll(/Mark '([A-Za-z]+)'/g)].map(m => m[1]);
function observe(name, env, cwd, timeout = 25000) {
  const flags = '$explicit=$' + (name === 'explicit') + '; $adapterFirst=$' + (name === 'adapter');
  const args = ['-NoProfile', '-NonInteractive', '-OutputFormat', 'Text', '-Command', flags + '\n' + command];
  const exe = join(env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return new Promise(resolve => {
    const start = performance.now();
    const elapsed = () => Math.round(performance.now() - start);
    let firstOutputMs = null;
    const child = execFile(exe, args, { cwd, env, timeout, windowsHide: true, encoding: 'buffer' },
      (error, stdout) => {
        const elapsedMs = elapsed();
        const marks = [];
        for (const line of stdout.toString('utf8').trim().split(/\r?\n/)) {
          const m = /^probe\/([A-Za-z]+)\/(\d{1,6})\/(\d{1,6})$/.exec(line);
          if (m && stages.includes(m[1])) marks.push({ step: m[1], atMs: +m[2], cpuMs: +m[3] });
        }
        const last = marks.at(-1)?.step ?? 'none';
        const status = error?.killed ? 'timeout' : error || last !== 'done' ? 'failed' : 'ok';
        resolve({ name, status, timeoutMs: timeout, elapsedMs, firstOutputMs, last, marks });
      });
    child.stdout.once('data', () => { firstOutputMs = elapsed(); });
  });
}

async function main() {
  const source = process.env;
  if (process.platform !== 'win32' || process.arch !== 'x64' || source.NEKO_PROBE !== '2') throw new Error();
  const allowed = [
    'SystemDrive','SystemRoot','windir','OS','Path','PATHEXT','ComSpec','ProgramData',
    'ProgramFiles','ProgramFiles(x86)','ProgramW6432','CommonProgramFiles','CommonProgramFiles(x86)',
    'CommonProgramW6432','ALLUSERSPROFILE','NUMBER_OF_PROCESSORS','PROCESSOR_ARCHITECTURE',
    'PROCESSOR_IDENTIFIER','PROCESSOR_LEVEL','PROCESSOR_REVISION','PROCESSOR_ARCHITEW6432',
    'COMPUTERNAME','USERNAME','USERDOMAIN','SESSIONNAME','System32',
    'USERPROFILE','APPDATA','LOCALAPPDATA','HOMEDRIVE','HOMEPATH','TEMP','TMP',
  ];
  const runner = Object.fromEntries(allowed.filter(k => source[k]).map(k => [k, source[k]]));
  for (const name of ['USERPROFILE','APPDATA','LOCALAPPDATA','SystemRoot']) {
    if (!/^[A-Za-z]:\\/.test(runner[name])) throw new Error();
  }
  runner.PYTHONIOENCODING = 'utf-8';
  // Reuse exactly the post-bootstrap folder rewrite applied before the
  // legacy sampler import. Do not propagate the launcher flags to PowerShell.
  const isolated = { ...runner, NEKO_NEXT_HOME: source.NEKO_NEXT_HOME };
  const root = folder(isolated, process.cwd(), process.argv, {
    getSwitchValue: key => process.argv.find(a => a.startsWith('--' + key + '='))?.slice(key.length + 3),
  });
  delete isolated.NEKO_NEXT_HOME;
  // Give each new control its own disposable local profile. Only repeat
  // intentionally reuses the initial one. The runner mappings may be warm.
  function fresh() {
    const home = mkdtempSync(join(root, 'neko-hosted-'));
    const drive = parse(home).root.slice(0,-1);
    const env = { ...isolated, USERPROFILE: home, HOME: home, HOMEDRIVE: drive, HOMEPATH: home.slice(drive.length) };
    for (const key of ['APPDATA','LOCALAPPDATA','TEMP']) mkdirSync(env[key] = join(home,key));
    env.TMP = env.TEMP;
    return env;
  }
  const system = join(runner.SystemRoot, 'System32');
  const profile = { USERPROFILE: runner.USERPROFILE, HOME: runner.USERPROFILE,
    HOMEDRIVE: runner.HOMEDRIVE, HOMEPATH: runner.HOMEPATH };
  const samples = [];
  for (const args of [
    ['isolated', isolated, root, 45000],
    ['repeat', isolated, root],
    ['systemCwd', fresh(), system],
    ['profile', { ...fresh(), ...profile }, root],
    ['localData', { ...fresh(), LOCALAPPDATA: runner.LOCALAPPDATA }, root],
    ['runner', runner, root],
    ['runnerSystem', runner, system],
    ['explicit', fresh(), root],
    ['adapter', fresh(), root],
  ]) samples.push(await observe(...args));
  const report = { schema: 2, build: release(), node: process.versions.node, samples };
  writeFileSync('environment.json', JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
}

try { await main(); } catch { process.exitCode = 1; }
