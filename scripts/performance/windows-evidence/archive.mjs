// One gzip stream of an ordered JSON object. Each value is the original
// strict UTF-8 file, including its original line endings. No extraction on verify.
import { constants, closeSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync,
  readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { gzipSync, gunzipSync } from 'node:zlib';
import { audit, requireValid, sha } from './audit.mjs';
import { markdown } from '../series/summary.mjs';

const limits = { 'series.jsonl': 40 << 20, 'metadata.json': 256 << 10, 'summary.json': 4 << 20, 'summary.md': 512 << 10 };
const names = Object.keys(limits);
const text = bytes => new TextDecoder('utf-8', { fatal:true, ignoreBOM:true }).decode(bytes);
const encode = files => gzipSync(JSON.stringify(files), { level:9 });
const save = (path, data) => writeFileSync(path, data, { flag:'wx', mode:0o600 });

function read(path, max) {
  const s = lstatSync(path);
  requireValid(s.isFile() && s.nlink === 1 && s.size > 0 && s.size <= max && realpathSync.native(path) === path);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const same = t => t.dev === s.dev && t.ino === s.ino && t.ctimeMs === s.ctimeMs && t.size === s.size;
    requireValid(same(fstatSync(fd)));
    const data = readFileSync(fd);
    requireValid(same(fstatSync(fd)) && data.length === s.size);
    return data;
  } finally { closeSync(fd); }
}

function bucket(rows) {
  const stats = key => {
    const a = rows.map(row => row[key]).sort((x,y) => x-y), n = a.length;
    return { median:(a[(n-1)>>1]+a[n>>1])/2, p95:a[Math.ceil(.95*n)-1], peak:a[n-1] };
  };
  return { n:rows.length, visibleMs:stats('visibleMs'), readyMs:stats('ms') };
}

export function timings(report) {
  return report.runs.map(r => {
    const { variant, group, round, qualified } = r;
    const { launch:[launch], pair:[pair], reopen } = r.actions;
    const paired = group === 'common' && variant !== 'Baseline';
    const split = report.header.mode === 'Full' && group === 'common' && round === 1
      && qualified && reopen.length === 30;
    const long = (_, i) => [1, 10, 20, 30].includes(i + 1);
    return { variant, group, round, qualified, initial:paired || group === 'default' ? 'local' : 'active',
      launchVisibleMs:launch?.visibleMs ?? null, launchReadyMs:launch?.ms ?? null,
      pairReadyMs:pair?.ms ?? null, observedByMs:(paired ? pair : launch)?.atMs ?? null,
      firstReopenMs:reopen[0]?.ms ?? null,
      longWait:split ? bucket(reopen.filter(long)) : null,
      shortWait:split ? bucket(reopen.filter((r,i) => !long(r,i))) : null };
  });
}

export function processEvidence(command, input, output) {
  const source = resolve(input);
  let blob, files;
  if (command === 'pack') {
    requireValid(realpathSync.native(source) === source && readdirSync(source).sort().join('|') === [...names].sort().join('|'));
    files = Object.fromEntries(names.map(name => [name, text(read(join(source, name), limits[name]))]));
  } else {
    requireValid(command === 'verify' || command === 'extract');
    blob = read(source, 16 << 20);
    files = JSON.parse(text(gunzipSync(blob, { maxOutputLength:64 << 20 })));
    requireValid(Object.keys(files).join('|') === names.join('|')
      && names.every(name => typeof files[name] === 'string' && Buffer.byteLength(files[name]) <= limits[name]));
  }
  const report = audit(files);
  if (blob) requireValid(encode(files).equals(blob));
  else blob = encode(files);
  const hashes = Object.fromEntries(names.map(name => [name, sha(files[name])]));
  const receipt = { mode:report.header.mode, revision:report.header.revision, sessions:report.observed,
    complete:report.complete, qualified:report.qualified, comparable:report.comparable,
    archiveSha256:sha(blob), files:hashes };
  if (command !== 'verify') {
    const dest = resolve(output);
    requireValid(realpathSync.native(dirname(dest)) === dirname(dest) && dirname(dest) !== source);
    if (command === 'pack') save(dest, blob);
    else {
      for (const path of [dest, join(dest, 'raw'), join(dest, 'review')]) mkdirSync(path, { mode:0o700 });
      for (const name of names) save(join(dest, 'raw', name), files[name]);
      const write = (name, data) => save(join(dest, 'review', name), JSON.stringify(data, null, 2) + '\n');
      write('summary.json', report);
      save(join(dest, 'review', 'summary.md'), markdown(report));
      write('timings.json', timings(report));
      write('receipt.json', receipt);
    }
  }
  return receipt;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    requireValid(process.argv.length === (process.argv[2] === 'verify' ? 4 : 5));
    const receipt = processEvidence(...process.argv.slice(2));
    console.log(JSON.stringify(receipt));
    if (!receipt.qualified) process.exitCode = 1;
  } catch {
    // User-provided paths and parse errors must not be emitted in logs.
    console.error('WINDOWS_EVIDENCE_REJECTED');
    process.exitCode = 2;
  }
}
