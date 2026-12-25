// Run after building the real Electron entry. Use only a temporary profile
// and the loopback fixture. No OS display setting or renderer zoom is changed.
import { _electron } from 'playwright-core';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { promisify } from 'node:util';
import { startServer } from './server.mjs';

const win = process.platform === 'win32';
const hosted = process.env.GITHUB_ACTIONS === 'true' && process.env.RUNNER_ENVIRONMENT === 'github-hosted';
const base = resolve(hosted ? process.env.RUNNER_TEMP : tmpdir());
const zip = process.env.NEKO_SMOKE_ZIP && resolve(process.env.NEKO_SMOKE_ZIP);
if (win && (!hosted || process.arch !== 'x64' || (zip &&
    (dirname(zip) !== base || !/^neko-zip-[a-zA-Z0-9]{6}$/.test(basename(zip)))))) {
  throw new Error('Use the disposable Windows x64 package job.');
}
const executablePath = win ? resolve(zip || 'dist/electron-next/win-unpacked','NekoNextElectron.exe')
  : createRequire(import.meta.url)('electron');
const preserve = ('PATH SystemRoot SystemDrive windir OS PATHEXT ComSpec ProgramData ProgramFiles ProgramFiles(x86) ' +
  'USERPROFILE HOMEDRIVE HOMEPATH APPDATA LOCALAPPDATA USERNAME USERDOMAIN COMPUTERNAME NUMBER_OF_PROCESSORS ' +
  'DISPLAY XAUTHORITY LD_LIBRARY_PATH DBUS_SESSION_BUS_ADDRESS XDG_RUNTIME_DIR LANG').split(' ');
const host = Object.fromEntries(preserve.filter(k => process.env[k]).map(k => [k,process.env[k]]));
const results = [];
function check(value) { if (!value) throw new Error('Scale check failed'); }

