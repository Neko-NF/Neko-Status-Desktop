import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { app, inner, launch, proof, ready, settle } from './browser.mjs';

const axe = await readFile('node_modules/axe-core/axe.min.js','utf8');
const state = page => inner(page).evaluate(()=>window.scene.current());
const screen = (page,name) => app(page).locator('[data-page="'+name+'"]').waitFor();
const stage = (page,name) => app(page).locator('#scene[data-stage="'+name+'"]').waitFor();
const current = (page,name) => page.locator('#stage[data-mode="'+name+'"]').waitFor();
const shot = async (page,name) => {
  await settle(page);
  await page.screenshot({path:join(proof,name+'.png')});
};
const {browser,open,verify} = await launch();
let scans = 0;

async function a11y(page) {
  for (const target of [page,inner(page)]) {
    await target.evaluate(axe);
    const violations = await target.evaluate(async()=>{
      const result=await window.axe.run({runOnly:{type:'tag',values:['wcag2a','wcag2aa','wcag21a','wcag21aa','wcag22aa']}});
      return result.violations.map(rule=>[rule.id,rule.nodes.map(item=>item.target)]);
    });
    assert.deepEqual(violations,[]);
    scans++;
  }
}
async function checkOffline(page) {
  assert.equal(await page.locator('iframe').getAttribute('sandbox'),'allow-scripts');
  assert.equal(await inner(page).evaluate(()=>{
    try { void parent.document; return false; } catch { return true; }
  }),true);
  for (const target of [page,inner(page)]) {
    const result = await target.evaluate(async()=>{
      const policy = document.querySelector('meta[http-equiv="Content-Security-Policy"]').content;
      // A data: URL contacts no host. Even this inline fetch must be denied.
      const event = new Promise(done=>{
        document.addEventListener('securitypolicyviolation',e=>done(e.effectiveDirective),{once:true});
        setTimeout(()=>done('missing'),800);
      });
      const blocked = await fetch('data:text/plain,probe').then(()=>false,()=>true);
      return {policy, blocked, directive:await event,
        external:document.querySelectorAll('script[src],link[href],a[href],form[action],iframe[src]').length};
    });
    assert.equal(result.blocked,true);
    assert.equal(result.directive,'connect-src');
    assert.equal(result.external,0);
    for (const key of ['default','connect','frame','worker','object']) assert.ok(result.policy.includes(key+"-src 'none'"));
    assert.doesNotMatch(result.policy,/unsafe-|https?:|ipc:|blob:/);
  }
}
async function keyboard() {
  const page=await open();
  const view=app(page);
  const key=value=>page.keyboard.press(value);
  const click=id=>view.locator(id).click();
  const focus=()=>page.evaluate(()=>document.activeElement.id);
  const selected=id=>page.locator('#scene-'+id+'[aria-selected="true"]').waitFor();
  const go=async (action,id)=>{
    await key(action); await selected(id); await ready(page);
    assert.equal(await focus(),'scene-'+id);
  };
  assert.match(await page.innerText('.label'),/离线演示/);
  assert.match(await page.innerText('#safety'),/模拟数据.*不联网.*不采集.*不保存/);
  await checkOffline(page);
  await shot(page,'first');
  await page.focus('#scene-first');
  await key('F2'); await key('Control+Enter'); await screen(page,'pair');
  assert.equal(await view.locator('#remember').count(),0);
  for (const mode of ['by-key','by-login']) {
    await click('#'+mode);
    for (const [id,value] of [['endpoint','https://status.example'],['user','visitor'],['secret','DEMO-ONLY']]) {
      const node=view.locator('#'+id);
      assert.equal(await node.isEditable(),false);
      if (await node.isVisible()) { await node.click(); await page.keyboard.insertText('blocked'); }
      assert.equal(await node.inputValue(),value);
    }
    assert.equal(await view.locator('input[type=password]').count(),0);
  }
  await shot(page,'locked-inputs');
  await a11y(page);
  await click('#connect');
  await screen(page,'scope');
  assert.equal((await state(page)).saved,false);
  assert.equal(await view.locator('#start').isDisabled(),true);
  await click('label[for=basic]'); await click('#try-scope');
  await click('label[for=test-title]'); await click('label[for=test-screen]');
  await click('[data-value=private]');
  assert.equal(await view.locator('#app-rule').isEditable(),false);
  await click('#append-rule');
  assert.match(await view.locator('#verdict').innerText(),/标题已排除.*截图已排除/);
  await click('#finish-trial');
  assert.equal(await view.locator('#allow-screen').isChecked(),false);
  assert.equal(await view.locator('#allow-title').isChecked(),false);
  assert.equal(await view.locator('#basic').isChecked(),true);
  await click('#start'); await stage(page,'confirmed');
  assert.deepEqual((await state(page)).scope,{screen:false,title:false,excluded:['Notes.exe']});
  await key('Control+.'); await stage(page,'paused');

  // Keyboard-only branch: scene selection, record review, tray, pause,
  // reopen and return to the active tab without pointer interaction.
  await key('F2'); await page.waitForFunction(()=>document.activeElement.id==='scene-first');
  await go('ArrowDown','daily');
  await key('F2'); await key('Control+,'); await screen(page,'preferences');
  await key('Escape'); await screen(page,'home');
  await key('F2'); await page.waitForFunction(()=>document.activeElement.id==='scene-daily');
  await go('End','time');
  await key('F2'); await key('Escape'); await current(page,'tray');
  assert.equal(await focus(),'open');
  await key('Shift+Tab'); assert.equal(await focus(),'stop'); await key('Enter');
  await page.locator('#stop').waitFor({state:'hidden'});
  assert.equal(await focus(),'open'); await key('Enter'); await current(page,'open');
  await stage(page,'paused');
  await key('Control+Enter'); await screen(page,'scope');
  assert.equal(await view.locator('#basic').isChecked(),false);
  await key('Escape'); await key('F2');
  await page.waitForFunction(()=>document.activeElement.id==='scene-time');
  await go('Home','first');
  assert.equal((await state(page)).paired,false);
  assert.equal((await state(page)).receipts.length,0);
  assert.deepEqual(await page.context().storageState(),{cookies:[],origins:[]});
  await page.context().close();
}

