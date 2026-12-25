import test from 'node:test';
import assert from 'node:assert/strict';
import { metrics } from './metrics.mjs';

const MiB = 1048576;
const names = ['privateWsMiB', 'privateBytesMiB', 'threads', 'handles', 'processes', 'cpuPct'];

function phase(durationMs, variant = 'Native', shown = false, periodMs = 1000) {
  const phaseStartMs = 51_297;
  const browser = shown && variant !== 'Native';
  const edge = browser && variant === 'Tauri';
  const ticks = Array.from({ length: Math.ceil(durationMs / periodMs) + 1 }, (_, i) => {
    const at = Math.min(i * periodMs, durationMs);
    return {
      kind: 'tick', phase: shown ? 'visible' : 'tray', phaseStartMs,
      atMs: phaseStartMs + at, readMs: 10, failure: null,
      point: {
        owner: true, processes: edge ? 4 : browser ? 2 : 1, ambiguous: 0,
        missingRows: 0, missingAppRows: 0, missingWebRows: 0, staleRows: 0,
        conflicts: 0, unreadableWeb: 0, web: edge ? 3 : 0, webHosts: edge ? 1 : 0,
        profileMatches: edge ? 1 : 0, profileHosts: edge ? 1 : 0,
        treeWeb: edge ? 2 : 0, cachedWeb: 0, unknownWeb: 0, renderers: browser ? 1 : 0,
        privateWs: 12 * MiB, privateBytes: 24 * MiB, threads: 12, handles: 350,
        cpuPct: i === 0 ? 99 : 0.25, cpuSpan100ns: (at - (i - 1) * periodMs) * 10_000,
      },
    };
  });
  const options = { variant, shown, durationMs, periodMs };
  return { ticks, options, read: () => metrics(ticks, options) };
}

const missing = (tick, failure = 'counters') => Object.assign(tick, { point: null, failure });
const unknownCpu = tick => Object.assign(tick.point, { cpuPct: null, cpuSpan100ns: null });

test('two boundaries provide exactly one CPU delta, even when the measured CPU is zero', () => {
  const { ticks, options } = phase(1000);
  delete options.periodMs;
  ticks[1].point.cpuPct = 0;
  for (const tick of ticks) {
    Object.freeze(tick.point);
    Object.freeze(tick);
  }
  const m = metrics(Object.freeze(ticks), options);
  assert(m.qualified);
  assert.equal(m.observed, 2);
  assert.equal(m.planned, 2);
  assert.equal(m.used, 2);
  assert.equal(m.elapsedMs, 1000);
  assert.equal(m.cpuIntervals, 1);
  assert.equal(m.cpuMs, 1000);
  assert.equal(m.cpuCoverage, 1);
  assert.deepEqual(m.warnings, []);
  assert.deepEqual(m.cpuPct, {
    median: 0, p95: 0, peak: 0, mean: 0, first5m: null, last5m: null, delta5m: null, slopePerHour: null,
  });
  assert.equal(m.privateBytesMiB.median, 24);
});

test('the terminal sample contributes to nearest-rank P95 and peak, with no smoothing', () => {
  const { ticks, read } = phase(19_000);
  ticks.forEach(({ point }, i) => {
    point.privateWs = (i === 19 ? 999 : i + 1) * MiB;
    point.privateBytes = 2 * point.privateWs;
    if (i) point.cpuPct = i;
  });
  const m = read();
  assert.deepEqual(m.privateWsMiB, {
    median: 10.5, p95: 19, peak: 999, first5m: null, last5m: null, delta5m: null, slopePerHour: null,
  });
  assert.equal(m.privateBytesMiB.peak, 1998);
  assert.equal(m.cpuPct.median, 10);
  assert.equal(m.cpuPct.p95, 19);
  assert.equal(m.cpuPct.peak, 19);
  assert.equal(m.handles.median, 350);
  assert.equal(m.threads.peak, 12);
  assert.equal(m.processes.p95, 1);
});

test('empty or entirely failed phases report null readings and the entire gap', () => {
  const { ticks, options } = phase(3000);
  const failures = ['counters', 'metadata', 'projection', 'counters'];
  ticks.forEach((t, i) => missing(t, failures[i]));
  for (const series of [ticks, []]) {
    const m = metrics(series, { ...options, startMs: ticks[0].phaseStartMs });
    assert(!m.qualified);
    assert.equal(m.used, 0);
    assert.equal(m.maxGapMs, 3000);
    assert.equal(m.cpuCoverage, 0);
    assert.equal(m.observed, series.length);
    for (const name of names) assert(Object.values(m[name]).every(value => value === null));
    for (const reason of ['missing-tick', 'low-cpu-coverage', 'low-sample-coverage']) {
      assert(m.warnings.includes(reason));
    }
    if (series.length) for (const failure of failures) assert(m.warnings.includes(failure + '-failure'));
  }
});

