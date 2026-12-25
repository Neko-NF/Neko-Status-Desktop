import { strict as assert } from 'node:assert';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { launch, artifacts } from './browser.mjs';
import { latencyChecks } from './latency.mjs';
import { pairingChecks } from './pairing.mjs';
import { activationChecks } from './activation.mjs';
import { reconcileChecks } from './reconcile.mjs';
import { consentChecks } from './consent.mjs';
import { ruleFeedbackChecks } from './rule-feedback.mjs';

const dir = resolve(artifacts,'review');
const cases = JSON.parse(await readFile('tests/next/intents.json','utf8'));
const {browser,render} = await launch();
const failures = [], captures = [];
let scans = 0;
const compact = [360,440], full = [520,716];
const find = id => ['basic','allow-screen'].includes(id) ? 'label[for="' + id + '"]' : '#' + id;
function check(key,ok,message) { if (!ok) failures.push({key,message}); }
async function settle(page) {
  await page.evaluate(()=>new Promise(ok=>requestAnimationFrame(()=>requestAnimationFrame(ok))));
}

async function capture(id,scene,route,terms,opts={}) {
  const [width,height] = opts.size ?? full;
  const key = id + '-' + (opts.theme ?? 'light') + (opts.suffix ?? '');
  const {page,context,errors} = await render(scene,{width,height,...opts});
  try {
    if (route !== 'home') for (const step of route.split(' ')) await page.click(find(step));
    await settle(page);
    const result = await page.evaluate(() => {
      const n = document.getElementById('content');
      const top = n.getBoundingClientRect().top;
      const bottom = n.getBoundingClientRect().bottom;
      const fits = selector => {
        const node = document.querySelector(selector);
        if (!node || !node.getClientRects().length) return true;
        const r = node.getBoundingClientRect();
        return r.left >= -1 && r.right <= innerWidth+1 && r.top >= -1 && r.bottom <= innerHeight+1;
      };
      const reach = [...document.querySelectorAll('button,input,select')].filter(e => {
        if (!e.getClientRects().length) return false;
        const r = e.getBoundingClientRect();
        return r.left < -1 || r.right > innerWidth+1 || (!n.contains(e) && !fits('#'+e.id));
      }).map(e=>e.id || e.getAttribute('data-action'));
      const lines = ['screen','base','title'].map(id => document.getElementById('line-'+id)?.getBoundingClientRect());
      const row = lines[0];
      return {
        title:document.getElementById('title').textContent, text:document.body.innerText, reach,
        horizontal: Math.max(document.body.scrollWidth-innerWidth,n.scrollWidth-n.clientWidth),
        statusVisible:!row || (row.top >= top-1 && row.bottom <= bottom+1 &&
          row.bottom <= lines[1].top + 1 && lines[1].bottom <= lines[2].top + 1),
        controls: ['#last','#primary-action','#start','#quick-pause'].every(fits),
        noMotion:[...document.getAnimations()].every(a=>a.playState !== 'running'),
        scale:devicePixelRatio, stage:document.getElementById('scene')?.dataset.stage,
        contentScroll:n.scrollHeight-n.clientHeight,
        ruleVisible: [...n.querySelectorAll('#app-rule,#append-rule')].every(control=>{
          const r = control.getBoundingClientRect();
          return r.left >= 0 && r.right <= innerWidth && r.top >= top-1 && r.bottom <= bottom+1;
        }),
      };
    });
    for (const value of terms) check(key,result.text.includes(value),'missing text ' + value);
    check(key,result.reach.length===0,'off-screen controls ' + result.reach.join(','));
    check(key,result.horizontal <= 1,'horizontal overflow ' + result.horizontal);
    check(key,result.controls,'primary action or receipt clipped');
    if (id === 'trial-example') check(key,result.ruleVisible,'rule input clipped at normal size');
    check(key,result.statusVisible,'screenshot policy clipped');
    check(key,result.noMotion,'animation continued during reduced motion');
    check(key,result.scale === (opts.dpr ?? 1),'incorrect device scale');
    if (opts.axe) {
      const violations = await page.evaluate(async()=>{
        const result=await window.axe.run({runOnly:{type:'tag',values:['wcag2a','wcag2aa','wcag21a','wcag21aa','wcag22aa']}});
        return result.violations.map(v=>[v.id,v.nodes.slice(0,4).map(n=>n.target)]);
      });
      scans++;
      check(key,!violations.length,JSON.stringify(violations));
    }
    const path = resolve(dir,key+'.png');
    await page.screenshot({path});
    const bytes = await readFile(path);
    check(key,Math.abs(bytes.readUInt32BE(16)-width*result.scale)<1 && Math.abs(bytes.readUInt32BE(20)-height*result.scale)<1,'capture dimensions');
    const {text, ...safe} = result;
    captures.push({key,width,height,...safe});
    check(key,!errors.length,errors.join(','));
  } finally { await context.close(); }
}

