import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { summarize, markdown } from './summary.mjs';

const variants = ['Web', 'Tauri', 'Electron', 'Baseline', 'Native'];
const blank = () => ({ reports: 0, confirmed: 0, images: 0, exits: 0,
  metricProbes: 0, authorizations: 0, metadata: 0, unexpected: 0 });
const host = mode => ({ kind: 'host', schema: 2, mode, revision: 'b'.repeat(40),
  logical: 4, ramMiB: 8192, build: '10.0.26100.0', pwsh: '7.6.0', periodMs: 1000 });

function recording(mode, variant, group, round) {
  const rows = [{ kind: 'start', variant, group, round }];
  const common = group === 'common';
  const counts = blank();
  let atMs = 0;
  const memory = { Baseline: 100, Web: 120, Electron: 80, Tauri: 59, Native: 60 }[variant];
  function tick(phase, phaseStartMs, owner, shown) {
    const edge = owner && shown && variant === 'Tauri';
    const rendered = owner && shown && variant !== 'Native';
    rows.push({
      kind: 'tick', phase, phaseStartMs, atMs, readMs: 10, failure: null,
      point: {
        owner, processes: owner ? (edge ? 4 : rendered ? 2 : 1) : 0,
        ambiguous: 0, missingRows: 0, missingAppRows: 0, missingWebRows: 0, staleRows: 0,
        conflicts: 0, unreadableWeb: 0, web: edge ? 3 : 0, webHosts: edge ? 1 : 0,
        profileMatches: edge ? 1 : 0, profileHosts: edge ? 1 : 0,
        treeWeb: edge ? 2 : 0, cachedWeb: 0, unknownWeb: 0, renderers: rendered ? 1 : 0,
        privateWs: owner ? memory * 1048576 : 0, privateBytes: owner ? memory * 2097152 : 0,
        threads: owner ? 22 : 0, handles: owner ? 320 : 0,
        cpuPct: owner ? 0.5 : null, cpuSpan100ns: owner ? 10_000_000 : null,
      },
    });
  }
  function action(phase, ms) {
    atMs += ms;
    const visibleMs = ['launch', 'reopen'].includes(phase) ? Math.floor(ms / 2) : -1;
    rows.push({ kind: 'action', phase, ms, visibleMs, atMs });
  }
  function stable(name, seconds) {
    const startMs = atMs;
    for (let i = 0; i <= seconds; ++i) {
      atMs = startMs + i * 1000;
      tick(name, startMs, true, ['idle', 'active'].includes(name));
    }
    const reports = common ? Math.floor(seconds / 10) : 0;
    counts.reports += reports;
    counts.confirmed += reports;
    atMs += 20;
    rows.push({ kind: 'phase', name, startMs, atMs, durationMs: seconds * 1000,
      confirmedMs: Array.from({length:reports}, (_,i) => i*10000+5000),
      counts: { ...blank(), reports, confirmed: reports } });
  }
  tick('launch', null, false, false);
  const launchMs = variant === 'Native' ? 1100 : variant === 'Web' ? 1300 : 1000;
  action('launch', launchMs + (round - 2) * 10);
  if (common) {
    if (variant !== 'Baseline') {
      action('pair', 3000);
      ++counts.authorizations;
    }
    counts.reports++;
    counts.confirmed++;
  }
  if (mode === 'Probe') stable(common ? 'active' : 'idle', 6);
  if (mode === 'Full' && round === 1) {
    stable('idle', 300);
    if (common) stable('active', 600);
  }
  action('hide', 15);
  atMs += 24_000;
  if (mode === 'Probe') stable('tray', 6);
  if (mode === 'Soak') stable('resident', 3600);
  if (mode === 'Full' && round === 1) stable('tray', 900);
  action('reopen', 500 + (round - 2) * 10);
  const cycles = mode === 'Full' && common && round === 1;
  if (cycles) {
    for (let i = 1; i < 30; ++i) {
      action('hide', 12);
      action('reopen', 20 + i);
    }
    for (const ms of [1000, 5000, 3000]) {
      action('recover', ms);
      counts.reports += 2;
      ++counts.confirmed;
    }
  }
  action('exit', 100);
  if (common && variant === 'Baseline') ++counts.exits;
  for (let i = 0; i < 2; ++i) {
    atMs += 1000;
    tick('drain', null, false, false);
  }
  rows.push({ kind: 'end', atMs: atMs + 100, counts, success: true, failure: null,
    ownerExit: 0, forwards: cycles ? 30 : 1 });
  return rows;
}