test('required renderer depends on variant and visibility; a released hidden Tauri window is valid', () => {
  for (const variant of ['Baseline', 'Web', 'Electron', 'Native', 'Tauri']) {
    for (const shown of [true, false]) {
      const { ticks, read } = phase(7000, variant, shown, 500);
      assert(read().qualified);
      ticks.forEach(tick => { tick.point.renderers = 0; });
      const m = read();
      const needsRenderer = shown && variant !== 'Native';
      assert.equal(m.qualified, !needsRenderer);
      assert.equal(m.warnings.includes('renderer-missing'), needsRenderer);
    }
  }
});

test('each Tauri sample needs the isolated browser host, including lingering hidden browsers', () => {
  for (const [change, reason] of [
    [{ profileHosts: 0 }, 'isolated-webview-profile-unconfirmed'],
    [{ webHosts: 2 }, 'isolated-webview-profile-unconfirmed'],
    [{ webHosts: 0, profileHosts: 0 }, 'webview-host-missing'],
    [{ unknownWeb: 1 }, 'unknown-webview-role'],
    [{ renderers: 3 }, 'webview-renderer-unconfirmed'],
  ]) {
    const { ticks, read } = phase(10_000, 'Tauri', true);
    for (const t of ticks.slice(1)) Object.assign(t.point, change);
    const m = read();
    assert.equal(m.used, 1);
    assert.equal(m.cpuIntervals, 0);
    assert(m.warnings.includes(reason));
    assert(!m.qualified);
  }
  const hidden = phase(10_000, 'Tauri');
  hidden.ticks[3].point = phase(1000, 'Tauri', true).ticks[1].point;
  hidden.ticks[3].point.profileHosts = 0;
  assert.equal(hidden.read().used, 10);
  assert.equal(hidden.read().cpuIntervals, 8);
});

test('an attribution failure breaks both adjacent CPU intervals; no cross-gap peak or zero fill', () => {
  for (const [flags, warning] of [
    [{ owner: false }, 'owner-unobserved'],
    [{ staleRows: 1 }, 'process-identity-mismatch'],
    [{ missingRows: 1, missingWebRows: 1 }, 'missing-counter-row'],
    [{ ambiguous: 1 }, 'ambiguous-process'],
    [{ ambiguous: 1, conflicts: 1 }, 'conflicting-process-metadata'],
    [null, 'metadata-failure'],
  ]) {
    const { ticks, read } = phase(10_000);
    if (flags) Object.assign(ticks[4].point, flags, { privateWs: 1000 * MiB });
    else missing(ticks[4], 'metadata');
    ticks[5].point.cpuPct = 98;
    const m = read();
    assert(m.qualified && m.warnings.includes(warning));
    assert.equal(m.used, 10);
    assert.equal(m.maxGapMs, 2000);
    assert.equal(m.cpuIntervals, 8);
    assert.equal(m.cpuCoverage, 0.8);
    assert.equal(m.cpuPct.peak, 0.25);
    assert.equal(m.privateWsMiB.peak, 12);
  }
});

test('preserve slow and unreadable diagnostics, skip CPU where process counts changed', () => {
  const { ticks, read } = phase(10_000);
  ticks[0].readMs = 1000;
  ticks[1].point.unreadableWeb = 1;
  ticks[5].point.processes = 2;
  const m = read();
  assert(m.qualified);
  assert.equal(m.processes.peak, 2);
  assert.equal(m.cpuIntervals, 8);
  assert.equal(m.used, 11);
  for (const reason of ['slow-collector', 'unreadable-webview-metadata', 'cpu-interval-skipped', 'process-count-changed']) {
    assert(m.warnings.includes(reason));
  }
});

test('the 85% threshold and maximum three-period gap are independent and inclusive', () => {
  const { ticks, read } = phase(39_000);
  for (const i of [0, 1, 8, 9, 24, 25]) missing(ticks[i]);
  assert.equal(read().used / read().planned, 0.85);
  assert.equal(read().maxGapMs, 3000);
  assert(read().qualified);
  ticks[10].atMs++;
  assert(!read().qualified && read().warnings.includes('excessive-gap'));
  assert.equal(read().maxGapMs, 3001);
  ticks[10].atMs--;
  missing(ticks[2]);
  const m = read();
  assert(m.cpuCoverage >= 0.75 && m.maxGapMs === 3000);
  assert(!m.qualified && m.warnings.includes('low-sample-coverage'));
});