async function measure(row) {
  const home = await mkdtemp(join(base,'neko-scale-'));
  const env = {...host, HOME:home, TEMP:home, TMP:home, TMPDIR:home, NEKO_NEXT_HOME:home};
  const args = [...(win ? [] : [resolve('dist/next')]), '--force-device-scale-factor=' + row.scale,
    '--user-data-dir=' + join(home,'runtime'), '--disable-background-networking', '--disable-component-update'];
  let service, client, page, failed = false;
  const key = k => page.keyboard.press(k);
  const view = name => page.waitForSelector('[data-page="' + name + '"]');
  const tab = async id => {
    for (let n=0; n<16; n++) {
      if (await page.evaluate(target => document.activeElement.id === target,id)) return;
      await key('Tab');
    }
    throw new Error('Keyboard target unreachable');
  };
  // Check viewport, clipping by the scrolling pane and actual hit testing.
  async function visible(...targets) {
    await page.waitForFunction(selectors => {
      const pane = document.querySelector('#content'), root = document.documentElement;
      if (!pane || root.scrollWidth > innerWidth + 1 || root.scrollHeight > innerHeight + 1 ||
          pane.scrollWidth > pane.clientWidth + 1) return false;
      return selectors.every(selector => {
        const el = document.querySelector(selector);
        if (!el || !el.checkVisibility({checkOpacity:true, checkVisibilityCSS:true})) return false;
        const r = el.getBoundingClientRect(), clip = pane.contains(el) ? pane.getBoundingClientRect() : null;
        const top = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
        const fits = box => box.left >= -1 && box.right <= innerWidth + 1 &&
          box.top >= (clip?.top ?? 0) - 1 && box.bottom <= (clip?.bottom ?? innerHeight) + 1;
        if (!(r.width > 0 && r.height > 0 && fits(r) && (el.contains(top) || el.closest('label')?.contains(top)))) return false;
        const style = getComputedStyle(el);
        if (style.overflowX !== 'visible' && el.scrollWidth > el.clientWidth + 1) return false;
        if (el.matches('input,select')) return true;
        // CJK glyphs can exceed their line box at fractional scale. Check
        // their actual bounds against the scrollport, not the line height.
        const ink = document.createRange();
        ink.selectNodeContents(el);
        const box = ink.getBoundingClientRect();
        return !box.width || fits(box);
      });
    },targets,{timeout:5000});
  }
  async function reach(edge) {
    // Sending Home while End is still animating can drop the second key.
    const done = await page.evaluateHandle(() => ({ended:new Promise(resolve => {
      const timer = setTimeout(() => resolve(false),3000);
      document.getElementById('content').addEventListener('scrollend',() => {
        clearTimeout(timer); resolve(true);
      },{once:true});
    })}));
    try { await key(edge); check(await done.evaluate(x => x.ended)); }
    finally { await done.dispose(); }
  }
  async function scroll(section, ...bottom) {
    const span = await page.evaluate(() => {
      const el = document.getElementById('content');
      return el.scrollHeight - el.clientHeight;
    });
    row.scroll[section] = span;
    if (span > 1) {
      await tab('content'); await reach('End');
    }
    await visible(...bottom);
    if (span > 1) {
      // At 125%, scrollHeight and clientHeight round independently while
      // scrollTop can be fractional. Validate the keyboard position and hit
      // targets first. A request for the native limit must not move the pane.
      row.stage = section + '-end';
      check(await page.evaluate(() => {
        const el = document.getElementById('content');
        const keyboard = el.scrollTop;
        el.scrollTo({top:el.scrollHeight,behavior:'instant'});
        return keyboard > 0 && keyboard === el.scrollTop;
      }));
      row.stage = section + '-home';
      await reach('Home');
      check(await page.evaluate(() => document.getElementById('content').scrollTop === 0));
    }
  }
  async function shown(visible) {
    const deadline = Date.now()+6000;
    while (!await client.evaluate(({BrowserWindow},show) => {
      const windows = BrowserWindow.getAllWindows(), w = windows[0];
      return windows.length === 1 && !w.isMinimized() && w.isVisible() === show && !w.webContents.isLoadingMainFrame();
    },visible)) {
      check(Date.now()<deadline); await wait(30);
    }
  }
  async function geometry(which) {
    await view('home');
    await shown(true);
    await page.waitForFunction(() => !document.hidden && innerWidth <= 400 && innerHeight <= 450, null, {polling:50});
    const frame = await client.evaluate(({BrowserWindow,screen}) => {
      const w = BrowserWindow.getAllWindows()[0], box = w.getBounds(), content = w.getContentBounds();
      const display = screen.getDisplayMatching(box), size = r => [r.width,r.height];
      return { area:size(display.workArea), displayScale:display.scaleFactor, outer:size(box), client:size(content),
        visible:w.isVisible() && !w.isMinimized(), zoom:w.webContents.getZoomFactor() };
    });
    const {dpr,css} = await page.evaluate(() => ({dpr:devicePixelRatio,css:[innerWidth,innerHeight]}));
    row[which] = {...frame,dpr,css};
    check(frame.visible && frame.zoom === 1 && Math.abs(dpr-row.scale) < .01);
    check(css.every((value,i) => value > 0 && Math.abs(value-frame.client[i]) <= 2 && value <= frame.outer[i] + 2));
  }

  try {
    service = await startServer({onRequest({route,data,image}) {
      if (route === '/api/v2/status/report') {
        if (image || data?.appName !== '隐身模式' || data.packageName !== '' || data.deviceFingerprint !== '') failed = true;
      } else if (!['/api/device/validate','/api/v2/status/lifecycle'].includes(route)) failed = true;
    }});
    row.stage = 'launch';
    client = await _electron.launch({...(win ? {executablePath} : {}),args,env,cwd:home,timeout:20000});
    client.context().setDefaultTimeout(7000);
    client.context().on('weberror',() => { failed=true; });
    page = await client.firstWindow({timeout:10000});
    await view('home');
    await shown(true);
    row.stage = 'isolation';
    check(await page.evaluate(async windows => {
      const {state:s} = await window.neko.request({kind:'read'});
      return s.isolated && !s.paired && !s.trayUnavailable && s.device === 'Fixture' && s.windows === windows;
    },win));
    row.stage = 'native-size';
    await client.evaluate(({BrowserWindow,screen}) => {
      const w = BrowserWindow.getAllWindows()[0], area = screen.getDisplayMatching(w.getBounds()).workArea;
      const [width,height] = w.getMinimumSize();
      w.setBounds({width,height,x:area.x+Math.floor((area.width-width)/2),y:area.y+Math.floor((area.height-height)/2)});
    });
    await geometry('initial');
    await visible('#primary-action','#secondary','#hide','#title');
    row.stage = 'pair-scroll';
    await key('Control+Enter'); await view('pair');
    await scroll('pair','.trust','#connect','#cancel-pair');
    row.stage = 'pair-keyboard';
    await tab('endpoint'); await visible('#endpoint'); await page.keyboard.type(service.origin);
    await key('Enter');
    check(await page.evaluate(() => document.activeElement.id === 'secret'));
    await visible('#secret','#pair-target','#connect');
    check(await page.locator('#pair-target').textContent() === service.origin);
    await page.keyboard.type(service.key); await tab('connect'); await key('Enter');
    row.stage = 'scope-scroll';
    await view('scope');
    check(await page.locator('#start').isDisabled() && service.counts.reports === 0);
    await scroll('scope','#until','#grant-summary','#start','#cancel');
    row.stage = 'grant';
    await tab('basic'); await visible('label[for="basic"] .indicator','label[for="basic"] b');
    await key('Space'); await tab('start');
    await visible('#start','#grant-summary');
    check(await page.locator('#grant-summary').textContent() === '仅设备状态 · 至暂停或退出');
    check(!await page.isChecked('#allow-title') && !await page.isChecked('#allow-screen') && !service.counts.reports);
    await key('Enter');
    row.stage = 'confirmed';
    await page.waitForSelector('#scene[data-stage="confirmed"]');
    await scroll('home','#destination','#line-base','#line-screen','#line-title','#last','#primary-action');
    row.stage = 'tray';
    await key('Control+w');
    await shown(false);
    row.released = row.scale === 2;
    if (row.released) {
      row.stage = 'release';
      const start = performance.now();
      await page.waitForEvent('close',{timeout:28000});
      row.releaseMs = Math.round(performance.now() - start);
      check(await client.evaluate(({BrowserWindow}) => !BrowserWindow.getAllWindows().length));
    }
    row.stage = 'second-instance';
    const [opened] = await Promise.all([row.released ? client.waitForEvent('window',{timeout:15000}) : page,
      promisify(execFile)(executablePath,win ? args : ['--no-sandbox',...args],{env,cwd:home,timeout:12000})]);
    page = opened;
    await geometry('restored');
    check(row.initial.css.every((x,i)=>Math.abs(x-row.restored.css[i])<=2));
    await page.waitForSelector('#scene[data-stage="confirmed"]');
    await visible('#primary-action','#last','#hide');
    row.stage = 'stop';
    await key('Control+.');
    await page.waitForSelector('#scene[data-stage="paused"]');
    row.confirmed = service.counts.confirmed;
    check(row.confirmed > 0 && !service.counts.images && !failed);
    row.stage = 'cleanup';
  } finally {
    try { await client?.close(); }
    finally {
      await service?.close();
      await rm(home,{recursive:true,force:true,maxRetries:8,retryDelay:250});
    }
  }
  row.stage = 'passed';
}

for (const scale of [1,1.25,1.5,2]) {
  const row = {scale,stage:'setup',scroll:{}};
  results.push(row);
  try { await measure(row); }
  catch (error) {
    row.failure = error.name === 'TimeoutError' ? 'timeout' : error.message === 'Scale check failed' ? 'assertion' : 'operation';
    process.exitCode = 1;
  }
  console.log(JSON.stringify(row));
}
if (hosted) await writeFile(join(base,'neko-electron-scale.json'),JSON.stringify(results,null,2)+'\n',{flag:'wx'});