async function pathChecks() {
  const {page:p,context,errors} = await render('protected',{width:950,height:650});
  try {
    const state = () => p.evaluate(()=>window.scene.current());
    const focus = () => p.evaluate(()=>document.activeElement.id);
    const go = id => p.click('#'+id);
    const key = code => p.keyboard.press(code);
    await key('Shift+Tab');
    // Wide windows have a second pane in the tab order. Pause must also be a
    // single keyboard gesture from any page.
    await key('Control+.');
    assert.equal((await state()).stage,'paused');
    await go('secondary');
    await go('revoke-screen');
    assert.equal((await state()).scope.screen,false);
    assert.equal((await state()).scope.title,true);
    assert.equal((await state()).stage,'paused');
    await key('Escape');
    assert.equal(await focus(),'secondary');
    await key('Control+Enter');
    assert.equal(await p.isChecked('#basic'),false);
    assert.equal(await p.isChecked('#allow-screen'),false);
    assert.equal(await p.isDisabled('#start'),true);
    const locked = await p.locator('#start svg').innerHTML();
    await p.click(find('basic'));
    assert.equal(await p.isDisabled('#start'),false);
    assert.notEqual(await p.locator('#start svg').innerHTML(),locked);
    await go('try-scope');
    await p.click('label[for="test-screen"]');
    if (!await p.isChecked('#test-title')) await p.click('label[for="test-title"]');
    const chooseWindow = async (x,y,kind) => {
      const svg = p.locator('#example-source svg');
      await svg.scrollIntoViewIfNeeded();
      const screen = await svg.boundingBox();
      assert.ok(screen);
      await p.mouse.click(screen.x+x*screen.width/160,screen.y+y*screen.height/100);
      await settle(p);
      assert.equal(await p.getAttribute('[data-action="example"][aria-pressed="true"]','data-value'),kind);
    };
    await chooseWindow(74,60,'regular');
    assert.match(await p.innerText('#example-note'),/夜航计划/);
    const mosaic = await p.innerHTML('#example-image');
    await chooseWindow(33,36,'untitled');
    await chooseWindow(74,60,'untitled');
    assert.match(await p.innerText('#verdict'),/标题保护性跳过.*仅保护图/);
    assert.notEqual(await p.innerHTML('#example-image'),mosaic);
    await chooseWindow(78,93,'untitled');
    await chooseWindow(152,24,'untitled');
    await chooseWindow(123,27,'notes');
    await chooseWindow(117,41,'notes');
    assert.match(await p.innerText('#verdict'),/已排除/);
    assert.equal(await p.locator('#example-image .mosaic').count(),0);
    await chooseWindow(118,66,'regular');
    await chooseWindow(117,41,'regular');
    assert.equal(await p.innerHTML('#example-image'),mosaic);
    await p.locator('[data-value="unavailable"]').press('Space');
    assert.match(await p.innerText('#verdict'),/标题保护性跳过.*截图保护性跳过/);
    assert.equal(await p.locator('#example-image .mosaic').count(),0);
    await p.locator('[data-value="notes"]').press('Enter');
    assert.match(await p.innerText('#verdict'),/已排除/);
    await go('finish-trial');
    assert.equal(await focus(),'try-scope');
    assert.equal(await p.isChecked('#allow-screen'),false);
    assert.equal(await p.isChecked('#basic'),true);
    await key('Control+Enter');
    assert.equal((await state()).stage,'paused');
    await key('Escape');
    await go('last');
    await p.evaluate(()=>{
      const n=document.getElementById('content'); n.scrollTop=244;
      const item = document.querySelector('#full-rows li:nth-child(4)');
      window.marker = item;
      window.y = item.getBoundingClientRect().top;
      const st=window.scene.current();
      window.scene.replace({receipts:[{...st.receipts[0],id:999},...st.receipts.slice(0,-1)]});
    });
    assert.ok(await p.evaluate(()=>window.marker.isConnected && Math.abs(window.marker.getBoundingClientRect().top-window.y)<=1),'journal anchor was lost');
    await key('Escape');
    await go('preferences');
    await go('theme-dark');
    assert.equal((await state()).prefs.theme,'dark');
    await go('updates');
    await go('check');
    await go('cancel-update');
    assert.equal((await state()).update.phase,'idle');
    assert.deepEqual(errors,[]);
  } finally { await context.close(); }
}