async function journeys() {
  const page=await open(1152,756,'dark');
  const view=app(page);
  const click=selector=>view.locator(selector).click();
  const scene=async id=>{await page.click('#scene-'+id); await ready(page);};
  await scene('protected');
  assert.equal((await state(page)).scope.screen,true);
  await click('#secondary'); await click('#simulate');
  assert.match(await view.locator('#verdict').innerText(),/仅保护图/);
  await page.waitForFunction(()=>document.getElementById('headline').textContent==='试一次排除');
  assert.doesNotMatch(await page.innerText('#hint'),/添加/);
  await click('[data-value=private]');
  assert.match(await view.locator('#verdict').innerText(),/标题已排除.*截图已排除/);
  await shot(page,'excluded');
  await click('[data-value=unavailable]');
  assert.match(await view.locator('#verdict').innerText(),/保护性跳过/);
  await click('#finish-trial');
  assert.equal((await state(page)).scope.screen,true);
  await click('#revoke-screen');
  assert.deepEqual((await state(page)).scope,{title:true,screen:false,excluded:['Notes.exe']});
  assert.equal((await state(page)).stage,'confirmed');
  await click('#withdraw'); await stage(page,'paused');
  assert.equal((await state(page)).scope.title,false);
  await scene('offline');
  await shot(page,'offline');
  assert.equal((await state(page)).receipts[0].outcome,'unknown');
  await click('#retry'); await stage(page,'confirmed');
  const recovered=await state(page);
  assert.equal(recovered.receipts[0].screen,'retry');
  assert.equal(recovered.receipts[0].title,'retry');
  assert.equal(recovered.receipts[1].outcome,'unknown');
  await click('#last'); await screen(page,'history');
  await shot(page,'recovery');
  await inner(page).evaluate(()=>{
    document.getElementById('content').scrollTop=130;
    return window.neko.request({kind:'hide'});
  });
  await current(page,'tray'); await shot(page,'tray');
  await page.click('#open'); await current(page,'open');
  await screen(page,'history');
  assert.equal(await view.locator('#content').evaluate(n=>n.scrollTop),130);
  await page.keyboard.press('Escape'); await screen(page,'home');
  await page.click('#theme');
  await view.locator('html[data-theme=light]').waitFor();
  await click('#preferences'); await click('#theme-dark');
  await page.waitForSelector('html[data-theme=dark]');
  await click('#exit'); await current(page,'exit');
  assert.equal(await page.locator('iframe').count(),0);
  await page.click('#open'); await ready(page); await stage(page,'waiting');
  await page.click('#reset'); await ready(page); await stage(page,'waiting');
  await page.context().close();
}

