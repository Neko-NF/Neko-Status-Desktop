// node check.mjs <completed probe3> <private work directory>
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, statSync, mkdtempSync, writeFileSync, symlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { audit, records } from './audit.mjs';
import { processEvidence, timings } from './archive.mjs';

const probe = resolve(process.argv[2]), root = resolve(process.argv[3]);
assert.equal(statSync(root).mode & 0o777, 0o700);
const work = mkdtempSync(join(root, 'evidence-'));
const files = Object.fromEntries(['series.jsonl','metadata.json','summary.json','summary.md']
  .map(name => [name, readFileSync(join(probe, name), 'utf8')]));

test('preserve all four inputs, reproduce the gzip and keep qualification separate', () => {
  const zip = join(work, 'probe.json.gz'), other = join(work, 'second.json.gz'), out = join(work, 'export');
  const receipt = processEvidence('pack', probe, zip);
  assert.equal(receipt.sessions, 10);
  assert.equal(receipt.qualified, true);
  assert.equal(receipt.comparable, false);
  assert.deepEqual(receipt, processEvidence('pack', probe, other));
  assert.deepEqual(receipt, processEvidence('verify', zip));
  assert.deepEqual(receipt, processEvidence('extract', zip, out));
  assert.deepEqual(readFileSync(zip), readFileSync(other));
  for (const name of Object.keys(files)) {
    assert.equal(readFileSync(join(out, 'raw', name), 'utf8'), files[name]);
  }
  assert.throws(() => processEvidence('pack', probe, zip));
  assert.throws(() => processEvidence('extract', zip, out));
  const link = join(work, 'link');
  symlinkSync(zip, link);
  assert.throws(() => processEvidence('verify', link));
  writeFileSync(join(out, 'raw', '.unlisted'), 'fixture');
  assert.throws(() => processEvidence('pack', join(out, 'raw'), join(out, 'extra.gz')));
  writeFileSync(other, Buffer.concat([readFileSync(other), Buffer.alloc(1)]));
  assert.throws(() => processEvidence('verify', other));
});

test('reject unregistered labels, paths, extra fields, duplicate keys and changed legacy reports', () => {
  for (const [name, find, value] of [
    ['metadata.json', 'AMD EPYC 7763 64-Core Processor', 'PRIVATE-WORKSTATION'],
    ['metadata.json', '"schema": 1', '"schema": 1, "schema": 1'],
    ['metadata.json', 'Series.ps1', '/home/PRIVATE'],
    ['metadata.json', '"width": 1200', '"width": 1199'],
    ['series.jsonl', '"kind":"tick"', '"kind":"tick","pid":42'],
    ['series.jsonl', '"schema":3', '"schema":3,"schema":3'],
    ['series.jsonl', '"failure":null', '"failure":"PRIVATE"'],
    ['summary.json', '"complete": true', '"complete": false'],
    ['summary.md', '流程验证', 'PRIVATE'],
  ]) {
    assert.ok(files[name].includes(find));
    assert.throws(() => audit({ ...files, [name]:files[name].replace(find, value) }));
  }
});

test('Probe endpoints and the 4 long vs 26 short scheduled waits', () => {
  const rows = timings(audit(files));
  assert.equal(rows[1].pairReadyMs, null);
  assert.equal(rows[1].observedByMs, 14577);
  assert.equal(rows[9].pairReadyMs, 499);
  assert.equal(rows[9].observedByMs, 806);
  assert.ok(rows.every(r => r.longWait === null));
  const reopen = Array.from({ length:30 }, (_, i) => ({ ms:i+1, visibleMs:i }));
  const run = { round:1, group:'common', qualified:true, actions:{ launch:[], pair:[], reopen } };
  const full = { header:{ mode:'Full' }, runs:[run] };
  const [r] = timings(full);
  assert.deepEqual([r.longWait.n, r.longWait.readyMs.median, r.shortWait.n], [4, 15, 26]);
  run.qualified = false;
  assert.equal(timings(full)[0].longWait, null);
});

test('bounded parsing for a soak-sized stream, without recording a performance run', () => {
  const line = files['series.jsonl'].split('\r\n')[2] + '\r\n';
  assert.equal(records(line.repeat(18_005)).length, 18_005);
  assert.throws(() => records('{}\r\n'.repeat(50_001)));
  assert.throws(() => records(line.repeat(2).replace('"atMs":63', '"atMs":10800001')));
});