async function verifyPortableUpdate() {
  for (const [width,height,theme] of [[344,401,'dark'],[520,716,'light']]) {
    const {page:p,context,errors} = await render('installer',{width,height,theme});
    try {
      await p.click('#preferences');
      await p.click('#updates');
      await p.click('#releases');
      assert.match(await p.innerText('#version-label'), /安装版/);
      assert.equal(await p.innerText('#asset-name'),'NekoNext-Electron-2.1.0-win-x64.exe');
      await p.click('#proof-details summary');
      assert.equal(await p.innerText('#asset-digest'),'0123456789abcdef'.repeat(4));
      assert.equal(await p.locator('#asset-digest').evaluate(n => Math.round(n.clientHeight/parseFloat(getComputedStyle(n).lineHeight))),2);
      await p.click('#check-package');
      await p.waitForFunction(() => document.getElementById('compare-result').innerText.includes('一致'));
      assert.match(await p.innerText('#compare-result'), /签名/);
      assert.ok(await p.evaluate(() => {
        const scroller = document.getElementById('content');
        return scroller.scrollWidth <= scroller.clientWidth + 1;
      }));
      await p.screenshot({path:resolve(dir,'match-installer-' + theme + '.png')});
      await p.evaluate(() => { window.nekoView.checkPackage = async ()=>'different'; });
      await p.click('#check-package');
      await p.waitForFunction(() => document.getElementById('compare-result').innerText.includes('不符'));
      await p.evaluate(() => { window.nekoView.checkPackage = () => new Promise(done=>{window.delayed=done;}); });
      for (const action of ['back','escape','hide','channel']) {
        await p.click('#check-package');
        assert.ok(await p.isDisabled('#check-package'));
        if (action === 'hide') {
          await p.evaluate(() => {
            for (const detail of [false,true]) window.dispatchEvent(new CustomEvent('fixture-visibility',{detail}));
          });
        } else if (action === 'channel') {
          await p.evaluate(() => {
            const {prefs} = window.scene.current();
            window.scene.replace({prefs:{...prefs,channel:prefs.channel === 'stable' ? 'beta' : 'stable'}});
          });
        } else {
          if (action === 'back') await p.click('#back');
          else await p.keyboard.press('Escape');
          await p.click('#updates');
        }
        await p.evaluate(() => window.delayed('match'));
        assert.equal(await p.textContent('#compare-result'),'');
        assert.ok(await p.isEnabled('#check-package'));
      }
      await p.click('#check-package');
      assert.ok(await p.isDisabled('#check-package'));
      await p.evaluate(() => {
        window.scene.replace({update:{phase:'idle',version:null,issue:null,rollback:false},packageRoute:'uncertain'});
        window.delayed('match');
      });
      assert.ok(await p.isHidden('#package-proof'));
      assert.ok(await p.isHidden('#check'));
      assert.ok(await p.isHidden('#releases'));
      assert.match(await p.innerText('#update-status'), /无法确认安装文件/);
      assert.equal(await p.textContent('#compare-result'),'');
      const ops = await p.evaluate(()=>window.scene.commands);
      assert.ok(ops.includes('open-releases') && ops.includes('compare-local'));
      assert.equal(ops.filter(x => x === 'cancel-local').length,5);
      await p.evaluate(() => window.scene.replace({packageRoute:'zip',update:{phase:'failed',
        version:null,issue:'integrity',rollback:false}}));
      assert.match(await p.innerText('#update-status'),/发布记录不完整/);
      assert.match(await p.innerText('#manual-update'),/登录启动/);
      assert.ok(!ops.some(c=>['install','rollback','download'].includes(c)));
      assert.deepEqual(errors,[]);
    } finally { await context.close(); }
  }
  for (const runtime of ['electron','tauri']) {
    const {page:p,context,errors} = await render('first',{width:344,height:401});
    try {
      await p.evaluate(runtime=>window.scene.replace({runtime}),runtime);
      await p.click('#preferences');
      await p.click('#updates');
      const change = (phase,version,rollback=true) => p.evaluate(update=>window.scene.replace({update}),
        {phase,version,rollback,issue:null});
      for (const version of ['2.0.1',null]) {
        await change('manual',version);
        await p.waitForSelector('#manual-update');
        assert.equal(await p.innerText('#update-status'),version ? '可手动更新至便携版 2.0.1' : '未找到较新的匹配便携包');
        assert.match(await p.innerText('#update-method'),/不会下载、安装或回退/);
        assert.match(await p.innerText('#manual-update'),/不要覆盖原目录/);
        assert.ok(await p.isVisible('#check'));
        for (const id of ['download','install','rollback','rollback-note']) assert.ok(await p.isHidden('#'+id));
        if (version && runtime==='electron') await p.screenshot({path:resolve(dir,'manual-update-web.png')});
      }
      await change('available','2.0.1');
      assert.equal(await p.isVisible('#download'),runtime==='tauri');
      await change('verified','2.0.1');
      for (const id of ['install','rollback']) assert.equal(await p.isVisible('#'+id),runtime==='tauri');
      if (runtime==='tauri') {
        await p.click('#install');
        assert.ok(await p.isEnabled('#execute'));
        await change('manual','2.0.1');
        assert.ok(await p.isDisabled('#execute'));
      } else {
        assert.match(await p.innerText('#update-status'),/便携版仅支持手动更新/);
        await change('downloading','2.0.1');
        assert.ok(await p.isVisible('#check'));
        assert.ok(await p.isHidden('#cancel-update'));
      }
      const ops=await p.evaluate(()=>window.scene.commands);
      assert.ok(!ops.some(c=>['install','rollback','download'].includes(c)));
      assert.deepEqual(errors,[]);
    } finally { await context.close(); }
  }
}

