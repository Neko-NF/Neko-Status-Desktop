import test from 'node:test';
import assert from 'node:assert/strict';
import { summarize, markdown } from './report.mjs';

function fixture() {
  const rows = [{ kind: 'host', schema: 1, revision: 'a'.repeat(40), binary: 'B'.repeat(64),
    build: '10.0.26100.0', attempt: 1, periodMs: 1000, logical: 4 }];
  for (const [round, scenes] of [['probe'], ['home', 'static', 'switch'],
    ['static', 'switch', 'home'], ['switch', 'home', 'static']].entries()) {
    for (const scene of scenes) {
      rows.push({ kind: 'start', round, scene });
      const frames = [];
      const step = ['home', 'static', 'switch'].indexOf(scene) + 1;
      let now = 100;
      function tick(phase, phaseStartMs = null) {
        const active = Number(phase !== 'drain');
        rows.push({ kind: 'tick', phase, phaseStartMs, atMs: now, readMs: 5, failure: null,
          job: { at100ns: now * 10000, total100ns: now * step * 400, matched: true, active, created: 1 },
          point: { owner: !!active, processes: active, ambiguous: 0, missingRows: 0, missingAppRows: 0,
            missingWebRows: 0, staleRows: 0, conflicts: 0, unreadableWeb: 0, web: 0, webHosts: 0,
            profileMatches: 0, profileHosts: 0, treeWeb: 0, cachedWeb: 0, unknownWeb: 0, renderers: 0,
            privateWs: active * (30 + step) * 1048576, privateBytes: active * (60 + 2 * step) * 1048576,
            threads: active * 8, handles: active * 80, cpuPct: null, cpuSpan100ns: null } });
        now += 1000;
      }
      function action(phase, ready = false) {
        tick(phase);
        rows.push({ kind: 'action', phase, ms: 90, visibleMs: ready ? 15 : -1, atMs: now });
        if (ready) frames.push({ phase, width: 1000, height: 720, dpi: 96,
          screenWidth: 1920, screenHeight: 1080, verifiedMs: 120 });
      }
      action('launch', true);
      if (scene !== 'home') action('open');
      for (let i = 0; i < 5; i++) tick('settle');
      if (scene === 'probe') rows.push({ kind: 'layout', radios: 4, atMs: now });
      const startMs = now;
      const durationMs = scene === 'probe' ? 8000 : 180000;
      while (now <= startMs + durationMs) tick('visible', startMs);
      const length = scene === 'probe' ? 4 : scene === 'switch' ? 90 : 0;
      const trace = Array.from({ length }, (_, i) => [(i + 1) % 4, 510 + i * 2000, 10, 31000 + i, 2]);
      rows.push({ kind: 'phase', startMs, durationMs, atMs: now, trace });
      if (scene === 'home') {
        action('hide');
        for (let i = 0; i < 24; i++) tick('grace');
        action('reopen', true);
      }
      action('exit');
      tick('drain');
      tick('drain');
      rows.push({ kind: 'end', success: true, atMs: now, failure: null, frames });
    }
  }
  return rows;
}

test('independent probe, balanced paired differences, job CPU, all selections and three reopens', () => {
  const r = summarize(fixture());
  assert.ok(r.qualified);
  assert.equal(r.probe.layout.radios, 4);
  assert.ok(r.rows.every(row => row.layout === null));
  assert.equal(r.rows.length, 9);
  assert.equal(r.differences.length, 6);
  assert.ok(r.differences.every(d => d.cpuPoints === 1 && d.privateWsMiB === 1 && d.privateBytesMiB === 2));
  assert.equal(r.rows.filter(row => row.reopen).length, 3);
  assert.equal(r.rows[2].selection.observedMs.p95, 31.085);
  assert.equal(r.rows[1].steady.cpuIntervals, 180);
  assert.match(markdown(r), /181\/181/);
});

test('unknown identity, bad order, missing evidence, geometry, timings or quiet checks stop comparisons', () => {
  for (const corrupt of [
    rows => rows[0].path = 'forbidden',
    rows => rows.find(r => r.kind === 'layout').radios = 3,
    rows => rows.splice(rows.findIndex(r => r.kind === 'layout'), 1),
    rows => rows.find(r => r.scene === 'switch').scene = 'home',
    rows => rows.pop(),
    rows => rows.at(-1).frames[0].width++,
    rows => rows.find(r => r.trace?.length === 90).trace.pop(),
    rows => rows.find(r => r.trace?.length === 90).trace[1][0] = 1,
    rows => rows.find(r => r.trace?.length === 90).trace[2][1] += 800,
    rows => rows.find(r => r.trace?.length === 90).trace[3][3] = 8,
    rows => rows.find(r => r.phase === 'drain').job.matched = false,
    rows => rows.splice(rows.findIndex(r => r.kind === 'phase') - 1, 1),
  ]) {
    const rows = fixture();
    corrupt(rows);
    assert.throws(() => summarize(rows));
  }
});

test('Job attribution loss suppresses all paired estimates without discarding evidence', () => {
  const rows = fixture();
  const samples = rows.filter(r => r.phase === 'visible');
  for (const t of samples.slice(100, 105)) t.job.matched = false;
  const r = summarize(rows);
  assert.equal(r.qualified, false);
  assert.equal(r.differences, null);
  assert.equal(r.rows[0].steady.used, 176);
  assert.ok(r.rows[0].steady.warnings.includes('excessive-gap'));
  assert.doesNotMatch(markdown(r), /同轮差值/);
});
