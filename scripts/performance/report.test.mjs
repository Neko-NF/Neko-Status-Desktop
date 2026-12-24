import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stats, summarizeRun, buildReport, loadReport, markdown } from './report.mjs';

const MiB = 1024 ** 2;
const spec = JSON.parse(readFileSync(new URL('./example.json', import.meta.url)));
const durations = JSON.parse(readFileSync(new URL('./scenarios.json', import.meta.url)));
const before = { reports: 9, confirmed: 5, images: 1, exits: 2 };
const after = { reports: 99, confirmed: 95, images: 1, exits: 2 };
const observations = { attempted: 180, succeeded: 180 };

function member(mib, role = 'host', instance = 1, shared = false) {
  return {
    instance, role, shared, privateWorkingSetBytes: mib * MiB, privateBytes: mib * 2 * MiB,
    threads: 5, handles: 80, cpuPct: 2, commandLine: 'FAKE_SECRET',
  };
}
function fixture(config = {}, members = () => [member(100)]) {
  const durationSeconds = durations[config.scenario ?? 'tray'];
  const settings = {
    ...spec, scenario: 'tray', round: 1, periodMs: 5000, durationSeconds, warmupSeconds: 5,
    installBytes: MiB, collector: 'a'.repeat(64),
    system: { powerShell: '7.4.1', build: '10.0.19045', cores: 4, logical: 8, family: 6,
      architecture: 9, maxMHz: 4000, ramMiB: 8192, machineName: 'FAKE_SECRET' },
    ...config,
  };
  const first = settings.warmupSeconds * 1000;
  const length = settings.durationSeconds * 1000;
  const points = [{ kind: 'run', schema: 1, settings },
    { kind: 'tick', atMs: 0, readMs: 10, processes: [member(5000)] }];
  for (let i = 0; i * settings.periodMs < length; i++) {
    points.push({ kind: 'tick', atMs: first + i * settings.periodMs, readMs: 50, processes: members(i) });
  }
  points.push({ kind: 'end', startMs: first, elapsedMs: first + length, before, after });
  return points;
}
function triple(variant, mib, config = {}, latency) {
  return [1,2,3].map(round => summarizeRun(fixture({ variant, round, ...config }, () => [member(mib)]), observations, latency));
}