function fixture(mode = 'Probe', modify = () => {}) {
  const records = [host(mode)];
  for (const round of mode === 'Full' ? [2, 3, 1] : [1]) {
    for (const group of mode === 'Soak' ? ['common'] : ['common', 'default']) {
      for (const variant of variants) {
        const rows = recording(mode, variant, group, round);
        modify(rows, rows[0]);
        records.push(...rows);
      }
    }
  }
  return records;
}

test('probe covers ten lifecycles and short phases without claiming a comparison', () => {
  const result = summarize(fixture());
  assert.equal(result.planned, 10);
  assert.equal(result.observed, 10);
  assert(result.complete && result.qualified);
  assert(!result.comparable && !result.comparisons.length);
  const first = result.runs[0];
  assert.equal(first.actions.pair.length, 1);
  assert.equal(first.phases.active.planned, 7);
  assert.equal(first.phases.tray.used, 7);
  assert.equal(first.phases.active.expectedConfirmations, null);
  assert.equal(first.phases.active.confirmationRate, null);
  assert.equal(first.confirmationRate, 1);
  const content = markdown(result);
  assert.match(content, /流程验证/);
  assert.match(content, /6 秒/);
  assert.doesNotMatch(content, /达标/);
  assert(!JSON.stringify(result).includes('cpuSpan100ns'));
});

test('full mode keeps the 30-cycle sample separate from three first opens and three recoveries', () => {
  const result = summarize(fixture('Full'));
  assert(result.complete && result.qualified && result.comparable);
  assert.equal(result.runs.length, 30);
  assert.equal(result.comparisons.length, 14);
  const native = result.candidates.find(c => c.variant === 'Native' && c.group === 'common');
  assert.deepEqual(native.launch.ms, { n: 3, min: 1090, median: 1100, p95: 1110, peak: 1110 });
  assert.equal(native.launch.visibleMs.median, 550);
  assert.equal(native.firstReopen.ms.median, 500);
  assert.equal(native.firstReopen.ms.n, 3);
  assert.equal(native.cycles.ms.n, 30);
  assert.equal(native.cycles.ms.median, 35.5);
  assert.deepEqual(native.recoverMs, { n: 3, min: 1000, median: 3000, p95: 5000, peak: 5000 });
  assert.equal(native.counts.reports, 189);
  assert.equal(native.confirmationRate, 186 / 189);
  const pair = (reference, variant) => result.comparisons.find(c =>
    c.group === 'common' && c.reference === reference && c.variant === variant).checks;
  const comparison = pair('Baseline', 'Native');
  assert.equal(comparison.tray.changePct, -40);
  assert.equal(comparison.tray.verdict, 'met');
  assert.equal(comparison.launch.changePct, 10);
  assert.equal(comparison.launch.verdict, 'met');
  assert.equal(comparison.active.targetPct, -20);
  assert.equal(pair('Electron', 'Native').tray.changePct, -25);
  assert.equal(pair('Electron', 'Native').tray.verdict, 'missed');
  assert.equal(pair('Baseline', 'Web').launch.verdict, 'missed');
  const content = markdown(result);
  assert.match(content, /30/);
  assert.match(content, /-40% · 达标/);
  assert.match(content, /未达到/);
  assert.match(content, /首显/);
  assert.match(content, /可交互/);
  assert.match(content, /重连/);
});

test('soak has five one-hour common sessions, trends and no launch challenge', () => {
  const out = summarize(fixture('Soak'));
  assert(out.qualified && out.complete && !out.comparable);
  assert.equal(out.observed, 5);
  assert.equal(out.comparisons.length, 0);
  for (const { phases, group } of out.runs) {
    assert.equal(group, 'common');
    assert.equal(phases.resident.privateWsMiB.slopePerHour, 0);
    assert.equal(phases.resident.used, 3601);
    assert.equal(phases.resident.expectedConfirmations, 360);
  }
  const content = markdown(out);
  assert.match(content, /一小时驻留观察/);
  assert.match(content, /长时变化/);
  assert.doesNotMatch(content, /达标/);
});

