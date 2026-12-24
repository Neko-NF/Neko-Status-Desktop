import { _electron } from 'playwright-core';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import { setTimeout as wait } from 'node:timers/promises';
import { startServer } from './server.mjs';

const home = await mkdtemp(join(tmpdir(),'neko-next-test-'));
const env = {...process.env,NEKO_NEXT_HOME:home};
delete env.ELECTRON_RUN_AS_NODE;
const packaged = process.argv.includes('--packaged');
const executablePath = process.platform === 'win32'
  ? resolve('dist/electron-next/win-unpacked/NekoNextElectron.exe')
  : resolve('dist/electron-linux/linux-unpacked/neko-next');
let current;
const errors = [], requests = [], answers = ['success','drop','success'];
const service = await startServer({scenarios:answers, onRequest(req) {
  requests.push(req.route);
  if (req.route === '/api/v2/status/report') {
    if (req.image || req.data.appName !== '隐身模式' || req.data.packageName !== '') errors.push('unexpected sensitive data');
  }
}});
const profile = () => readFile(join(home,'profile.v1.json'),'utf8');
const command = (w,c) => w.evaluate(cmd => window.neko.request(cmd),c);
const click = (w,id) => w.locator('#' + id).click();
const panel = (w,id) => w.waitForSelector('[data-page="' + id + '"]');
const stage = (w,name) => w.waitForSelector('#scene[data-stage="' + name + '"]');
const ready = async w => {
  w.setDefaultTimeout(6000);
  w.on('pageerror',e=>errors.push(e.name));
  w.on('console',m=>{if(m.type()==='error') errors.push('renderer error');});
  await w.waitForSelector('#title');
};
async function launch(args = []) {
  const launchOptions = packaged ? {executablePath,args} : {args:[resolve('dist/next'),...args]};
  current = await _electron.launch({...launchOptions,env,timeout:20000});
  return current;
}
async function quit(app,w) {
  const stopped = app.waitForEvent('close',{timeout:9000});
  // Shutdown can close the renderer between keydown and keyup. Require the
  // actual process close and exact lifecycle count in either case.
  try { await w.keyboard.press('Control+q'); }
  catch (error) { if (!/Target page, context or browser has been closed/.test(error.message)) throw error; }
  await stopped;
  current = undefined;
}
async function hideAndRestore(app,w,release = false) {
  await w.keyboard.press('Control+w');
  const limit = Date.now() + 3000;
  while (await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows().some(x=>x.isVisible()))) {
    assert.ok(Date.now() < limit, 'native window stayed open');
    await wait(25);
  }
  // Chromium in an automated session can still call a hidden page visible.
  await w.waitForFunction(() => !document.getElementById('secret'), null, {polling:60});
  if (release) {
    await w.waitForEvent('close',{timeout:28000});
    assert.equal(await app.evaluate(({BrowserWindow}) => BrowserWindow.getAllWindows().length),0);
  }
  const onOpen = release ? app.waitForEvent('window') : null;
  await app.evaluate(({app}) => {app.emit('second-instance');});
  if (release) { w = await onOpen; await ready(w); }
  await w.waitForFunction(() => !document.hidden);
  return w;
}
async function pair(w,login) {
  await w.keyboard.press('Control+Enter');
  await panel(w,'pair');
  await w.fill('#endpoint',service.origin);
  if (login) {
    await click(w,'by-login');
    assert.equal(await w.inputValue('#endpoint'),service.origin);
    await w.fill('#user','fixture');
  }
  await w.fill('#secret',login ? 'synthetic' : service.key);
  await click(w,'connect');
  await panel(w,'scope');
  assert.equal(await w.locator('#start').isDisabled(),true);
  assert.equal(await w.locator('#allow-screen').isChecked(),false);
  assert.equal(await w.locator('#allow-title').isChecked(),false);
  assert.equal(await w.locator('#basic').isChecked(),false);
}
async function begin(w) {
  await w.locator('label[for="basic"]').click();
  await w.selectOption('#until','15');
  await click(w,'start');
  await panel(w,'home');
}