async function verifyLoginItem() {
  const lab = await render('startup-other',{width:344,height:401});
  try {
    const p = lab.page;
    await p.click('#preferences');
    assert.ok(await p.isDisabled('#startup'));
    assert.match(await p.innerText('#content'),/同名登录项已被占用/);
    // A normal click locator waits for the disabled label to become enabled.
    // Use a real pointer on its visible text and verify no command was sent.
    const label = p.locator('label[for="startup"] b');
    await label.scrollIntoViewIfNeeded();
    const bounds = await label.boundingBox();
    assert.ok(bounds);
    await p.mouse.click(bounds.x + bounds.width/2, bounds.y + bounds.height/2);
    assert.deepEqual(await p.evaluate(()=>window.scene.commands),['read']);
    await p.click('#recheck-startup');
    await p.evaluate(()=>window.scene.replace({startupProblem:'unavailable'}));
    assert.match(await p.innerText('#content'),/无法读取登录项/);
    assert.ok(await p.isDisabled('#startup'));
    assert.ok(await p.isVisible('#recheck-startup'));
    assert.deepEqual(await p.evaluate(()=>window.scene.commands),['read','recheck']);
    await p.evaluate(()=>window.scene.replace({startupProblem:undefined,startup:true}));
    assert.equal(await p.locator('#recheck-startup').count(),0);
    assert.ok(await p.isEnabled('#startup') && await p.isChecked('#startup'));
    assert.equal(await p.evaluate(()=>document.activeElement?.id),'startup');
    await p.keyboard.press('Space');
    assert.deepEqual(await p.evaluate(()=>window.scene.commands),['read','recheck','startup']);
    assert.equal(await p.isChecked('#startup'),false);
    assert.deepEqual(lab.errors,[]);
  } finally { await lab.context.close(); }
}

