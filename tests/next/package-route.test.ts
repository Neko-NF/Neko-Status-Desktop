import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { linkSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { packageRoute } from '../../client/host/update';

function install(t: TestContext) {
  const local = mkdtempSync(join(tmpdir(),'neko-package-'));
  t.after(() => rmSync(local,{recursive:true,force:true}));
  const folder = join(local,'Programs','Neko Next Electron');
  mkdirSync(folder,{recursive:true});
  const marker = join(folder,'neko-electron.install');
  return {local,folder,marker,binary:join(folder,'NekoNextElectron.exe')};
}

test('only the installed path with the exact setup marker proposes manual EXE updates', t => {
  const {local,folder,marker,binary} = install(t);
  writeFileSync(marker,'com.koirin.neko.next.electron/1');
  assert.equal(packageRoute(binary,local),'setup');
  assert.equal(packageRoute(join(folder,'Other.exe'),local),'uncertain');
  assert.equal(packageRoute(binary,undefined),'uncertain');
  assert.equal(packageRoute(binary,'.'),'uncertain');
  assert.equal(packageRoute(binary,join(local,'other')),'uncertain');
  assert.equal(packageRoute('NekoNextElectron.exe',local),'uncertain');
  assert.equal(packageRoute(join(local,'NekoNextElectron.exe'),local),'zip');
  linkSync(marker,join(local,'second-copy'));
  assert.equal(packageRoute(binary,local),'uncertain');
});

test('an unmarked portable directory may use ZIP, a copied install never does', t => {
  const { local, binary } = install(t);
  assert.equal(packageRoute(binary,undefined),'uncertain');
  assert.equal(packageRoute(binary,join(local,'alias')),'uncertain');
  const portable = join(local,'NekoNextElectron.exe');
  assert.equal(packageRoute(portable,undefined),'zip');
  writeFileSync(join(local,'neko-electron.install'),'com.koirin.neko.next.electron/1');
  assert.equal(packageRoute(portable,local),'uncertain');
  assert.equal(packageRoute(portable,undefined),'uncertain');
});

test('a missing, damaged or replaced setup marker does not direct a user to overwrite an installation', t => {
  const {local,marker,binary} = install(t);
  assert.equal(packageRoute(binary,local),'uncertain');
  for (const invalid of ['','com.koirin.neko.next.electron/2','com.koirin.neko.next.electron/1\n','x'.repeat(100000)]) {
    writeFileSync(marker,invalid);
    assert.equal(packageRoute(binary,local),'uncertain');
  }
  rmSync(marker);
  mkdirSync(marker);
  assert.equal(packageRoute(binary,local),'uncertain');
});
