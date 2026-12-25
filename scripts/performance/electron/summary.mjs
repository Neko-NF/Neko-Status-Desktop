// Reuse the five-client parser and its current per-session gates. This is
// a distinct four-session preflight. It never produces comparison verdicts.
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { summarize } from '../series/summary.mjs';

export function probe(records) {
  const { header, runs } = summarize(records);
  if (header.schema !== 3 || header.mode !== 'Probe') throw new Error('Expected a job-accounted probe');
  const missing = new Set(['Baseline/default', 'Baseline/common', 'Electron/default', 'Electron/common']);
  for (const run of runs) {
    if (run.round !== 1 || !missing.delete(run.variant + '/' + run.group)) throw new Error('Unexpected session');
  }
  return {
    schema: 1, header, missing: [...missing], qualified: !missing.size && runs.every(r => r.qualified),
    runs: runs.map(({ legacy, ...run }) => run),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const dir = process.argv[2];
    const bytes = readFileSync(join(dir, 'series.jsonl'));
    const rows = new TextDecoder('utf8', { fatal: true }).decode(bytes).trimEnd().split(/\r?\n/).map(line => JSON.parse(line));
    const result = probe(rows);
    if (process.env.GITHUB_SHA && result.header.revision !== process.env.GITHUB_SHA) throw new Error();
    writeFileSync(join(dir, 'summary.json'), JSON.stringify(result, null, 2) + '\n', { flag: 'wx' });
    console.log('Electron preflight only. Six-second windows cannot establish ten-second cadence or savings.');
    for (const r of result.runs) {
      console.log(r.variant, r.group, r.qualified ? 'qualified' : 'incomplete', r.failure ?? '', r.warnings.join(','));
    }
    if (result.missing.length) console.error('Missing sessions:', result.missing.join(','));
    if (!result.qualified) process.exitCode = 1;
  } catch {
    console.error('Electron preflight evidence unavailable, invalid or output already exists.');
    process.exitCode = 2;
  }
}