test('incomplete session retains successful phases, end failure and remaining independent sessions', () => {
  const data = fixture('Probe', (rows, entry) => {
    if (entry.group === 'common' && entry.variant === 'Web') {
      const end = rows.pop();
      rows.length = rows.findIndex(t => t.kind === 'action' && t.phase === 'hide');
      rows.push({ ...end, success: false, ownerExit: null, failure: 'hide-timeout', forwards: 0 });
    }
  });
  const report = summarize(data);
  assert(!report.complete && !report.qualified);
  assert.equal(report.observed, 10);
  assert.equal(report.runs.filter(s => s.qualified).length, 9);
  assert.equal(report.runs[0].phases.active.privateWsMiB.median, 120);
  assert.equal(report.runs[0].failure, 'hide-timeout');
  assert.match(markdown(report), /hide-timeout/);
  const cut = data.slice(0, data.findIndex(t => t.kind === 'tick' && t.phase === 'active') + 1);
  const partial = summarize(cut);
  assert.equal(partial.runs[0].phases.active.used, 1);
  assert.equal(partial.runs[0].phases.active.counts, null);
  assert.equal(partial.runs[0].counts, null);
  assert(partial.warnings.includes('missing-end'));
  assert(partial.warnings.includes('unfinished-phase'));
  assert.equal(partial.missing.length, 9);
});

test('bad stable data cannot be rescued by a successful process exit', () => {
  const rows = fixture();
  const lost = rows.find(t => t.phase === 'active');
  Object.assign(lost, { point: null, failure: 'counters' });
  const another = rows.find(t => t.phase === 'active' && t.point);
  another.point.staleRows = 1;
  const out = summarize(rows);
  assert(out.complete && !out.qualified);
  assert(out.warnings.includes('insufficient-steady-coverage'));
  assert(out.warnings.includes('process-identity-mismatch'));
  const active = out.runs[0].phases.active;
  assert.equal(active.used, 5);
  assert.equal(active.cpuIntervals, 4);
  assert(active.warnings.includes('process-identity-mismatch'));
  assert.match(markdown(out), /low-cpu-coverage/);
});

test('a lower reporting cadence or missing release evidence blocks the affected target', () => {
  const rows = fixture('Full', (items, entry) => {
    if (entry.group !== 'common' || entry.variant !== 'Native') return;
    if (entry.round === 1) {
      const active = items.find(t => t.kind === 'phase' && t.name === 'active');
      active.counts.reports -= 3;
      active.counts.confirmed -= 3;
      for (const index of [50, 30, 10]) active.confirmedMs.splice(index,1);
    } else {
      const hide = items.find(t => t.phase === 'hide');
      const reopen = items.find(t => t.phase === 'reopen');
      hide.atMs = reopen.atMs - 1000;
    }
  });
  const out = summarize(rows);
  assert(out.qualified && !out.comparable);
  const { checks } = out.comparisons.find(c => c.reference === 'Baseline' && c.variant === 'Native' && c.group === 'common');
  assert.equal(checks.active.verdict, 'unverified');
  assert(checks.active.warnings.includes('lower-actual-cadence'));
  assert.equal(checks.firstReopen.verdict, 'unverified');
  assert.equal(checks.tray.verdict, 'met');
  assert.match(markdown(out), /below-expected-confirmations/);
});

