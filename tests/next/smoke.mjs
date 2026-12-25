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
const residency = process.argv.includes('--residency');
if (residency) assert.ok(packaged && !process.argv.includes('--quick') && process.env.NEKO_SMOKE_ZIP);
const executablePath = process.platform === 'win32'
  ? resolve(process.env.NEKO_SMOKE_ZIP ?? 'dist/electron-next/win-unpacked','NekoNextElectron.exe')
  : resolve('dist/electron-linux/linux-unpacked/neko-next');
let current;
const errors = [], requests = [], presence = [], answers = ['success','drop','success'];
const service = await startServer({scenarios:answers, onRequest(req) {
  requests.push(req.route);
  if (req.route === '/api/v2/status/report') {
    presence.push(req.data.status);
    if (req.image || req.data.appName !== '隐身模式' || req.data.packageName !== '') errors.push('unexpected sensitive data');
  }
}});
const profile = () => readFile(join(home,'profile.v1.json'),'utf8');
const command = (w,c) => w.evaluate(cmd => window.neko.request(cmd),c);
const click = (w,id) => w.locator('#' + id).click();
const panel = (w,id) => w.waitForSelector('[data-page="' + id + '"]');
const stage = (w,name) => w.waitForSelector('#scene[data-stage="' + name + '"]');
async function shown(w) {
  // The renderer may paint before ready-to-show and may report a visible
  // document while hidden. Check the native window associated with this page.
  const owner = await current.browserWindow(w);
  try {
    const deadline = Date.now() + 6000;
    while (!await owner.evaluate(win => !win.isDestroyed() && win.isVisible() && !win.isMinimized() &&
      !win.webContents.isDestroyed() && !win.webContents.isLoadingMainFrame())) {
      assert.ok(Date.now() < deadline,'native window did not become visible');
      await wait(25);
    }
    await w.waitForFunction(() => document.readyState === 'complete' && document.visibilityState === 'visible',
      null,{polling:50});
  } finally { await owner.dispose(); }
}
const ready = async w => {
  w.setDefaultTimeout(6000);
  w.on('pageerror',e=>errors.push(e.name));
  w.on('console',m=>{if(m.type()==='error') errors.push('renderer error');});
  await w.waitForSelector('#title');
  await shown(w);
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
// Exercise the real Electron objects in this instance only. These synthetic
// events do not certify Windows Explorer, the overflow area or mouse hit testing.
async function trayAction(app, action) {
  await app.evaluate(({BrowserWindow}, action) => {
    if (BrowserWindow.getAllWindows().some(win => win.isVisible())) throw new Error('window no longer hidden');
    const { tray, menu } = globalThis.installedTray ?? {};
    if (!tray || tray.isDestroyed() || !menu) throw new Error('tray or menu unavailable');
    if (action === 'click') {
      if (!tray.emit('click', {})) throw new Error('tray click not handled');
      return;
    }
    const items = menu.items.filter(item => item.label === action);
    if (items.length !== 1 || !items[0].visible || !items[0].enabled) throw new Error('tray action unavailable');
    items[0].click({}, null, null);
  }, action);
}
async function hideAndRestore(app,w,release = false,whileHidden,viaTray) {
  if (viaTray) {
    const window = await app.browserWindow(w);
    try { await window.evaluate(win => win.close()); }
    finally { await window.dispose(); }
  } else await w.keyboard.press('Control+w');
  const limit = Date.now() + 3000;
  while (await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows().some(x=>x.isVisible()))) {
    assert.ok(Date.now() < limit, 'native window stayed open');
    await wait(25);
  }
  // Chromium in an automated session can still call a hidden page visible.
  await w.waitForFunction(() => !document.getElementById('secret'), null, {polling:60});
  if (whileHidden) await whileHidden();
  if (release) {
    await w.waitForEvent('close',{timeout:28000});
    assert.equal(await app.evaluate(({BrowserWindow}) => BrowserWindow.getAllWindows().length),0);
    if (residency) {
      const {measureResidency} = await import('./residency.mjs');
      await measureResidency(app, service);
    }
  }
  const open = () => viaTray ? trayAction(app,viaTray) : app.evaluate(({app}) => { app.emit('second-instance'); });
  if (release) {
    [w] = await Promise.all([app.waitForEvent('window',{timeout:9000}),open()]);
    await ready(w);
  } else { await open(); await shown(w); }
  return w;
}