async function verifyRuleDraft() {
  const {page:p,context,errors} = await render('ready',{width:520,height:716});
  try {
    await p.click('#primary-action');
    const phase = () => p.evaluate(()=>window.scene.current());
    const add = async (rule,expected)=>{
      await p.fill('#app-rule',rule);
      await p.press('#app-rule','Enter');
      await p.waitForSelector('#simulation[aria-busy=false]');
      assert.equal(await p.evaluate(()=>document.activeElement.id),'app-rule');
      assert.equal(await p.getAttribute('[data-action=example][aria-pressed=true]','data-value'),expected);
      assert.match(await p.innerText('#finish-trial'),/采用名单并返回/);
      assert.match(await p.innerText('#rule-change'),/Esc 会放弃本页名单改动/);
      assert.deepEqual((await phase()).scope.excluded,[]);
    };
    for (const cancel of ['escape','back']) {
      await p.click('#try-scope');
      assert.equal(await p.locator('#rules li').count(),0);
      assert.match(await p.innerText('#finish-trial'),/返回核对范围/);
      await p.click('label[for="test-screen"]');
      await add('nOTes.EXE','notes');
      assert.match(await p.innerText('#verdict'),/截图已排除/);
      await add('Other.exe','notes');
      await add('Reader.exe','untitled');
      assert.match(await p.innerText('#rule-count'),/待采用.*3 个/);
      if (cancel==='escape') await p.keyboard.press('Escape');
      else await p.click('#back');
      assert.equal(await p.isChecked('#basic'),false);
      assert.deepEqual((await phase()).scope.excluded,[]);
    }
    await p.click('#try-scope');
    await add('Editor.exe','regular');
    await p.click('#finish-trial');
    assert.match(await p.innerText('#try-scope'),/待保存.*1 个应用/);
    assert.equal(await p.isChecked('#allow-screen'),false);
    await p.click('#try-scope');
    assert.deepEqual(await p.locator('#rules bdi').allTextContents(),['Editor.exe']);
    assert.match(await p.innerText('#finish-trial'),/返回核对范围/);
    await p.click('#finish-trial');
    await p.keyboard.press('Escape');
    assert.deepEqual((await phase()).scope.excluded,[]);
    assert.deepEqual(errors,[]);
  } finally { await context.close(); }
}

async function verifyShortTrial() {
  for (const [width,height] of [[344,401],[610,401],[360,440],[520,560],[520,561],[520,716]]) {
    const {page:p,context,errors} = await render('first',{width,height});
    try {
      await p.click('#secondary');
      const trial = p.locator('#simulation[aria-atomic=true][aria-busy=false]');
      for (const [kind,subject] of [['regular','Editor.exe'],['notes','Notes.exe'],['untitled','Reader.exe'],['unavailable','无法识别前台']]) {
        await p.locator('[data-action=example][data-value='+kind+']').press('Space');
        await trial.waitFor();
        assert.ok((await trial.innerText()).includes(subject));
        const geometry = await p.evaluate(()=>{
          const clip = document.querySelector('#content').getBoundingClientRect();
          return ['.segments','#verdict','#example-source','#example-image'].map(selector=>{
            const {top,bottom} = document.querySelector(selector).getBoundingClientRect();
            return top >= clip.top-1 && bottom <= clip.bottom+1;
          });
        });
        assert.ok(geometry.every(Boolean), JSON.stringify({width,height,kind,geometry}));
        if (kind==='notes' && height===401) await p.screenshot({path:resolve(dir,'trial-focus-'+width+'.png')});
      }
      assert.deepEqual(errors,[]);
    } finally { await context.close(); }
  }
}