test('all lifecycles require ordered actions, visible and interactive times, no leak and two quiet final observations', () => {
  for (const [warning, modify] of [
    ['unexpected-sharing', rows => { rows.at(-1).counts.reports = 1; }],
    ['unexpected-sharing', rows => { rows.at(-1).counts.authorizations = 1; }],
    ['unexpected-sharing', rows => { rows.at(-1).counts.metadata = 1; }],
    ['unexpected-sharing', rows => { rows.at(-1).counts.exits = 1; }],
    ['unexpected-requests', rows => { rows.at(-1).counts.images++; }],
    ['unexpected-requests', rows => { rows.at(-1).counts.unexpected++; }],
    ['inconsistent-counts', rows => { rows.at(-1).counts.confirmed++; }],
    ['lifecycle-failed', rows => { rows.at(-1).ownerExit = 1; }],
    ['forward-count-mismatch', rows => { rows.at(-1).forwards = 0; }],
    ['visibility-unverified', rows => { rows.find(t => t.phase === 'reopen').visibleMs = -1; }],
    ['visibility-unverified', rows => { rows.find(t => t.phase === 'hide').visibleMs = 100; }],
    ['impossible-action-span', rows => { rows.find(t => t.kind === 'action' && t.phase === 'launch').ms++; }],
    ['impossible-action-span', rows => { rows.find(t => t.phase === 'exit').ms++; }],
    ['incomplete-timeline', rows => { rows.find(t => t.phase === 'hide').phase = 'recover'; }],
    ['exit-unverified', rows => { rows.at(-2).point.unreadableWeb = 1; }],
    ['exit-unverified', rows => { rows.at(-3).point.ambiguous = 1; }],
    ['exit-unverified', rows => { rows.at(-2).atMs = rows.at(-3).atMs; }],
    ['exit-unverified', rows => { rows.splice(-2, 1); }],
  ]) {
    const items = recording('Probe', 'Native', 'default', 1);
    modify(items);
    const [run] = summarize([host('Probe'), ...items]).runs;
    assert(!run.qualified);
    assert(run.warnings.includes(warning), warning);
  }
  const common = recording('Probe', 'Native', 'common', 1);
  common.at(-1).counts = blank();
  assert(summarize([host('Probe'), ...common]).warnings.includes('no-confirmations'));
  common.at(-1).counts.reports = common.at(-1).counts.confirmed = 1;
  assert(summarize([host('Probe'), ...common]).warnings.includes('validation-unverified'));
  for (const exits of [0, 2]) {
    const old = recording('Probe', 'Baseline', 'common', 1);
    old.at(-1).counts.exits = exits;
    assert(summarize([host('Probe'), ...old]).warnings.includes('baseline-exit-unverified'));
  }
});

test('session-end messages never produce user exit events and a live background needs regular confirmations', () => {
  const common = recording('Probe','Native','common',1);
  common.at(-1).counts.exits = 1;
  assert(summarize([host('Probe'),...common]).warnings.includes('unexpected-session-exit'));
  for (const [category, change] of [
    ['background-gap', row => row.confirmedMs.fill(50)],
    ['insufficient-confirmations', row => {
      row.counts.confirmed = 1;
      row.confirmedMs = [5000];
    }],
    ['excess-reports', row => row.counts.reports += 2],
  ]) {
    const list = recording('Full','Electron','common',1);
    const row = list.find(t=>t.name==='tray');
    change(row);
    const result = summarize([host('Full'),...list]).runs[0];
    assert(!result.qualified);
    assert(result.warnings.includes(category),category);
  }
  const earlier = fixture();
  earlier[0].schema = 1;
  for (const item of earlier) delete item.confirmedMs;
  assert(summarize(earlier).qualified);
});

test('reject unregistered fields, unknown variants, orders outside the plan, bad counter types and transition data', () => {
  for (const alter of [
    rows => { rows[0].schema = 3; },
    rows => { rows.find(t=>t.kind==='phase').confirmedMs = [42]; },
    rows => { rows.find(t=>t.kind==='phase').confirmedMs = null; },
    rows => { rows[0].periodMs = 500; },
    rows => { rows[0].revision = 'a'.repeat(41); },
    rows => { rows[1].round = 2; },
    rows => { rows[1].variant = 'other'; },
    rows => { rows[1].variant = 'native'; },
    rows => { rows[1].group = 'Default'; },
    rows => { rows.at(-1).failure = 'untrusted content'; },
    rows => { rows.at(-1).counts.reports = 0.5; },
    rows => { rows.at(-1).counts.confirmed = null; },
    rows => { rows.at(-1).counts.reports = '0'; },
    rows => { rows.at(-1).counts.reports = 10_000_001; },
    rows => { rows.at(-1).counts.unknown = 1; },
    rows => { delete rows.at(-1).counts.reports; rows.at(-1).counts.Reports = 0; },
    rows => { rows.at(-2).point.handles = 1; },
    rows => { rows.at(-2).point.privateWs = 1; },
    rows => { rows.at(-2).point.privateBytes = 1; },
    rows => { rows.at(-2).point.threads = 1; },
    rows => { rows[2].point.privateBytes = '12'; },
    rows => { rows[2].point.commandLine = 'untrusted'; },
    rows => { rows[2].phase = 'UNREGISTERED'; },
    rows => { rows[3].ms = -1; },
    rows => { rows[3].atMs = 100_000; },
    rows => { rows.push(...rows.slice(1)); },
  ]) {
    const records = [host('Probe'), ...recording('Probe', 'Native', 'default', 1)];
    alter(records);
    assert.throws(() => summarize(records), /SERIES_INVALID|Invalid steady-state recording/);
  }
});

