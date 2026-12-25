// Separate from the timed clients. Resolve commands only. Never execute a
// hardware query or record stdout, stderr, environment values or paths.
import { execFile } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';

const command = `
$ErrorActionPreference = 'Stop'
[Console]::Out.WriteLine('enter')
[Console]::OutputEncoding = [Text.Encoding]::UTF8
[Console]::Out.WriteLine('encoding')
$null = Get-Command Get-CimInstance
[Console]::Out.WriteLine('cim')
$null = Get-Command Get-WmiObject
[Console]::Out.WriteLine('wmi')
$null = Get-Command Get-NetAdapterStatistics
[Console]::Out.WriteLine('adapter')
`.trim();

function observe(systemModules, closeInput) {
  const env = { ...process.env, PYTHONIOENCODING: 'utf-8' };
  if (systemModules) env.PSModulePath = join(env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'Modules');
  const args = ['-NoProfile', '-NonInteractive', '-OutputFormat', 'Text', '-Command', command];
  return new Promise(resolve => {
    const start = performance.now();
    const child = execFile('powershell', args, { env, timeout: 8000, windowsHide: true, encoding: 'buffer' },
      (error, stdout) => {
        const elapsedMs = Math.round(performance.now() - start);
        const lines = stdout.toString('utf8').trim().split(/\r?\n/);
        const last = ['enter','encoding','cim','wmi','adapter'].filter(x => lines.includes(x)).at(-1) ?? 'none';
        const status = error?.killed ? 'timeout' : error || last !== 'adapter' ? 'failed' : 'ok';
        resolve({ systemModules, closeInput, elapsedMs, status, last });
      });
    if (closeInput) child.stdin?.end();
  });
}

try {
  const { NEKO_NEXT_HOME, USERPROFILE, HOME, PSModulePath } = process.env;
  if (process.platform !== 'win32' || process.arch !== 'x64' || process.env.NEKO_PROBE !== '1'
    || !NEKO_NEXT_HOME || USERPROFILE !== NEKO_NEXT_HOME || HOME !== NEKO_NEXT_HOME
    || relative(process.cwd(), NEKO_NEXT_HOME) || PSModulePath !== undefined) throw new Error();
  const samples = [];
  // Bracket the two independent changes with the unmodified control.
  for (const pair of [[false,false], [true,false], [false,true], [true,true], [false,false]]) {
    samples.push(await observe(...pair));
  }
  const report = { schema: 1, node: process.versions.node, samples };
  writeFileSync('environment.json', JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
} catch { process.exitCode = 1; }