async function verifyFailureAndFocus() {
  const {page,context,errors} = await render('first',{width:360,height:440});
  try {
    await page.click('#secondary');
    assert.equal(await page.locator('#output-example').getAttribute('class'),'included');
    const commands = await page.evaluate(()=>window.scene.commands.length);
    await page.click('[data-value="regular"]');
    assert.equal(await page.evaluate(()=>window.scene.commands.length),commands);
    await page.evaluate(()=>{
      const real=window.neko.request;
      window.neko.request=cmd=>cmd.kind!=='preview'?real(cmd):new Promise((_,fail)=>{
        window.failPreview=fail;
        window.neko.request=real;
      });
    });
    await page.click('label[for="test-screen"]');
    assert.equal(await page.innerText('#verdict'),'正在试算…');
    assert.equal(await page.locator('#output-example .mosaic').isVisible(),false);
    assert.equal(await page.getAttribute('#simulation','aria-busy'),'true');
    await page.click('[data-value="regular"]');
    assert.equal(await page.innerText('#verdict'),'正在试算…');
    await page.evaluate(()=>window.failPreview(new Error('synthetic')));
    await page.waitForFunction(()=>document.getElementById('verdict').textContent.includes('未能试算'));
    assert.equal(await page.locator('#message').isVisible(),false);
    assert.equal(await page.locator('#output-example .mosaic').isVisible(),false);
    assert.equal(await page.getAttribute('#simulation','aria-busy'),'false');
    await page.click('[data-value="regular"]');
    assert.match(await page.innerText('#verdict'),/截图关闭/);
    assert.deepEqual(errors,[]);
  } finally { await context.close(); }
  const run = await render('offline',{width:360,height:440});
  try {
    const p=run.page;
    await p.focus('#retry');
    await p.keyboard.press('Enter');
    await p.waitForFunction(()=>document.activeElement.id==='title');
    await p.waitForSelector('#scene[data-stage="confirmed"]');
    await p.click('#secondary');
    assert.equal(await p.getByRole('button',{name:'撤回屏幕截图'}).count(),1);
    assert.equal(await p.getByRole('button',{name:'撤回应用与窗口标题'}).count(),1);
    await p.keyboard.press('Escape');
    // Read immediately, before style observers or another animation frame.
    const firstStop = await p.evaluate(() => {
      document.getElementById('last').click();
      const pane = document.getElementById('content');
      return [pane.scrollHeight > pane.clientHeight, pane.tabIndex, pane.getAttribute('role')];
    });
    assert.deepEqual(firstStop,[true,0,'region']);
    await p.keyboard.press('Escape');
    await p.click('#last');
    await p.focus('#quick-pause');
    await p.keyboard.press('Enter');
    await p.waitForFunction(()=>document.activeElement.id==='title');
    await p.keyboard.press('Tab');
    assert.equal(await p.evaluate(()=>document.activeElement.id),'content');
    await p.keyboard.press('PageDown');
    await p.waitForFunction(()=>document.getElementById('content').scrollTop>50);
    assert.deepEqual(run.errors,[]);
  } finally { await run.context.close(); }
  const compactSummary = p => p.evaluate(()=>{
    const content=document.getElementById('content').getBoundingClientRect();
    return ['line-base','line-screen','line-title'].every(id=>{
      const rect=document.getElementById(id).getBoundingClientRect();
      return rect.top>=content.top-1 && rect.bottom<=content.bottom+1;
    });
  });
  for (const [width,height] of [[344,401],[360,410],[360,420]]) {
    const paused = await render('protected',{width,height});
    try {
      const before=await paused.page.locator('#primary-action').boundingBox();
      await paused.page.keyboard.press('Control+Period');
      await paused.page.waitForSelector('#scene[data-stage="paused"]');
      assert.equal(await paused.page.innerText('#line'),'不会自动恢复分享');
      assert.equal(await paused.page.textContent('#announce'),'已暂停');
      assert.equal(await paused.page.locator('#message').isVisible(),false);
      assert.deepEqual(await paused.page.locator('#primary-action').boundingBox(),before);
      assert.ok(await compactSummary(paused.page));
      assert.ok(await paused.page.evaluate(()=>{
        const pane=document.getElementById('content');
        const line=document.getElementById('destination');
        const edge=pane.getBoundingClientRect().bottom;
        const r=line.getBoundingClientRect();
        line.scrollIntoView({block:'nearest'});
        return (r.top>=edge-1 || r.bottom<=edge+1) && line.getBoundingClientRect().bottom<=edge+1 &&
          line.innerText===window.scene.current().endpoint;
      }));
    } finally { await paused.context.close(); }
  }
  const monitor = await render('first',{width:344,height:401});
  try {
    const p=monitor.page;
    await p.click('#primary-action');
    await p.fill('#secret','temporary-fixture');
    await p.evaluate(()=>window.scene.replace({sessionMonitorUnavailable:true}));
    await p.waitForSelector('#scene[data-stage="local"]');
    assert.equal(await p.locator('#secret').count(),0);
    assert.equal(await p.innerText('#title'),'无法检测锁屏');
    await p.keyboard.press('Control+Enter');
    await p.waitForSelector('#exit');
    assert.equal(await p.locator('#interval,#pair').count(),0);
    await p.click('#exit');
    assert.ok(await p.evaluate(()=>window.scene.commands.includes('exit') && !window.scene.commands.includes('pair')));
    assert.deepEqual(monitor.errors,[]);
  } finally { await monitor.context.close(); }
  const damaged = await render('first',{width:344,height:401});
  try {
    const p=damaged.page;
    await p.click('#primary-action');
    await p.fill('#secret','temporary-fixture');
    await p.evaluate(()=>window.scene.replace({storageWarning:true,storageBlocked:true}));
    await p.waitForSelector('#scene[data-stage="local"]');
    assert.equal(await p.locator('#secret,#connect,#pair').count(),0);
    assert.equal(await p.innerText('#title'),'设置读取受阻');
    await p.click('#secondary');
    assert.equal(await p.locator('#app-rule').count(),0);
    await p.click('#finish-trial');
    await p.keyboard.press('Control+Enter');
    await p.waitForSelector('#exit');
    assert.equal(await p.locator('#interval,#pair,#connect,#endpoint').count(),0);
    await p.click('#exit');
    assert.ok(await p.evaluate(()=>window.scene.commands.includes('exit') && !window.scene.commands.includes('pair')));
    assert.deepEqual(damaged.errors,[]);
  } finally { await damaged.context.close(); }
  const warning = await render('first',{width:360,height:440});
  try {
    const p=warning.page;
    await p.evaluate(()=>window.scene.replace({storageWarning:true}));
    await p.click('#primary-action');
    assert.equal(await p.inputValue('#endpoint'),'');
    assert.match(await p.innerText('#pair-form'),/重新填写信任的服务地址/);
    await p.fill('#secret','temporary-fixture');
    await p.click('#connect');
    assert.ok(await p.evaluate(()=>!window.scene.commands.includes('pair')));
    await p.fill('#endpoint','https://local.example');
    await p.click('#by-login');
    assert.equal(await p.inputValue('#endpoint'),'https://local.example');
    assert.deepEqual(warning.errors,[]);
  } finally { await warning.context.close(); }
  const pairing = await render('first',{width:344,height:401});
  try {
    const p=pairing.page;
    await p.locator('#primary-action').click();
    const origin = 'https://' + 'a.'.repeat(120) + 'example';
    assert.equal(origin.length,255);
    await p.fill('#endpoint',origin + '.invalid');
    await p.fill('#secret','fixture');
    await p.click('#connect');
    assert.match(await p.innerText('#message'),/地址过长/);
    assert.equal(await p.inputValue('#secret'),'fixture');
    await p.evaluate(()=>{
      const data=new DataTransfer();
      data.setData('text/plain','https://one.\nexample');
      document.getElementById('endpoint').dispatchEvent(new ClipboardEvent('paste',{clipboardData:data,bubbles:true,cancelable:true}));
    });
    assert.equal(await p.inputValue('#endpoint'),'');
    await p.fill('#endpoint','https://status.example');
    await p.click('#by-login');
    await p.fill('#user','🧪'.repeat(66));
    await p.fill('#secret','x'.repeat(3000));
    await p.click('#connect');
    assert.match(await p.innerText('#message'),/用户名过长/);
    await p.fill('#user','fixture');
    assert.equal(await p.inputValue('#secret'),'');
    await p.fill('#secret','x'.repeat(3000));
    await p.click('#connect');
    assert.match(await p.innerText('#message'),/输入过长/);
    assert.equal(await p.evaluate(()=>window.scene.commands.includes('pair')),false);
    assert.deepEqual(pairing.errors,[]);
  } finally { await pairing.context.close(); }
  const failedRemoval = await render('protected',{width:360,height:440});
  try {
    const p=failedRemoval.page;
    await p.evaluate(()=>{
      const real=window.neko.request;
      window.neko.request=async cmd=>{
        if(cmd.kind!=='forget') return real(cmd);
        window.scene.replace({context:window.scene.current().context+1,stage:'local',paired:false,
          lockedCredential:true,saved:true,storageWarning:true,receipts:[],lastAck:null});
        return {state:window.scene.current(),issue:'storage'};
      };
    });
    await p.click('#preferences');
    await p.click('#forget');
    await p.click('#forget-now');
    await p.waitForSelector('#scene[data-stage="local"]');
    assert.match(await p.innerText('#message'),/密钥可能仍在本机/);
    await p.click('#primary-action');
    await p.waitForSelector('#forget-now');
    assert.match(await p.innerText('#content'),/检查配置目录的读写权限/);
    assert.deepEqual(failedRemoval.errors,[]);
  } finally { await failedRemoval.context.close(); }
  const forget = await render('protected',{width:360,height:440});
  try {
    const p=forget.page;
    await p.locator('#preferences').click();
    await p.locator('#forget').click();
    await p.locator('#forget-now').waitFor({state:'visible'});
    await p.keyboard.press('Control+Period');
    await p.waitForSelector('#scene[data-stage="paused"]');
    assert.equal(await p.innerText('#title'),'已暂停');
    assert.ok(await p.isEnabled('#primary-action'));
    assert.equal(await p.locator('#forget-now').count(),0);
    assert.match(await p.innerText('#message'),/重新打开管理配对/);
    assert.equal(await p.evaluate(()=>window.scene.current().paired),true);
    assert.deepEqual(forget.errors,[]);
  } finally { await forget.context.close(); }
  const old = await render('old',{width:344,height:401});
  try {
    const p=old.page;
    assert.equal(await p.innerText('#line'),'检测到旧版启动项');
    await p.evaluate(()=>window.scene.replace({previous:'unknown'}));
    await p.click('#primary-action');
    assert.match(await p.innerText('#content'),/任务管理器/);
    await p.click('#cancel');
    await p.evaluate(()=>window.scene.replace({previous:'running'}));
    assert.equal(await p.innerText('#title'),'本版本未分享');
    assert.equal(await p.innerText('#line'),'旧版或活动代理仍在运行');
    assert.ok(await compactSummary(p));
    await p.getByRole('button',{name:'检查旧版'}).click();
    assert.equal(await p.innerText('.question'),'旧版或活动代理仍在运行');
    assert.match(await p.innerText('#content'),/请先断网.*再联网/);
    assert.match(await p.innerText('#content'),/暂停上报/);
    assert.deepEqual(await p.evaluate(()=>window.scene.commands.filter(x=>['start','pair','migrate'].includes(x))),[]);
    assert.deepEqual(old.errors,[]);
  } finally { await old.context.close(); }
  for (const [width,height] of [compact,[344,401]]) {
    const long = await render('long',{width,height});
    try {
      const p=long.page;
      await p.getByRole('button',{name:'查看完整服务地址'}).click();
      assert.equal(await p.innerText('#destination'),await p.evaluate(()=>window.scene.current().endpoint));
      assert.equal(await p.evaluate(()=>document.getElementById('content').scrollWidth <= document.body.clientWidth),true);
      const focused = () => p.evaluate(()=>{
        const r=document.getElementById('content').getBoundingClientRect();
        const f=document.activeElement.getBoundingClientRect();
        return document.activeElement.id==='origin' && f.top>=r.top-1 && f.bottom<=r.bottom+1;
      });
      assert.ok(await focused());
      await p.keyboard.press('Enter');
      assert.ok(await focused());
      assert.deepEqual(long.errors,[]);
    } finally { await long.context.close(); }
  }
}

