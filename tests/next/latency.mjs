import { strict as assert } from 'node:assert';

// Hold a request before delivery to the synthetic host. No real credentials,
// external requests, installer, grant or clock changes.
async function hold(page, kind) {
  await page.evaluate(name => {
    const real = window.neko.request;
    window.late = {count:0};
    window.neko.request = command => {
      if (name !== command.kind) return real(command);
      window.late.count++;
      return new Promise(resolve => {
        window.late.finish = async issue => {
          resolve(issue ? {state:window.scene.current(),issue} : await real(command));
        };
      });
    };
  },kind);
}
function visibility(page,open) {
  return page.evaluate(visible => {
    Object.defineProperty(document,'hidden',{configurable:true,value:!visible});
    document.dispatchEvent(new Event('visibilitychange'));
  },open);
}
const finish = (page,issue) => page.evaluate(reason => window.late.finish(reason),issue);
const tick = page => page.evaluate(() => window.scene.replace({}));
const stage = page => page.evaluate(() => window.scene.current().stage);
const commands = page => page.evaluate(() => window.scene.commands);
async function frozen(page, ids) {
  for (const id of ids) assert.ok(await page.isDisabled('#'+id), id+' unexpectedly enabled');
}

export async function latencyChecks(render) {
  async function scenario(scene, fn) {
    const {page,context,errors} = await render(scene,{width:360,height:440});
    try {
      await fn(page);
      assert.deepEqual(errors,[]);
    } finally { await context.close(); }
  }
  for (const outcome of ['navigate','fail','save']) {
    await scenario('first',async p => {
      await hold(p,'rules');
      await p.click('#secondary');
      await p.fill('#app-rule','Draft.exe');
      await p.press('#app-rule','Enter');
      await p.click('#finish-trial');
      await p.waitForFunction(()=>!!window.late.finish);
      if (outcome === 'navigate') {
        await p.keyboard.press('Escape');
        await p.click('#preferences');
        await finish(p);
        await tick(p);
        assert.equal(await p.locator('#surface').getAttribute('data-page'),'preferences');
        assert.match(await p.innerText('#simulate'),/已排除 1/);
      } else {
        await tick(p);
        await frozen(p,['finish-trial','app-rule','append-rule']);
        assert.ok(await p.isDisabled('[data-action="remove-rule"]'));
        assert.equal(await p.innerText('#finish-trial'),'正在保存…');
        await finish(p,outcome === 'fail' ? 'storage' : undefined);
        if (outcome === 'fail') {
          await p.waitForSelector('#message');
          assert.ok(await p.isEnabled('#finish-trial') && await p.isEnabled('#app-rule'));
          assert.match(await p.innerText('#rules'),/Draft\.exe/);
          assert.deepEqual(await p.evaluate(()=>window.scene.current().scope.excluded),[]);
        } else {
          await p.waitForSelector('#primary-action');
          assert.deepEqual(await p.evaluate(()=>window.scene.current().scope.excluded),['Draft.exe']);
        }
      }
      assert.equal(await p.evaluate(()=>window.late.count),1);
      assert.equal(await stage(p),'local');
    });
  }
  await scenario('ready', async p => {
    await p.click('#primary-action');
    await p.click('#try-scope');
    await p.fill('#app-rule','Draft.exe');
    await p.press('#app-rule','Enter');
    await p.click('#finish-trial');
    assert.match(await p.innerText('#excluded-count'),/待保存.*1/);
    assert.equal(await p.isChecked('#basic'),false);
    await p.keyboard.press('Escape');
    await p.click('#primary-action');
    assert.equal(await p.innerText('#excluded-count'),'尚未排除应用');
    assert.ok(!(await commands(p)).some(n=>n==='rules'||n==='start'));
  });
  for (const action of ['cancel','hide']) {
    await scenario('first',async page => {
      await hold(page,'pair');
      await page.click('#primary-action');
      await page.fill('#secret','temporary-synthetic-value');
      await page.click('label[for=remember]');
      await page.click('#connect');
      await tick(page);
      await frozen(page,['secret','user','remember','endpoint','connect','by-login']);
      if (action === 'cancel') await page.click('#cancel-pair');
      else await visibility(page,false);
      await finish(page);
      if (action === 'hide') await visibility(page,true);
      await page.waitForSelector('#primary-action');
      const log = await commands(page);
      assert.ok(log.indexOf('cancelPair') > 0 && log.indexOf('cancelPair') < log.indexOf('pair'));
      assert.ok(!log.includes('acceptPair'));
      const s = await page.evaluate(()=>window.scene.current());
      assert.ok(!s.paired && !s.saved && !s.connecting);
    });
  }
  await scenario('first',async page => {
    await hold(page,'acceptPair');
    await page.click('#primary-action');
    await page.fill('#secret','temporary-synthetic-value');
    await page.click('#connect');
    await page.waitForFunction(()=>!!window.late.finish);
    await tick(page);
    await frozen(page,['cancel-pair','back','connect']);
    await page.keyboard.press('Escape');
    assert.match(await page.innerText('#connect'),/完成配对/);
    await finish(page);
    await page.waitForSelector('#start');
    assert.equal(await stage(page),'ready');
    assert.ok(!await page.isChecked('#basic'));
    assert.equal((await commands(page)).filter(n=>n==='acceptPair').length,1);
  });
  for (const action of ['stop','hide','escape','pause']) {
    await scenario('ready',async page => {
      await hold(page,'start');
      await page.click('#primary-action');
      await page.click('label[for=basic]');
      await page.click('label[for=allow-screen]');
      await page.click('#start');
      await tick(page);
      await frozen(page,['basic','allow-screen','allow-title','until','start','try-scope']);
      assert.equal(await page.innerText('#cancel'),'立即停发');
      if (action === 'stop') await page.click('#cancel');
      else if (action === 'hide') await visibility(page,false);
      else await page.keyboard.press(action === 'escape' ? 'Escape' : 'Control+.');
      await finish(page);
      if (action === 'hide') await visibility(page,true);
      await page.waitForSelector('#primary-action');
      assert.deepEqual((await commands(page)).filter(n=>n==='pause'||n==='start'),['pause','start']);
      assert.equal(await stage(page),'paused');
      assert.ok(!await page.evaluate(()=>window.scene.current().scope.screen));
    });
  }
  for (const kind of ['install','rollback']) {
    await scenario('ready',async page => {
      await hold(page,kind);
      await page.evaluate(()=>window.scene.replace({update:{phase:'verified',version:'2.0.1',issue:null,rollback:true}}));
      await page.click('#preferences');
      await page.click('#updates');
      await page.click('#'+kind);
      await page.click('#execute');
      await tick(page);
      await frozen(page,['execute','cancel','back']);
      await page.keyboard.press('Escape');
      await visibility(page,false);
      await visibility(page,true);
      await frozen(page,['execute','cancel','back']);
      assert.equal(await page.evaluate(()=>window.late.count),1);
      await finish(page,'integrity');
      await page.waitForSelector('#execute:enabled');
      assert.match(await page.innerText('#message'),/未通过完整性/);
      await page.click('#cancel');
      await page.waitForSelector('#'+kind);
    });
  }
  await scenario('protected',async page => {
    await page.click('#secondary');
    assert.equal(await page.locator('#bar #quick-pause').innerText(),'暂停分享');
    assert.equal(await page.locator('#basic-share').innerText(),'基础项');
    assert.equal(await page.locator('#basic-share').evaluate(el => el.closest('button')),null);
    await page.focus('#quick-pause');
    await tick(page);
    assert.equal(await page.evaluate(()=>document.activeElement.id),'quick-pause');
    await page.keyboard.press('Enter');
    await page.waitForSelector('#scene[data-stage="paused"]');
    assert.equal((await commands(page)).filter(k=>k==='pause').length,1);
  });
  await scenario('protected',async page => {
    await page.click('#secondary');
    await visibility(page,false);
    await page.evaluate(()=>window.scene.replace({stage:'expired',context:2,until:null}));
    await visibility(page,true);
    await page.waitForSelector('#basic-share',{state:'detached'});
    await page.waitForSelector('#quick-pause',{state:'hidden'});
    assert.match(await page.innerText('#content'),/当前没有发送/);
  });
  await scenario('protected',async page => {
    await page.evaluate(()=>window.scene.replace({until:window.scene.current().now+350}));
    await page.waitForFunction(()=>document.getElementById('line').innerText.includes('停发尚未确认'));
    assert.equal(await stage(page),'confirmed');
    assert.match(await page.innerText('#primary-action'),/暂停/);
    await page.click('#secondary');
    assert.match(await page.innerText('#overdue'),/手动暂停/);
    await tick(page);
    assert.equal((await commands(page)).filter(n=>n==='read').length,2);
    await page.evaluate(()=>window.scene.replace({stage:'expired',context:2,until:null}));
    assert.match(await page.innerText('#content'),/当前没有发送/);
  });
}
