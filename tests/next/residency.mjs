// Single-version smoke observation after the native window has been destroyed.
// Use only numeric fixture deltas and the existing anonymized PerfProc reducer.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, realpath, writeFile } from 'node:fs/promises';
import { release } from 'node:os';
import { basename, isAbsolute, join, relative } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { sha256 } from '../../scripts/electron-artifacts.mjs';
import { metrics } from '../../scripts/performance/series/metrics.mjs';

const durationMs = 60_000, periodMs = 1_000, reportIntervalMs = 5_000;
const counters = ['reports','confirmed','images','exits'];
const noWindow = app => app.evaluate(({app, BrowserWindow}) =>
  app.isPackaged && !!process.env.NEKO_NEXT_HOME && BrowserWindow.getAllWindows().length === 0);

async function observe(pid, service) {
  const file = fileURLToPath(new URL('./residency.ps1', import.meta.url));
  const child = spawn('pwsh', ['-NoProfile','-NonInteractive','-File',file,'-OwnerId',String(pid)],
    {stdio:['ignore','pipe','ignore'], windowsHide:true, timeout:90_000});
  const exit = new Promise(resolve => {
    child.once('error', () => resolve(-1));
    child.once('close', resolve);
  });
  const ticks = [];
  let logical, before, start, end, after, lastConfirmation, maxGapMs = 0;
  try {
    for await (const line of createInterface({input:child.stdout, crlfDelay:Infinity})) {
      const row = JSON.parse(line);
      if (!before) {
        assert.ok(row.kind === 'start' && Number.isSafeInteger(row.logical) && row.logical > 0);
        logical = row.logical;
        before = after = {...service.counts};
        start = lastConfirmation = performance.now();
      } else {
        assert.ok(row.phase === 'resident' && ticks.length < 61);
        ticks.push(row);
        end = performance.now();
        // Include both edges. A single burst must not stand in for steady
        // reporting. Polling gives only an approximate confirmation time.
        maxGapMs = Math.max(maxGapMs, Math.round(end - lastConfirmation));
        if (service.counts.confirmed > after.confirmed) lastConfirmation = end;
        after = {...service.counts};
      }
    }
  } catch {
    child.kill();
    await exit;
    throw new Error('Invalid Windows residency stream after ' + ticks.length + ' points.');
  }
  const code = await exit;
  if (code !== 0 || !ticks.length) {
    const steps = {20:'runner',21:'modules',22:'extraction root',23:'owner',24:'session',
      25:'processor count',26:'counter warm-up',27:'projection',28:'sampling'};
    throw new Error('Windows residency collector stopped at ' + (steps[code] ?? 'launch or exit') +
      ' (code ' + code + ', points ' + ticks.length + ').');
  }
  const counts = Object.fromEntries(counters.map(k => [k, after[k] - before[k]]));
  assert.ok(counters.every(k => Number.isSafeInteger(counts[k]) && counts[k] >= 0));
  return {logical, ticks, counts, maxGapMs, eventWindowMs:Math.round(end - start)};
}

export async function measureResidency(app, service) {
  const {GITHUB_ACTIONS, GITHUB_SHA, NEKO_HEAD_SHA, RUNNER_ENVIRONMENT, NEKO_SMOKE_ZIP:zip} = process.env;
  const revision = /^[a-f0-9]{40}$/;
  assert.ok(process.platform === 'win32' && process.arch === 'x64' && GITHUB_ACTIONS === 'true' &&
    RUNNER_ENVIRONMENT === 'github-hosted' && revision.test(GITHUB_SHA) && (!NEKO_HEAD_SHA || revision.test(NEKO_HEAD_SHA)));
  assert.ok(/^http:\/\/127\.0\.0\.1:\d+$/.test(service.origin));
  assert.ok(zip && isAbsolute(zip) && /^neko-zip-[A-Za-z0-9]{6}$/.test(basename(zip)));
  const root = await realpath(zip);
  assert.ok(relative(await realpath(process.env.RUNNER_TEMP), root) === basename(zip));
  for (const file of ['NekoNextElectron.exe', join('resources','app.asar')]) {
    assert.ok(relative(root, await realpath(join(root, file))) === file);
  }
  const asarSha256 = await sha256(join(root, 'resources','app.asar'));
  let observation, windowStillClosed, opened = false;
  const onWindow = () => { opened = true; };
  app.on('window', onWindow);
  try {
    assert.ok(await noWindow(app), 'Expected an isolated packaged client with no windows');
    // On Windows the process Playwright spawns may be cmd.exe. Identify
    // Electron itself and let the collector independently confirm ownership.
    const pid = await app.evaluate(() => process.pid);
    assert.ok(Number.isSafeInteger(pid) && pid > 0);
    observation = await observe(pid, service);
    windowStillClosed = await noWindow(app) && !opened;
  } finally { app.off('window', onWindow); }
  const {logical, ticks, counts, maxGapMs, eventWindowMs} = observation;
  const sample = metrics(ticks, {variant:'Electron', shown:false, startMs:0, durationMs, periodMs});
  const rendererTicks = ticks.filter(t => t.point?.renderers > 0).length;
  const expected = durationMs / reportIntervalMs;
  const checks = {
    coverage:sample.qualified && sample.elapsedMs >= durationMs && sample.elapsedMs <= durationMs + periodMs,
    windowRelease:windowStillClosed && rendererTicks === 0,
    workload:Math.abs(eventWindowMs - durationMs) <= 2 * periodMs && Math.abs(counts.confirmed - expected) <= 1 &&
      maxGapMs <= 2 * reportIntervalMs + 2 * periodMs && counts.reports === counts.confirmed &&
      !counts.images && !counts.exits,
  };
  const report = {
    schema:1, revision:GITHUB_SHA, headRevision:NEKO_HEAD_SHA || null, asarSha256,
    windows:release(), logical, durationMs, periodMs, rendererTicks, windowStillClosed,
    fixture:{reportIntervalMs, eventWindowMs, maxGapMs, expected, ...counts}, checks, sample,
    limits:[
      'One packaged Electron session with Playwright attached. No comparison or long-term trend.',
      'PerfProc CPU is a percentage of total machine capacity. Short-lived children and peaks may be missed.',
      'Loopback confirmations count server acceptance only. They do not establish client receipt.'
    ],
  };
  const folder = 'dist/next-evidence';
  await mkdir(folder, {recursive:true});
  await writeFile(folder + '/residency.json', JSON.stringify(report, null, 2) + '\n', {flag:'wx'});
  // Preserve incomplete measurements for inspection. No memory or CPU target.
  assert.ok(checks.coverage, 'Insufficient Windows process counter coverage');
  assert.ok(checks.windowRelease, 'A window or renderer returned during residency');
  assert.ok(checks.workload, 'Unexpected background workload');
}
