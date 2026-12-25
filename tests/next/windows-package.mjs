// Only examine artifacts from our own build. The smoke run launches the ZIP
// contents, never the builder's staging directory or an installed user copy.
import { strict as assert } from 'node:assert';
import { spawn } from 'node:child_process';
import { mkdtemp, open, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import asar from '@electron/asar';
import extract from 'extract-zip';
import { sha256 } from '../../scripts/electron-artifacts.mjs';

const { version } = JSON.parse(await readFile('client/version.json','utf8'));
const output = resolve('dist/electron-next');
const name = 'NekoNext-Electron-' + version + '-win-x64';
const expected = ['zip','exe'].map(ext => name + '.' + ext);
const lines = (await readFile(join(output,'SHA256SUMS.txt'),'utf8')).trimEnd().split(/\r?\n/);
assert.equal(lines.length, expected.length);
for (const [i, file] of expected.entries()) {
  const path = join(output,file);
  assert.equal(lines[i], (await sha256(path)) + '  ' + file);
  const handle = await open(path);
  try {
    const bytes = Buffer.alloc(2);
    await handle.read(bytes,0,2,0);
    assert.equal(bytes.toString(), i ? 'MZ' : 'PK');
  } finally { await handle.close(); }
}

async function inventory(dir, prefix = '') {
  const files = [];
  for (const item of await readdir(dir,{withFileTypes:true})) {
    const path = join(dir,item.name);
    if (item.isDirectory()) files.push(...await inventory(path, prefix + item.name + '/'));
    else {
      assert.ok(item.isFile(), 'unexpected link or special file');
      files.push([prefix + item.name, await sha256(path)]);
    }
  }
  return files.sort(([a],[b]) => a.localeCompare(b,'en'));
}

// Use the runner-owned path rather than the account TEMP alias. Node,
// Process.Path, CIM and GetTempPath may disagree on Windows short names.
const base = process.env.RUNNER_ENVIRONMENT === 'github-hosted' ? process.env.RUNNER_TEMP : tmpdir();
const scratch = await mkdtemp(join(base,'neko-zip-'));
try {
  await extract(join(output, expected[0]), {dir: scratch});
  const zip = await inventory(scratch);
  assert.deepEqual(zip, await inventory(join(output,'win-unpacked')));
  const names = zip.map(([file]) => file);
  assert.deepEqual(names.filter(file=>file.endsWith('.exe')), ['NekoNextElectron.exe']);
  assert.deepEqual(names.filter(file=>file.startsWith('resources/')).sort(), [
    'resources/app.asar','resources/koffi/LICENSE.txt','resources/koffi/index.cjs',
    'resources/koffi/src/static.cjs','resources/koffi/win32_x64/koffi.node',
  ]);
  assert.ok(!names.includes('neko-electron.install'));
  const archive = join(scratch, 'resources','app.asar');
  const contents = asar.listPackage(archive).map(file=>file.replaceAll('\\','/')).sort();
  assert.deepEqual(contents, [
    '/icon.ico','/icon.png','/main.cjs','/package.json','/preload.cjs',
    '/web','/web/app.css','/web/app.js','/web/index.html',
  ]);
  const meta = JSON.parse(asar.extractFile(archive,'package.json').toString('utf8'));
  assert.deepEqual([meta.name,meta.version,meta.main], ['neko-next',version,'main.cjs']);
  for (const file of contents.filter(path => !['/web','/package.json'].includes(path))) {
    assert.ok(asar.extractFile(archive,file.slice(1)).equals(await readFile(join('dist/next',file.slice(1)))),file);
  }
  console.log(`Verified both digests and ${names.length} ZIP files, including the Electron ${version} application and Windows binding.`);
  if (process.argv.includes('--smoke')) {
    assert.equal(process.platform,'win32','use a Windows host for ZIP smoke');
    const args = ['tests/next/smoke.mjs','--packaged'];
    if (process.argv.includes('--residency')) args.push('--residency');
    const jobs = [args];
    if (process.argv.includes('--scale')) jobs.push(['tests/next/electron-scale.mjs']);
    for (const job of jobs) {
      const child = spawn(process.execPath,job,{stdio:'inherit',env:{...process.env, NEKO_SMOKE_ZIP:scratch}});
      await new Promise((resolve, reject) => {
        child.once('error',reject);
        child.once('exit',(code,signal) => code===0 ? resolve() : reject(Error(job[0] + ' failed: ' + (signal ?? code))));
      });
    }
  }
} finally {
  await rm(scratch,{force:true,recursive:true,maxRetries:10,retryDelay:300});
}