test('even median, nearest-rank P95 and no made-up zero', () => {
  assert.deepEqual(stats(Array.from({length: 20}, (_, i) => i + 1)), { n: 20, min: 1, median: 10.5, p95: 19, peak: 20 });
  assert.equal(stats([null, undefined]).median, null);
});
test('sum per tick, exclude warmup and ambiguous members, report active-role peaks', () => {
  const run = summarizeRun(fixture({}, i => [member(i % 2 ? 90 : 10), member(i % 2 ? 10 : 90, 'gpu', 2),
    member(200, 'webview-host', 3, true)]), observations);
  assert.equal(run.tree.privateWorkingSetMiB.peak, 100);
  assert.equal(run.tree.privateBytesMiB.median, 200);
  assert.equal(run.tree.cpuPct.median, 4);
  assert.equal(run.byRole.gpu.privateWorkingSetMiB.peak, 90);
  assert.equal(run.shared.privateWorkingSetMiB.median, 200);
  assert.deepEqual(run.warnings, ['unattributed-process']);
  assert.equal(run.reports.successPct, 100);
  assert.equal(run.samples.successPct, 100);
  assert.equal(run.stableMs, 900000);
  assert.doesNotMatch(JSON.stringify(run), /FAKE_SECRET|\.exe|commandLine|machineName/);
});
test('a new process makes the full CPU delta unknown without losing its private memory', () => {
  const run = summarizeRun(fixture({}, () => [member(10), { ...member(20, 'agent', 2), cpuPct: null }]));
  assert.equal(run.tree.cpuPct.n, 0);
  assert.equal(run.tree.privateWorkingSetMiB.median, 30);
  assert.ok(run.warnings.includes('sample-rate-unknown'));
});
test('short, interrupted and missing readings do not count as successful runs', () => {
  const records = fixture({ durationSeconds: 20 });
  records[2] = { kind: 'missing', atMs: 5000 };
  records[3].processes = [];
  records.pop();
  const run = summarizeRun(records);
  for (const warning of ['short-duration','interrupted','missed-ticks','target-missing','report-rate-unknown']) {
    assert.ok(run.warnings.includes(warning), warning);
  }
  assert.equal(run.reports, null);
  assert.equal(run.tree.privateWorkingSetMiB.n, 2);
  assert.equal(run.tree.privateWorkingSetMiB.min, 100);
});
test('mismatched, reset and impossible counters cannot establish a success rate', () => {
  const records = fixture();
  records.at(-1).after = { ...after, reports: 0 };
  assert.equal(summarizeRun(records).reports, null);
  records.at(-1).after = { ...after, confirmed: 101 };
  assert.equal(summarizeRun(records).reports, null);
  records.at(-1).after = { ...before };
  assert.equal(summarizeRun(records).reports.successPct, null);
  assert.throws(() => summarizeRun(records, { attempted: 4, succeeded: 5 }));
  records[2].processes.push(member(42));
  assert.throws(() => summarizeRun(records));
});
test('separate original and optimized Electron references, gate on median of three rounds', () => {
  const runs = [...triple('baseline', 100), ...triple('electron', 80), ...triple('tauri', 60)];
  const report = buildReport(runs);
  const baseline = report.comparisons.find(c => c.reference === 1 && c.candidate === 3);
  const electron = report.comparisons.find(c => c.reference === 2 && c.candidate === 3);
  assert.equal(baseline.changePct.privateWorkingSetMiB, -40);
  assert.equal(baseline.verdict, 'met');
  assert.equal(electron.changePct.privateWorkingSetMiB, -25);
  assert.equal(electron.verdict, 'missed');
  assert.match(markdown(report), /达成/);
  const partial = buildReport(runs.slice(0, -1));
  assert.equal(partial.comparisons.find(c => c.candidate === 3).verdict, 'unverified');
  assert.throws(() => buildReport([runs[0], runs[0]]));
});
test('common comparisons require identical hardware, fixtures, scale, periods and switches', () => {
  for (const config of [{ rig: 2 }, { fixture: 3 }, { scale: 125 }, { sampleMs: 10000 },
    { package: 'installed' }, { collector: 'f'.repeat(64) }, { updates: true }]) {
    assert.equal(buildReport([...triple('baseline', 100), ...triple('native', 40, config)]).comparisons.length, 0);
  }
  const defaults = { workload: 'default', scenario: 'idle' };
  const report = buildReport([...triple('baseline', 100, defaults), ...triple('web', 80, { ...defaults, updates: true })]);
  assert.equal(report.comparisons[0].verdict, 'met');
});
test('incremental cost uses the same variant only, with the requested switch enabled', () => {
  const config = { workload: 'increment', scenario: 'heavy' };
  const report = buildReport([...triple('native', 100, config),
    ...triple('native', 110, { ...config, feature: 'activity', activity: true }),
    ...triple('tauri', 40, { ...config, feature: 'activity', activity: true })]);
  assert.equal(report.comparisons.length, 1);
  assert.equal(report.comparisons[0].changePct.privateWorkingSetMiB, 10);
  assert.equal(report.comparisons[0].verdict, 'informational');
});
test('cold and 30 reopens use real readiness measurements, never a window-process proxy', () => {
  for (const scenario of ['cold', 'reopen']) {
    const latency = (ms, method = 'probe') => ({ method, milliseconds: Array(scenario === 'cold' ? 1 : 30).fill(ms) });
    function verdict(timing) {
      return buildReport([...triple('baseline', 200, { scenario }, latency(100)),
        ...triple('native', 50, { scenario }, timing)]).comparisons[0].verdict;
    }
    assert.equal(verdict(latency(110)), 'met');
    assert.equal(verdict(latency(111)), 'missed');
    assert.equal(verdict(latency(50, 'manual')), 'unverified');
    assert.equal(verdict(latency(50, 'uia')), 'unverified');
    assert.equal(verdict({ ...latency(50), pollMs: 5 }), 'unverified');
    assert.equal(verdict(), 'unverified');
  }
});
test('declared cadence alone cannot hide reduced sampling or reporting', () => {
  const low = [1, 2, 3].map(round => {
    const records = fixture({ variant: 'native', round }, () => [member(12)]);
    records.at(-1).after = { ...before, reports: before.reports + 1, confirmed: before.confirmed + 1 };
    return summarizeRun(records, { attempted: 1, succeeded: 1 });
  });
  const comparison = buildReport([...triple('baseline', 100), ...low]).comparisons[0];
  assert.equal(comparison.verdict, 'unverified');
  assert.ok(comparison.warnings.includes('lower-actual-cadence'));
});
test('long residency identifies a growing role. Exit reports surviving agents', () => {
  const run = summarizeRun(fixture({ scenario: 'soak' }, i => [member(100), member(10 + i, 'agent', 2)]), observations);
  assert.ok(run.byRole.agent.privateWorkingSetMiB.lastMinusFirstFifth > 0);
  assert.equal(run.byRole.host.handles.lastMinusFirstFifth, 0);
  assert.ok(!buildReport([run]).groups[0].warnings.includes('too-few-rounds'));
  const exit = summarizeRun(fixture({ scenario: 'exit' }, () => [member(15, 'agent', 2)]));
  assert.ok(exit.warnings.includes('process-survived'));
});
test('JSONL, observations and latency sidecars survive a local round trip without private fields', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'neko-measure-'));
  try {
    const text = fixture({ scenario: 'cold' }).map(x => JSON.stringify(x)).join('\r\n');
    writeFileSync(join(tmp, 'one.jsonl'), '\uFEFF' + text);
    writeFileSync(join(tmp, 'one.observations.json'), JSON.stringify(observations));
    writeFileSync(join(tmp, 'one.latency.json'), JSON.stringify({ method: 'uia', milliseconds: [42] }));
    const report = loadReport(tmp);
    assert.equal(report.runs[0].interactionMs.median, 42);
    assert.equal(report.runs[0].samples.attempted, 180);
    assert.doesNotMatch(JSON.stringify(report), /FAKE_SECRET|commandLine|\.exe/);
  } finally { rmSync(tmp, { recursive: true, force: true }); }
});