try {
  const previous = JSON.stringify(JSON.parse(await readFile('tests/next/profiles.json','utf8'))[0].legacy);
  await mkdir(join(home,'legacy'));
  const old = join(home,'legacy','neko-config.json');
  await writeFile(old,previous);
  const app = await launch();
  let w = await app.firstWindow();
  await ready(w);
  assert.deepEqual(await w.evaluate(()=>[typeof require,typeof process, Object.keys(window.neko).sort()]),
    ['undefined','undefined',['request','subscribe']]);
  const first = await command(w,{kind:'read'});
  assert.equal(first.state.stage,'local');
  assert.equal(first.state.windows,process.platform === 'win32','native adapter must load');
  assert.equal(first.state.device,'Fixture');
  assert.equal(first.state.legacy,'available');
  assert.ok(first.state.samples.at(-1).used > 0);
  assert.equal(requests.length,0);
  assert.equal((await command(w,{kind:'read',src:'untrusted'})).issue,'invalid');
  assert.equal(await w.evaluate(() => window.open('about:blank') === null),true);
  await click(w,'resolve');
  await click(w,'apply');
  await stage(w,'local');
  const imported = (await command(w,{kind:'read'})).state;
  assert.equal(imported.prefs.theme,'dark');
  assert.equal(imported.scope.title || imported.scope.screen || imported.paired || imported.startup,false);
  assert.equal(imported.scope.excluded.length,2);
  assert.ok(!JSON.stringify(imported).includes('synthetic-old'));
  await click(w,'secondary');
  await panel(w,'simulate');
  await w.locator('[data-value="private"]').click();
  await w.waitForFunction(() => document.getElementById('verdict').textContent.includes('截图已排除'));
  await w.fill('#app-rule','Private.exe');
  await w.press('#app-rule','Enter');
  await click(w,'finish-trial');
  assert.equal((await command(w,{kind:'read'})).state.scope.excluded.length,3);
  assert.equal(requests.length,0);
  console.log('Local sampling, filtered IPC, read-only import and offline privacy preview passed');

  await click(w,'primary-action');
  await w.fill('#secret','ephemeral-input');
  await w.fill('#endpoint','http://example.com');
  await click(w,'connect');
  assert.equal(await w.locator('#endpoint').getAttribute('aria-invalid'),'true');
  assert.equal(requests.length,0);
  w = await hideAndRestore(app,w);
  await panel(w,'home');
  await click(w,'primary-action');
  assert.equal(await w.inputValue('#secret'),'');
  await w.keyboard.press('Escape');
  await pair(w,false);
  assert.equal(service.counts.reports,0);
  await w.keyboard.press('Control+Enter');
  assert.equal(service.counts.reports,0);
  await begin(w);
  await stage(w,'confirmed');
  assert.equal(service.counts.confirmed,1);
  await click(w,'primary-action');
  await stage(w,'paused');
  assert.equal(service.counts.exits,0);
  await click(w,'primary-action');
  assert.ok(!await w.locator('#basic').isChecked());
  await begin(w);
  await stage(w,'waiting');
  assert.equal(await w.locator('#signal').textContent(),'本次结果未知');
  await click(w,'retry');
  await stage(w,'confirmed');
  assert.equal(service.counts.confirmed,2);
  assert.equal(service.counts.reports,3);
  assert.equal(service.counts.images,0);
  await click(w,'last');
  assert.equal(await w.locator('#full-rows li').count(),3);
  assert.ok((await w.locator('#full-rows').innerText()).includes('结果未知'));
  await click(w,'quick-pause');
  await w.keyboard.press('Escape');
  await stage(w,'paused');
  console.log('Input erasure, explicit grants, pause, lost acknowledgement and fresh retry passed');

  await w.keyboard.press('Control+,');
  await click(w,'theme-light');
  await w.waitForFunction(()=>document.documentElement.dataset.theme === 'light');
  await w.selectOption('#interval','5');
  await w.waitForFunction(async ()=>(await window.neko.request({kind:'read'})).state.prefs.interval === 5);
  await click(w,'forget');
  await click(w,'forget-now');
  await stage(w,'local');
  await pair(w,true);
  await begin(w);
  await stage(w,'confirmed');
  assert.deepEqual(requests.filter(path=>path.startsWith('/api/auth')),[
    '/api/auth/login','/api/auth/device-key','/api/auth/logout',
  ]);
  assert.equal(service.counts.confirmed,3);
  const memory = await command(w,{kind:'read'});
  assert.equal(memory.state.saved,false);
  const file = await profile();
  for (const value of [service.key,'ephemeral-input','synthetic','test-refresh','test-access','legacy.example']) {
    assert.equal(file.includes(value) || JSON.stringify(memory).includes(value),false);
  }
  assert.equal(JSON.parse(file).protectedKey,null);
  assert.equal(await readFile(old,'utf8'),previous);
  assert.equal((await command(w,{kind:'startup',enabled:true})).issue,'unavailable');
  await w.keyboard.press('Control+,');
  const release = !process.argv.includes('--quick');
  w = await hideAndRestore(app,w,release);
  await panel(w,'preferences');
  if (release) {
    assert.ok(service.counts.confirmed >= 6,'background reporting survives a released renderer');
    const reopened = (await command(w,{kind:'read'})).state;
    assert.ok(reopened.samples.length >= memory.state.samples.length + 3);
    assert.equal(reopened.stage,'confirmed');
  }
  await quit(app,w);
  assert.equal(service.counts.exits,1);
  console.log('Login exchange, forget, serialization boundaries, tray restoration and intentional exit passed');
  const previousCount = service.counts.reports;
  const relaunched = await launch(['--background']);
  await relaunched.evaluate(async ({app})=>app.whenReady());
  assert.equal(await relaunched.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows().length),0);
  const opened = relaunched.waitForEvent('window');
  await relaunched.evaluate(({app})=>{app.emit('second-instance');});
  w = await opened;
  await ready(w);
  await stage(w,'local');
  assert.equal((await command(w,{kind:'read'})).state.prefs.interval,5);
  assert.equal(service.counts.reports,previousCount);
  await quit(relaunched,w);
  assert.equal(service.counts.exits,1);
  assert.deepEqual(errors,[]);
  console.log('Background launch, settings restoration and no automatic sharing passed');
} finally {
  if (current) {
    const proc = current.process();
    if (proc.exitCode === null && proc.signalCode == null) {
      const exit = once(proc,'exit');
      proc.kill();
      await Promise.race([exit,wait(1500)]);
    }
  }
  await service.close();
  await rm(home,{recursive:true,force:true,maxRetries:5,retryDelay:300});
}