test('actual PerfProc span weights the mean; impossible deltas never become observations', () => {
  const { ticks, read } = phase(2000);
  Object.assign(ticks[1].point, { cpuPct: 10, cpuSpan100ns: 9_900_000 });
  Object.assign(ticks[2].point, { cpuPct: 30, cpuSpan100ns: 10_100_000 });
  const m = read();
  assert.equal(m.cpuPct.mean, 20.1);
  assert.equal(m.cpuPct.median, 20);
  assert.equal(m.cpuCoverage, 1);
  for (const impossible of [9_870_000, 10_130_000]) {
    ticks[1].point.cpuSpan100ns = impossible;
    assert.equal(read().cpuIntervals, 1);
    assert.equal(read().cpuPct.mean, 30);
    assert(!read().qualified);
  }
});

test('75% CPU coverage is accepted; one missing 100 ns unit falls below the gate', () => {
  const { ticks, read } = phase(4000);
  unknownCpu(ticks[1]);
  assert.equal(read().cpuCoverage, 0.75);
  assert(read().qualified);
  ticks[2].point.cpuSpan100ns--;
  const m = read();
  assert(m.cpuCoverage < 0.75);
  assert(!m.qualified && m.warnings.includes('low-cpu-coverage'));
  assert.equal(m.used, ticks.length);
});

test('leading and trailing gaps are anchored to planned wall times, including absent rows', () => {
  const { ticks, options } = phase(300_000, 'Web', true, 500);
  for (const subset of [ticks.slice(4), ticks.slice(0, -4)]) {
    const m = metrics(subset, options);
    assert(!m.qualified && m.cpuCoverage > 0.99);
    assert.equal(m.maxGapMs, 2000);
    assert.equal(m.planned, 601);
    assert.equal(m.used, 597);
    assert.equal(m.elapsedMs, subset.at(-1).atMs - ticks[0].phaseStartMs);
    assert(m.warnings.includes('missing-tick'));
  }
});

test('allow normal timer jitter, clip late final CPU time and reject over-late boundaries', () => {
  const { ticks, read } = phase(3000);
  ticks[0].atMs += 100;
  ticks[1].point.cpuSpan100ns = 9_000_000;
  ticks[3].atMs += 200;
  ticks[3].point.cpuSpan100ns = 12_000_000;
  assert.equal(read().cpuMs, 2900);
  assert.equal(read().elapsedMs, 3200);
  ticks[3].atMs += 801;
  const m = read();
  assert(m.warnings.includes('late-boundary'));
  assert.equal(m.used, 3);
  assert.equal(m.cpuMs, 1900);
  assert(!m.qualified);
});

test('one hour, sparse CPU holes and an outlier minute leave robust drift and actual peaks', () => {
  const { ticks, read } = phase(3_600_000);
  ticks.forEach(({ point }, i) => {
    const minute = Math.floor(i / 60);
    point.privateWs = (minute === 30 ? 600 : minute + 1) * MiB;
    point.privateBytes = (120 - minute) * MiB;
    point.handles = 2 * minute + 5;
    if (i) point.cpuPct = Math.floor((i - 1) / 60);
  });
  for (const t of ticks.slice(721, 781)) unknownCpu(t);
  const m = read();
  assert(m.qualified);
  assert.equal(m.planned, 3601);
  assert.equal(m.privateWsMiB.first5m, 3);
  assert.equal(m.privateWsMiB.last5m, 58);
  assert.equal(m.privateWsMiB.delta5m, 55);
  assert.equal(m.privateWsMiB.slopePerHour, 60);
  assert.equal(m.privateWsMiB.peak, 600);
  assert.equal(m.privateBytesMiB.slopePerHour, -60);
  assert.equal(m.cpuPct.slopePerHour, 60);
  assert.equal(m.cpuPct.delta5m, 55);
  assert.equal(m.handles.slopePerHour, 120);
  assert.equal(m.processes.slopePerHour, 0);
});

test('edge medians follow time, not row counts, and decline unsupported trends', () => {
  const { ticks, read } = phase(1_800_000);
  ticks.forEach(({ point }, i) => { point.handles = i; });
  for (let i = 0; i < 300; i += 10) missing(ticks[i]);
  const m = read();
  assert(m.qualified);
  assert.equal(m.handles.first5m, 150);
  assert.equal(m.handles.last5m, 1649.5);
  assert.equal(m.handles.delta5m, 1499.5);
  for (let i = 5; i < 300; i += 10) missing(ticks[i]);
  const sparse = read();
  assert(sparse.qualified);
  assert.equal(sparse.handles.first5m, null);
  assert.equal(sparse.handles.delta5m, null);
  assert.equal(sparse.cpuPct.first5m, null);
  assert(sparse.warnings.includes('incomplete-sample-trend'));
  assert(sparse.warnings.includes('incomplete-cpu-trend'));
  assert.equal(phase(599_999).read().handles.delta5m, null);
  assert.equal(phase(600_000).read().handles.delta5m, 0);
});