try {
  await mkdir(dir,{recursive:true});
  for (const theme of ['light','dark']) {
    for (const [id,scene,route,...terms] of cases) {
      await capture(id,scene,route,terms,{theme,axe:true});
    }
  }
  for (const [width,height] of [compact,[344,401],[400,600],[860,620],[1040,750],[1280,840]]) {
    for (const name of ['offline','long','old','images','tray-unavailable']) {
      await capture(name,name,'home',['屏幕截图'],{theme:name==='images'?'dark':'light',size:[width,height],suffix:'-'+width});
    }
  }
  for (const height of [580,581,582,600,601]) {
    await capture('overnight','overnight','home',['已过期','本次结果未知'],{size:[360,height],suffix:'-'+height});
  }
  for (const dpr of [1,1.25,1.5,2]) {
    for (const [id,scene,route] of [['read','protected','home'],['scope','ready','primary-action'],['pair','first','primary-action'],['test','daily','secondary simulate']]) {
      await capture(id,scene,route,[],{size:compact,dpr,suffix:'-'+String(dpr*100)});
    }
  }
  for(const [id,scene,route] of [['daily','daily','home'],['consent','ready','primary-action'],['demo','first','secondary'],['preferences','daily','preferences']]) {
    await capture(id,scene,route,[],{forced:true,suffix:'-contrast',size:[400,600]});
  }
  await pathChecks();
  await pairingChecks(render);
  await activationChecks(render);
  await reconcileChecks(render);
  await consentChecks(render);
  await ruleFeedbackChecks(render);
  await latencyChecks(render);
  await verifyPortableUpdate();
  await verifyLoginItem();
  await verifyRuleDraft();
  await verifyShortTrial();
  await verifyFailureAndFocus();
  console.log(captures.length + ' device and task captures. ' + scans + ' automated accessibility scans.');
} finally {
  await writeFile(resolve(dir,'observations.json'),JSON.stringify({captures,scans,failures},null,2)+'\n');
  await browser.close();
}
assert.deepEqual(failures,[]);