test('CLI writes reports only into an unused destination, emits fixed codes and retains partial diagnostics', t => {
  const cli = fileURLToPath(new URL('./summary.mjs', import.meta.url));
  for (const [code, input, message] of [
    [0, fixture(), ''],
    [1, [host('Probe')], 'SERIES_INCOMPLETE\n'],
    [2, [{ raw: 'untrusted' }], 'SERIES_INVALID\n'],
  ]) {
    const dir = mkdtempSync(join(tmpdir(), 'neko-series-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const run = () => spawnSync(process.execPath, [cli, dir], { encoding: 'utf8' });
    writeFileSync(join(dir, 'series.jsonl'), input.map(r => JSON.stringify(r)).join('\r\n') + '\r\n');
    const done = run();
    assert.equal(done.status, code);
    assert.equal(done.stdout, '');
    assert.equal(done.stderr, message);
    assert.equal(existsSync(join(dir, 'summary.md')), code !== 2);
    assert.equal(existsSync(join(dir, 'summary.json')), code !== 2);
    if (code === 2) continue;
    const summary = JSON.parse(readFileSync(join(dir, 'summary.json'), 'utf8'));
    const md = readFileSync(join(dir, 'summary.md'), 'utf8');
    assert.equal(md, markdown(summary));
    assert.equal(summary.qualified, code === 0);
    assert.equal(run().status, 2);
    assert.equal(readFileSync(join(dir, 'summary.md'), 'utf8'), md);
  }
});

test('all v3 measurements require an independent job reading and a confirmed empty job on exit', () => {
  const records = fixture();
  records[0].schema = 3;
  for (const t of records.filter(t => t.kind === 'tick')) {
    t.job = { at100ns:t.atMs * 10000, total100ns:t.atMs * 200,
      active:t.point.processes, created:20, matched:true };
  }
  const result = summarize(records);
  assert(result.complete && result.qualified);
  assert.match(markdown(result), /Windows 作业对象/);
  records.find(r => r.phase === 'drain').job = null;
  assert(!summarize(records).complete);
  delete records.find(r => r.phase === 'drain').job;
  assert.throws(() => summarize(records));
});

test('working-set targets compare original bytes including exact 4 KiB page boundaries and excluded points', () => {
  const data = fixture('Full');
  data[0].schema = 3;
  let run, index = 0;
  for (const row of data) {
    if (row.kind === 'start') { run = row; index = 0; }
    if (row.kind !== 'tick') continue;
    row.job = { at100ns: row.atMs * 10000, total100ns: row.atMs * 200,
      active: row.point.processes, created: 20, matched: true };
    if (run.group !== 'common' || row.phaseStartMs === null) continue;
    if (run.variant === 'Baseline') row.point.privateWs = 10005 * 4096;
    if (run.variant !== 'Native') continue;
    if (row.phase === 'idle') {
      // 300 accepted readings. The middle two are symmetric about 8,004 pages.
      row.point.privateWs = 8004 * 4096 + (index < 150 ? -1 : 1);
      if (index++ === 300) {
        row.job.matched = false;
        row.point.privateWs = 900 * 1048576;
      }
    } else row.point.privateWs = row.phase === 'tray' ? 6003 * 4096 : 8004 * 4096 + 1;
  }
  const out = summarize(data);
  assert(out.qualified && out.comparable);
  const checks = r => r.comparisons.find(c => c.reference === 'Baseline'
    && c.variant === 'Native' && c.group === 'common').checks;
  const current = checks(out), original = checks(out.legacy);
  assert.equal(original.idle.verdict, 'missed');
  assert.equal(original.tray.verdict, 'missed');
  assert.equal(current.idle.changePct, -20);
  assert.equal(current.idle.verdict, 'met');
  assert.equal(current.tray.changePct, -40);
  assert.equal(current.tray.verdict, 'met');
  assert.equal(current.active.verdict, 'missed');
  assert(current.active.changePct > -20);
  const idle = out.runs.find(s => s.variant === 'Native' && s.group === 'common' && s.round === 1).phases.idle;
  assert.deepEqual(idle.privateWsMedianPairBytes, [8004 * 4096 - 1, 8004 * 4096 + 1]);
  assert.equal(idle.used, 300);
  assert.match(markdown(JSON.parse(JSON.stringify(out))), /未达到 → 达标/);
});

test('one byte above the goal cannot pass through five-decimal MiB rounding', () => {
  const out = summarize(fixture('Full', (rows, entry) => {
    if (entry.variant === 'Native' && entry.group === 'default') {
      for (const row of rows) if (row.kind === 'tick' && row.phase === 'tray') row.point.privateWs++;
    }
  }));
  const tray = report => report.comparisons.find(c => c.reference === 'Baseline'
    && c.variant === 'Native' && c.group === 'default').checks.tray;
  assert.equal(tray(out.legacy).verdict, 'met');
  assert.equal(tray(out).verdict, 'missed');
  assert.match(markdown(out), /> -40% · 未达到/);
  assert.match(markdown(out), /达标 → 未达到/);
});

test('the live workload is continuous across idle and active, including time spent between markers', () => {
  for (const gap of [25_000, 25_001]) {
    const out = summarize(fixture('Full', (rows, entry) => {
      if (entry.variant !== 'Native' || entry.group !== 'common' || entry.round !== 1) return;
      const idle = rows.find(r => r.name === 'idle'), active = rows.find(r => r.name === 'active');
      const previous = idle.startMs + idle.confirmedMs.at(-1);
      active.confirmedMs = active.confirmedMs.map((_, i) => previous + gap - active.startMs + i * 9700);
    }));
    const run = out.runs.find(r => r.variant === 'Native' && r.group === 'common' && r.round === 1);
    assert(run.phases.idle.confirmationGapMs < 25_000 && run.phases.active.confirmationGapMs < 25_000);
    assert.equal(run.idleActiveGapMs, gap);
    assert(run.legacy.complete && run.legacy.qualified && out.legacy.comparable);
    assert.equal(run.warnings.includes('idle-active-confirmation-gap'), gap > 25_000);
    assert.equal(out.complete, gap <= 25_000);
    assert.equal(out.qualified, gap <= 25_000);
    assert.equal(out.comparable, gap <= 25_000);
    if (gap > 25_000) {
      assert(out.comparisons.every(c => Object.values(c.checks).every(t => t.verdict === 'unverified')));
      assert.match(markdown(out), /达标 → 待核验/);
    }
  }
  assert(summarize(fixture()).runs.every(r => r.idleActiveGapMs === null));
});

test('transition peaks exclude unverified job membership and retain the original reading separately', () => {
  for (const schema of [2, 3]) {
    const rows = recording('Probe', 'Native', 'default', 1);
    const point = rows.find(t => t.phase === 'idle').point;
    const extra = [700, 600, 32].map((mib, i) => ({
      ...rows[1], atMs: 100 + i * 100, point: { ...point, privateWs: mib * 1048576 },
    }));
    rows.splice(2, 0, ...extra);
    if (schema === 3) {
      for (const t of rows.filter(t => t.kind === 'tick')) {
        t.job = { at100ns: t.atMs * 10000, total100ns: t.atMs * 200,
          active: t.point.processes, created: 20, matched: true };
      }
      extra[0].job.matched = false;
      extra[1].job = null;
    }
    const read = () => summarize([{ ...host('Probe'), schema }, ...rows]);
    const out = read(), run = out.runs[0], launch = run.transitions.launch;
    assert(run.qualified);
    assert.equal(launch.legacyPeakPrivateWsMiB, 700);
    assert.equal(launch.observedPeakPrivateWsMiB, schema === 3 ? 32 : 700);
    assert.equal(launch.uncertain, schema === 3 ? 2 : 0);
    if (schema === 3) {
      assert.equal(launch.jobMismatch, 1);
      assert.equal(launch.jobUnavailable, 1);
      assert(run.warnings.includes('transition-job-membership-mismatch'));
      assert(run.warnings.includes('transition-job-unavailable'));
      assert.match(markdown(out), /过渡期进程归属复核/);
      extra[2].job.matched = false;
      assert.equal(read().runs[0].transitions.launch.observedPeakPrivateWsMiB, null);
    }
  }
});