// Exercise the real, isolated preload and main process, deliberately stopping
// between the two IPC calls that the normal Pair form performs in sequence.
async function pairingBoundaries(app,w) {
  await panel(w,'home');
  await shown(w);
  const before = await profile();
  const read = async () => (await command(w,{kind:'read'})).state;
  const verify = context => command(w,{kind:'pair',context,endpoint:service.origin,
    method:'key',user:'',secret:service.key,remember:false});
  const accept = context => command(w,{kind:'acceptPair',context});
  const initial = await read();
  const pending = await verify(initial.context);
  if (pending.issue) {
    const blocked = await app.evaluate(({powerMonitor}) => powerMonitor.getSystemIdleState(300) === 'locked');
    assert.fail('Visible pairing was rejected (' + pending.issue + ', desktop locked=' + blocked + ')');
  }
  assert.equal(pending.state.context,initial.context);
  assert.equal(pending.state.connecting,true);
  assert.equal(pending.state.paired,false);
  assert.equal(pending.state.endpoint,initial.endpoint);
  assert.equal(await profile(),before);
  const count = requests.length;
  await hideAndRestore(app,w,false,async () => {
    const hidden = await read();
    assert.ok(hidden.context > initial.context);
    assert.equal(hidden.connecting,false);
    assert.equal((await accept(initial.context)).issue,'stale');
    assert.equal((await accept(hidden.context)).issue,'busy');
    assert.equal((await verify(hidden.context)).issue,'cancelled');
    assert.equal(requests.length,count);
  });
  assert.equal((await accept(initial.context)).issue,'stale');
  assert.equal((await read()).paired,false);

  // Synthetic power events affect only this Electron process, never the
  // workstation or the surrounding test runner's desktop session.
  for (const [pause,wake] of [['lock-screen','unlock-screen'],['suspend','resume']]) {
    const current = await read();
    await click(w,'primary-action');
    await panel(w,'pair');
    await w.fill('#secret','ephemeral-input');
    assert.equal((await verify(current.context)).issue,undefined);
    const total = requests.length;
    await app.evaluate(({powerMonitor},event) => { powerMonitor.emit(event); },pause);
    try {
      await w.waitForFunction(() => !document.getElementById('secret'));
      const locked = await read();
      assert.equal(locked.connecting || locked.paired,false);
      assert.equal((await accept(current.context)).issue,'stale');
      assert.equal((await verify(locked.context)).issue,'cancelled');
      assert.equal(requests.length,total);
    } finally {
      await app.evaluate(({powerMonitor},event) => { powerMonitor.emit(event); },wake);
    }
    await panel(w,'home');
    assert.equal((await accept(current.context)).issue,'stale');
  }
  assert.equal(service.counts.reports,0);
  assert.equal(await profile(),before);
}
// Replay requests recorded from a real open consent screen across each
// native boundary, including a same-renderer reopen inside the grace period.
async function grantBoundaries(app,w) {
  const read = async () => (await command(w,{kind:'read'})).state;
  const start = context => command(w,{kind:'start',context,minutes:15,
    scope:{title:false,screen:false,excluded:[]}});
  const initial = await read();
  const total = requests.length;
  const disk = await profile();
  await w.locator('label[for="basic"]').click();
  await hideAndRestore(app,w,false,async () => {
    const hidden = await read();
    assert.ok(hidden.context > initial.context);
    assert.equal((await start(hidden.context)).issue,'cancelled');
  });
  await panel(w,'home');
  assert.equal((await start(initial.context)).issue,'stale');
  for (const [pause,wake] of [['lock-screen','unlock-screen'],['suspend','resume']]) {
    await click(w,'primary-action');
    await panel(w,'scope');
    assert.equal(await w.locator('#basic').isChecked(),false);
    await w.locator('label[for="basic"]').click();
    const prior = await read();
    await app.evaluate(({powerMonitor},event) => { powerMonitor.emit(event); },pause);
    try {
      await panel(w,'home');
      assert.equal((await start((await read()).context)).issue,'cancelled');
    } finally {
      await app.evaluate(({powerMonitor},event) => { powerMonitor.emit(event); },wake);
    }
    assert.equal((await start(prior.context)).issue,'stale');
    assert.equal((await read()).stage,'ready');
  }
  assert.equal(requests.length,total);
  assert.equal(await profile(),disk);
  await click(w,'primary-action');
  await panel(w,'scope');
  assert.equal(await w.locator('#basic').isChecked(),false);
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
  assert.equal(first.state.isolated,true);
  assert.equal(first.state.packageRoute, packaged ? 'zip' : 'development');
  assert.equal(await w.evaluate(() => window.nekoView.openReleases()),false);
  assert.equal(await w.evaluate(() => window.nekoView.checkPackage()),'cancelled');
  assert.equal((await command(w,{kind:'checkUpdate'})).issue,'unavailable');
  assert.equal(first.state.device,'Fixture');
  assert.equal(first.state.legacy,'available');
  assert.ok(first.state.samples.at(-1).used > 0);
  assert.equal(requests.length,0);
  assert.equal((await command(w,{kind:'read',src:'untrusted'})).issue,'invalid');
  assert.equal(await w.evaluate(() => window.open('about:blank') === null),true);
  await click(w,'resolve');
  assert.equal(await w.locator('#apply').count(),0);
  await click(w,'review-import');
  await panel(w,'migration');
  assert.match(await w.innerText('table'),/30 秒/);
  await w.locator('summary').click();
  assert.deepEqual(await w.locator('.added-rules bdi').allTextContents(),['Notes.exe','私人笔记.exe']);
  assert.ok(!JSON.stringify((await command(w,{kind:'read'})).state).includes('Notes.exe'));
  await writeFile(old + '.bak', JSON.stringify({themeMode:'light', privacyRules:['OnlyInBackup.exe']}));
  await writeFile(old,'{');
  await click(w,'apply');
  await panel(w,'import');
  assert.match(await w.innerText('#message'),/重新核对/);
  assert.equal(requests.length,0);
  assert.deepEqual((await command(w,{kind:'read'})).state.scope.excluded,[]);
  await click(w,'review-import');
  await panel(w,'migration');
  assert.ok(await w.isDisabled('#apply'));
  assert.match(await w.innerText('.warning'),/备份/);
  await writeFile(old,previous);
  await click(w,'review-import');
  await w.waitForFunction(()=>document.querySelector('h2.question')?.textContent === '旧版主设置');
  assert.equal(await w.locator('#confirm-source').count(),0);
  await click(w,'apply');
  await stage(w,'local');
  const imported = (await command(w,{kind:'read'})).state;
  assert.equal(imported.prefs.theme,'dark');
  assert.equal(imported.scope.title || imported.scope.screen || imported.paired || imported.startup,false);
  assert.equal(imported.scope.excluded.length,2);
  assert.ok(!JSON.stringify(imported).includes('synthetic-old'));
  await click(w,'secondary');
  await panel(w,'simulate');
  await w.locator('[data-value="notes"]').click();
  await w.waitForFunction(() => document.getElementById('verdict').textContent.includes('截图已排除'));
  for (const name of ['Notes\u200b.exe','\ufeffPrivate.exe','F\u202eiles.exe']) {
    await w.fill('#app-rule',name);
    await w.press('#app-rule','Enter');
    assert.match(await w.locator('#message').innerText(),/隐藏字符/);
    assert.equal(await w.locator('#rules li').count(),2);
    assert.equal(await w.inputValue('#app-rule'), name);
    await click(w,'finish-trial');
    assert.match(await w.locator('#message').innerText(),/清空输入/);
  }
  await w.fill('#app-rule','Private.exe');
  await w.press('#app-rule','Enter');
  await click(w,'finish-trial');
  assert.equal((await command(w,{kind:'read'})).state.scope.excluded.length,3);
  assert.equal(requests.length,0);
  console.log('Local sampling, filtered IPC, read-only import and offline privacy preview passed');

  await click(w,'primary-action');
  assert.equal(await w.inputValue('#endpoint'),'','never prefill a live site in the lab');
  await w.fill('#secret','ephemeral-input');
  await w.fill('#endpoint','https://service.invalid');
  assert.equal(await w.inputValue('#secret'),'','a key cannot move to a new service');
  await click(w,'connect');
  assert.match(await w.locator('#message').innerText(),/隔离试用/);
  const context = (await command(w,{kind:'read'})).state.context;
  assert.equal((await command(w,{kind:'pair',context,endpoint:'https://service.invalid',
    user:'',method:'key',secret:'ephemeral-input',remember:false})).issue,'invalid');
  await w.fill('#endpoint','http://example.com');
  await click(w,'connect');
  assert.equal(await w.locator('#endpoint').getAttribute('aria-invalid'),'true');
  await w.fill('#secret','synthetic-key');
  await w.fill('#endpoint',service.origin);
  await click(w,'connect');
  assert.equal(await w.inputValue('#secret'),'');
  await click(w,'by-login');
  await w.fill('#user','fixture');
  await w.fill('#secret','synthetic');
  await w.fill('#user','other');
  await click(w,'connect');
  assert.equal(await w.inputValue('#secret'),'');
  assert.equal(requests.length,0);
  w = await hideAndRestore(app,w);
  await panel(w,'home');
  await click(w,'primary-action');
  assert.equal(await w.inputValue('#secret'),'');
  await w.keyboard.press('Escape');
  await pairingBoundaries(app,w);
  console.log('Two-stage pairing, native hide, synthetic lock/suspend and stale IPC rejection passed');
  await pair(w,false);
  await grantBoundaries(app,w);
  console.log('Delayed consent requests rejected before and after a rapid reopen, screen lock and suspend');
  assert.equal(service.counts.reports,0);
  await w.keyboard.press('Control+Enter');
  assert.equal(service.counts.reports,0);
  // Observe actual tray bitmaps. A retry must not make an active grant
  // appear paused, and individual reports should not repaint the tray.
  await app.evaluate(({Tray}) => {
    globalThis.trayFrames = [];
    globalThis.menus = {shown:[],replaced:[]};
    const seen = new Map();
    const setMenu = Tray.prototype.setContextMenu;
    Tray.prototype.setContextMenu = function(menu) {
      const result = setMenu.call(this,menu);
      globalThis.installedTray = {tray:this, menu};
      if (menu) {
        const labels = menu.items.map(item=>item.label);
        globalThis.menus.shown.push(labels);
        if (seen.has(labels[0]) && seen.get(labels[0]) !== menu) globalThis.menus.replaced.push(labels[0]);
        seen.set(labels[0],menu);
      }
      return result;
    };
    const update = Tray.prototype.setImage;
    Tray.prototype.setImage = function(image) {
      globalThis.trayFrames.push({pixels:image.toDataURL(), scales:image.getScaleFactors()});
      return update.call(this,image);
    };
  });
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
  const frames = await app.evaluate(() => globalThis.trayFrames);
  assert.equal(frames.length,3,'start, pause, start again');
  assert.notEqual(frames[0].pixels,frames[1].pixels);
  assert.deepEqual(frames[0],frames[2]);
  for (const frame of frames) assert.deepEqual(frame.scales,[1,1.25,1.5,1.75,2,2.5,3,4]);
  const menus = await app.evaluate(() => globalThis.menus);
  assert.deepEqual(menus.replaced,[],'the same tray status should reuse its menu');
  assert.ok(menus.shown.filter(([title])=>title.startsWith('分享中')).length>=2);
  assert.ok(menus.shown.some(([title])=>title.startsWith('连接中断')));
  assert.ok(menus.shown.some(([title])=>title==='分享已暂停'));
  for (const [title,...actions] of menus.shown) {
    assert.equal(actions.includes('暂停分享'),title!=='分享已暂停',title);
  }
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
  await hideAndRestore(app,w,false,async () => {
    assert.equal((await command(w,{kind:'read'})).state.stage,'confirmed');
    const before = requests.length;
    await trayAction(app,'暂停分享');
    const {state} = await command(w,{kind:'read'});
    assert.equal(state.stage,'paused');
    assert.equal(state.nextAt,null);
    assert.ok(await app.evaluate(() => {
      const {items} = globalThis.installedTray.menu;
      return items[0].label === '分享已暂停' && !items.some(item => item.label === '暂停分享');
    }));
    assert.equal(state.prefs.interval,5);
    await wait(state.prefs.interval * 1000 + 500);
    assert.equal(requests.length,before,'the next report must stay cancelled while hidden');
  },'打开 Neko');
  await stage(w,'paused');
  assert.equal(service.counts.exits,0);
  console.log('Native close, hidden tray Pause and Open menu callbacks passed');
  await click(w,'primary-action');
  await panel(w,'scope');
  assert.equal(await w.locator('#basic').isChecked(),false);
  await begin(w);
  await stage(w,'confirmed');
  const memory = await command(w,{kind:'read'});
  assert.equal(memory.state.saved,false);
  assert.equal(memory.state.prefs.interval,5);
  const file = await profile();
  for (const value of [service.key,'ephemeral-input','synthetic','test-refresh','test-access','legacy.example']) {
    assert.equal(file.includes(value) || JSON.stringify(memory).includes(value),false);
  }
  assert.equal(JSON.parse(file).protectedKey,null);
  assert.equal(await readFile(old,'utf8'),previous);
  assert.equal((await command(w,{kind:'startup',enabled:true})).issue,'unavailable');
  await w.keyboard.press('Control+,');
  const release = !process.argv.includes('--quick');
  const beforeRelease = service.counts.confirmed;
  w = await hideAndRestore(app,w,release,undefined,'click');
  await panel(w,'preferences');
  if (release) {
    assert.ok(service.counts.confirmed >= beforeRelease + 3,'background reporting survives a released renderer');
    // A scheduled 5 s report may coincide with reopening. Take the first
    // confirmed snapshot, including its receipt, rather than a racing read.
    const confirmed = await w.waitForFunction(async () => {
      const {state} = await window.neko.request({kind:'read'});
      return state.stage === 'confirmed' && state.receipts[0]?.outcome === 'confirmed' && state;
    }, null, {polling:100, timeout:6000});
    const reopened = await confirmed.jsonValue();
    await confirmed.dispose();
    assert.ok(reopened.samples.length >= memory.state.samples.length + 3);
    assert.equal(reopened.stage,'confirmed');
    assert.ok(reopened.lastAck > memory.state.lastAck);
  }
  await quit(app,w);
  assert.equal(service.counts.exits,1);
  console.log('Login exchange, forget, serialization boundaries, Electron tray click binding and intentional exit passed');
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

  // This emits one local BrowserWindow event. It never requests a system
  // logoff and cannot address any process outside this isolated instance.
  const session = await launch(['--background']);
  await session.evaluate(async ({app}) => app.whenReady());
  const recalled = session.waitForEvent('window');
  await session.evaluate(({app}) => { app.emit('second-instance'); });
  w = await recalled;
  await ready(w);
  await pair(w,false);
  // Substitute the input-idle reading only in this final disposable process.
  // Its independent power events must override a zero-second idle reading.
  await session.evaluate(({powerMonitor}) => {
    Object.defineProperty(powerMonitor, 'getSystemIdleTime', {value: () => 0, configurable: true});
  });
  await begin(w);
  await stage(w,'confirmed');
  assert.equal(presence.at(-1),'online');
  for (const [event,idle,target] of [['lock-screen',0,'away'],['unlock-screen',299,'online'],[null,300,'away']]) {
    const n = presence.length;
    await session.evaluate(({powerMonitor},[name,seconds]) => {
      Object.defineProperty(powerMonitor, 'getSystemIdleTime', {value: () => seconds, configurable: true});
      if (name) powerMonitor.emit(name);
    },[event,idle]);
    const until = Date.now() + 13000;
    while (presence.length === n && Date.now() < until) await wait(40);
    assert.ok(presence.length > n);
    assert.equal(presence[n],target);
    await stage(w,'confirmed');
  }
  console.log('Lock takes effect on the next report, with idle checks at 299 and 300 seconds');
  const stopped = session.waitForEvent('close',{timeout:9000});
  await session.evaluate(({BrowserWindow}) => {
    const owners = BrowserWindow.getAllWindows().filter(win => win.isVisible());
    if (owners.length !== 1) throw new Error('expected the recalled window only');
    setImmediate(() => owners[0].emit('session-end'));
  });
  await stopped;
  current = undefined;
  assert.equal(service.counts.exits,1);
  assert.deepEqual(errors,[]);
  console.log('Session end on a recalled sharing window exits without lifecycle traffic');

  // Exercise partial tray failures without touching the OS notification
  // area or adding an exception path to production code.
  for (const broken of ['setToolTip', 'setContextMenu', 'setImage']) {
    const isolated = await launch();
    w = await isolated.firstWindow();
    await ready(w);
    await pair(w,false);
    await begin(w);
    await stage(w,'confirmed');
    const sent = service.counts.reports;
    await w.keyboard.press('Control+w');
    const limit = Date.now() + 3000;
    while (await isolated.evaluate(({BrowserWindow}) => BrowserWindow.getAllWindows().some(v => v.isVisible()))) {
      assert.ok(Date.now() < limit, 'tray test needs a hidden window');
      await wait(25);
    }
    await isolated.evaluate(({Tray},fail) => {
      globalThis.attempted = [];
      for (const name of ['setToolTip','setContextMenu','setImage']) {
        const original = Tray.prototype[name];
        Tray.prototype[name] = function (...args) {
          globalThis.attempted.push(name);
          if (name === fail) throw new Error('disposable tray offline');
          return original.apply(this,args);
        };
      }
    }, broken);
    if (broken === 'setImage') await command(w,{kind:'pause'});
    await w.waitForSelector('#scene[data-stage="paused"]',{timeout:12000});
    await shown(w);
    assert.deepEqual(await isolated.evaluate(() => globalThis.attempted),
      broken === 'setImage' ? ['setImage','setToolTip','setContextMenu'] : ['setToolTip','setContextMenu']);
    assert.equal((await command(w,{kind:'read'})).state.trayUnavailable,true);
    assert.equal(await w.locator('#hide').getAttribute('aria-label'),'最小化 (Esc)');
    assert.match(await w.innerText('#message'),/系统托盘不可用/);
    assert.equal(service.counts.reports,sent);
    const stopped = isolated.waitForEvent('close',{timeout:9000});
    await isolated.evaluate(({BrowserWindow}) => {
      const [owner] = BrowserWindow.getAllWindows();
      setImmediate(() => owner.close());
    });
    await stopped;
    current = undefined;
    assert.equal(service.counts.exits,1);
    assert.deepEqual(errors,[]);
  }
  console.log('Tray image, tooltip and menu failures recover a paused window without an orphan');

  // An external restore cannot leave the prior credentials or exclusions in
  // charge. Use the next report deadline, not a separate filesystem watcher.
  const restored = await launch();
  w = await restored.firstWindow();
  await ready(w);
  await pair(w,false);
  await begin(w);
  await stage(w,'confirmed');
  const delivered = requests.length;
  const replacement = JSON.stringify({...JSON.parse(await profile()), excluded:['Restored.exe'], protectedKey:null});
  await writeFile(join(home,'profile.v1.json'),replacement);
  await w.waitForSelector('#scene[data-stage="paused"]',{timeout:12000});
  const blocked = (await command(w,{kind:'read'})).state;
  assert.ok(blocked.storageBlocked && blocked.storageWarning);
  assert.equal(await w.innerText('#title'),'设置读取受阻');
  await click(w,'primary-action');
  await panel(w,'preferences');
  assert.match(await w.innerText('#content'), /同步软件/);
  await quit(restored,w);
  assert.equal(requests.length,delivered,'no more auth, report or lifecycle');
  assert.equal(await profile(),replacement);
  assert.deepEqual(errors,[]);
  console.log('An externally restored profile stops the next attempt and is preserved across exit');
} finally {
  if (current) {
    const proc = current.process();
    // Playwright may return the launching shell on Windows. Ask the
    // application to close first so a failing test cannot strand the client.
    await Promise.race([current.close().catch(() => {}),wait(3000)]);
    if (proc.exitCode === null && proc.signalCode == null) {
      const exit = once(proc,'exit');
      proc.kill();
      await Promise.race([exit,wait(1500)]);
    }
  }
  await service.close();
  await rm(home,{recursive:true,force:true,maxRetries:5,retryDelay:300});
}