async function timer() {
  const page=await open(1000,760);
  // The sandbox has its own clock. Advance the fixture's due timestamps,
  // then wait for actual five-second ticks, including while the frame is hidden.
  const observed=async (predicate,value)=>inner(page).waitForFunction(predicate,value,{polling:80,timeout:12500});
  const scene=async id=>{await page.click('#scene-'+id); await ready(page);};
  await scene('daily');
  await inner(page).evaluate(()=>{
    const s=window.scene.current();
    window.scene.replace({lastAck:s.now-95000,nextAt:s.now-65000});
  });
  const first=await state(page);
  await app(page).locator('#hide').click();
  await current(page,'tray');
  await observed(at=>window.scene.current().samples.at(-1).at>at,first.samples.at(-1).at);
  const staged=await state(page);
  assert.ok(staged.samples.at(-1).at-first.samples.at(-1).at>=5000);
  assert.equal(staged.receipts[1].id,first.receipts[0].id,'tab sleep replayed more than one simulated report');
  await page.click('#stop');
  await page.locator('#stop').waitFor({state:'hidden'});
  await observed(at=>window.scene.current().samples.at(-1).at>at,staged.samples.at(-1).at);
  assert.deepEqual((await state(page)).receipts,staged.receipts);
  await page.click('#open'); await stage(page,'paused');
  await scene('offline');
  await inner(page).evaluate(()=>window.scene.replace({nextAt:window.scene.current().now-1000}));
  await observed(()=>window.scene.current().stage==='confirmed');
  await stage(page,'confirmed');
  assert.equal((await state(page)).receipts[0].screen,'retry');
  await scene('time');
  await inner(page).evaluate(()=>window.scene.replace({until:window.scene.current().now-1000}));
  await observed(()=>window.scene.current().stage==='expired');
  await stage(page,'expired');
  assert.equal((await state(page)).nextAt,null);
  await page.context().close();
}

async function sizes() {
  for (const [width,height,theme,extra] of [
    [320,568,'dark',{}],[360,640,'light',{}],[390,844,'dark',{}],[768,1024,'light',{}],
    [820,550,'light',{}],[1280,840,'dark',{}],[1366,768,'light',{forcedColors:'active'}],
  ]) {
    const page=await open(width,height,theme,extra);
    if (width<820) await page.selectOption('#pick','3');
    else await page.click('#scene-offline');
    await ready(page);
    await stage(page,'waiting');
    assert.equal(await page.evaluate(()=>document.body.scrollWidth<=innerWidth && document.body.scrollHeight<=innerHeight+1),true,String(width));
    const fit=await inner(page).evaluate(()=>{
      const row=document.getElementById('line-screen').getBoundingClientRect();
      const content=document.getElementById('content');
      return row.bottom<=content.getBoundingClientRect().bottom+1 && content.scrollWidth<=content.clientWidth+1
        && document.getElementById('primary-action').getBoundingClientRect().bottom<=innerHeight;
    });
    assert.ok(fit,'scope or primary action clipped at '+width);
    await shot(page,'size-'+width);
    await a11y(page);
    await page.context().close();
  }
}

try {
  await timer();
  await keyboard();
  await journeys();
  await sizes();
  verify();
  console.log('Offline interactions passed. Dimensions: 7. Accessibility scans:',scans,'Unexpected requests: 0.');
} finally { await browser.close(); }
