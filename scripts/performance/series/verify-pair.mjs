// Compare reconstructed release outputs, not just different ASAR hashes.
import { createRequire } from 'node:module';
import { strict as assert } from 'node:assert';

const { extractFile, listPackage } = createRequire(import.meta.url)('@electron/asar');
const [a, b] = ['keep','release'].map(id => 'dist/compare-' + id + '/win-unpacked/resources/app.asar');
const list = path => listPackage(path).map(entry => entry.replaceAll('\\','/').replace(/^\//,'')).sort();
const paths = list(a);
assert.deepEqual(paths, list(b));
const changed = paths.filter(path => path.includes('.') && !extractFile(a, path).equals(extractFile(b, path)));
assert.deepEqual(changed, ['main.cjs']);
function split(path, releases) {
  const entry = extractFile(path, 'main.cjs').toString('utf8');
  assert.ok(!entry.includes('NEKO_BENCH_FD'));
  const start = entry.indexOf('function hide() {');
  const end = entry.indexOf('function canPair() {', start);
  assert.ok(start >= 0 && end > start);
  const hide = entry.slice(start, end);
  assert.equal(hide.includes('window.destroy()'), releases);
  assert.equal(hide.includes('grace = setTimeout('), releases);
  return entry.slice(0, start) + entry.slice(end);
}
assert.ok(split(a, false) === split(b, true), 'Unexpected comparison difference outside hide()');
console.log('Only the hide() policy differs. Both clients exclude the benchmark pipe.');