test('closed schema rejects malformed data without echoing input or accepting legacy rows', () => {
  function invalid(change) {
    const { ticks, options, read } = phase(1000);
    change(ticks[1].point, ticks[1], options, ticks[0]);
    assert.throws(read, { message: 'Invalid steady-state recording' });
  }
  for (const patch of [
    { owner: 1 }, { privateWs: -1 }, { privateBytes: '20' }, { handles: 1.1 },
    { processes: 0 }, { threads: 2 ** 54 }, { cpuPct: 101 }, { cpuPct: null },
    { cpuPct: NaN }, { cpuPct: Infinity }, { cpuSpan100ns: 0 }, { cpuSpan100ns: 1.5 },
    { profileHosts: 1 }, { profileMatches: 2 }, { missingRows: 1 }, { conflicts: 1 },
    { renderers: 1 }, { web: 1, treeWeb: 1 }, { note: 'synthetic-untrusted-text' },
    { owner: false, processes: 0, cpuPct: null, cpuSpan100ns: null },
  ]) invalid(p => Object.assign(p, patch));
  for (const patch of [
    { variant: 'Other' }, { shown: 1 }, { durationMs: 0 }, { durationMs: 3_600_001 },
    { periodMs: 0 }, { periodMs: 0.5 }, { startMs: 0 },
  ]) invalid((_p, _t, opts) => Object.assign(opts, patch));
  for (const change of [
    p => { delete p.cpuSpan100ns; },
    (_p, t) => { delete t.phaseStartMs; },
    (_p, t) => { t.phase = 'visible'; },
    (_p, t) => { t.phaseStartMs++; },
    (_p, t) => { t.failure = 'metadata'; },
    (_p, t) => { t.readMs = -1; },
    (_p, t) => { t.atMs = t.phaseStartMs; },
    (_p, t) => { t.atMs = -1; },
    (_p, t) => { missing(t, 'untrusted-text'); },
    (_p, t) => { t.extra = 'untrusted-text'; },
    (_p, t, _o, first) => { first.atMs = t.atMs + 1; },
  ]) invalid(change);
});

function accounting() {
  const f = phase(6000, 'Baseline', true);
  f.options.jobLogical = 4;
  for (const [i, t] of f.ticks.entries()) {
    // Two transient processes enter and exit between the same-count samples.
    t.point.processes = i % 2 ? 4 : 2;
    unknownCpu(t);
    t.job = { at100ns: t.atMs * 10_000 + 4, total100ns: 100 + i * 5_000_000,
      created: 2 + i * 4, active: t.point.processes, matched: true };
  }
  return f;
}

test('v3 retains CPU consumed by short-lived children without inferring a delta from matching counts', () => {
  const f = accounting();
  const m = f.read();
  assert.equal(m.cpuPct.median, 12.5);
  assert.equal(m.cpuPct.mean, 12.5);
  assert.equal(m.cpuCoverage, 1);
  assert(m.qualified && m.warnings.includes('process-count-changed'));
  assert.equal(f.ticks[3].point.cpuPct, null);
});

test('a missing job or mismatched PID set invalidates both adjacent intervals and the memory point', () => {
  for (const fault of ['job-unavailable', 'job-membership-mismatch']) {
    const f = accounting();
    if (fault === 'job-unavailable') f.ticks[1].job = null;
    else f.ticks[1].job.matched = false;
    Object.assign(f.ticks[1].point, { privateBytes: 900 * MiB, cpuPct: 100, cpuSpan100ns: 10_000_000 });
    const m = f.read();
    assert(!m.qualified && m.warnings.includes(fault));
    assert.equal(m.cpuIntervals, 4);
    assert.equal(m.privateBytesMiB.peak, 24);
  }
});

test('job counters reject extra identifiers, clocks outside the read, decreasing totals and impossible creation counts', () => {
  for (const change of [{ active: 3 }, { created: 0 }, { pid: 17 }, { matched: 1 }, { at100ns: 99 }]) {
    const f = accounting();
    Object.assign(f.ticks[2].job, change);
    assert.throws(f.read);
  }
  for (const change of [{ total100ns: 1 }, { total100ns: 100_000_000 }, { created: 5 }, { created: 10 }]) {
    const f = accounting();
    Object.assign(f.ticks[3].job, change);
    assert(f.read().cpuIntervals < 6);
  }
});
