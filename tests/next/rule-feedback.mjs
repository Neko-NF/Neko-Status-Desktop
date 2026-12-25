import { strict as assert } from 'node:assert';

// Neither the host nor the mock retains a copy of the failed input.
export async function ruleFeedbackChecks(render) {
  async function scenario(fn) {
    const {page:p,context,errors} = await render('ready',{width:344,height:401});
    try { await fn(p); assert.deepEqual(errors,[]); }
    finally { await context.close(); }
  }
  const started = p=>p.evaluate(()=>window.scene.commands.includes('start'));
  const addRule = async p=>{
    await p.fill('#app-rule','Notes.exe');
    await p.press('#app-rule','Enter');
    await p.click('#finish-trial');
  };
  for (const outcome of ['leave','hide','lost']) {
    await scenario(async p=>{
      await p.evaluate(()=>{
        const send=window.neko.request;
        window.neko.request=c=>c.kind!=='rules' ? send(c) : new Promise((resolve,reject)=>{
          window.finishRule=lost=>lost ? reject(Error('reply lost')) : resolve({state:window.scene.current(),issue:'storage'});
        });
      });
      await p.click('#secondary');
      await addRule(p);
      await p.waitForFunction(()=>!!window.finishRule);
      if (outcome==='hide') {
        await p.evaluate(()=>{
          for (const hidden of [true,false]) {
            Object.defineProperty(document,'hidden',{configurable:true,value:hidden});
            document.dispatchEvent(new Event('visibilitychange'));
          }
        });
      } else await p.keyboard.press('Escape');
      await p.click('#primary-action');
      assert.equal(await p.locator('#start').count(),0);
      assert.match(await p.innerText('#message'),/正在保存排除名单/);
      await p.click('#preferences');
      await p.evaluate(lost=>window.finishRule(lost),outcome==='lost');
      assert.match(await p.innerText('#message'),/排除名单.*未确认/);
      await p.keyboard.press('Escape');
      assert.match(await p.innerText('#message'),/排除名单.*未确认/);
      assert.doesNotMatch(await p.innerText('body'),/Notes\.exe/);
      await p.click('#primary-action');
      await p.click('label[for=basic]');
      assert.ok(await p.isEnabled('#start'),'device status alone does not depend on foreground exclusions');
      await p.click('label[for=allow-title]');
      assert.ok(await p.isDisabled('#start'));
      assert.match(await p.innerText('#grant-summary'),/核对排除名单/);
      await p.click('#try-scope');
      assert.equal(await p.locator('[data-action=remove-rule]').count(),0);
      await p.keyboard.press('Escape');
      assert.ok(await p.isDisabled('#start'),'Escape is not a review');
      await p.click('#try-scope');
      await addRule(p);
      assert.ok(await p.isEnabled('#start'));
      assert.match(await p.innerText('#grant-summary'),/排除 1 个应用/);
      assert.equal(await started(p),false);
      await p.click('#start');
      assert.deepEqual(await p.evaluate(()=>window.scene.current().scope),{screen:false,title:true,excluded:['Notes.exe']});
    });
  }
  // A newly built renderer learns about the previous write from the host.
  await scenario(async p=>{
    await p.evaluate(()=>window.scene.replace({ruleSaveFailed:true,storageWarning:false}));
    await p.click('#primary-action');
    await p.click('label[for=basic]');
    await p.click('label[for=allow-screen]');
    assert.ok(await p.isDisabled('#start'));
    await p.click('#try-scope');
    assert.match(await p.innerText('#finish-trial'),/确认.*名单/);
    await p.click('#finish-trial');
    assert.ok(await p.isEnabled('#start'));
    assert.match(await p.innerText('#grant-summary'),/未排除应用/);
    await p.keyboard.press('Escape');
    await p.click('#primary-action');
    await p.click('label[for=basic]');
    await p.click('label[for=allow-screen]');
    assert.ok(await p.isDisabled('#start'),'a discarded review must not silently carry across grants');
    assert.equal(await started(p),false);
    await p.click('#try-scope');
    assert.ok(await p.evaluate(()=>document.activeElement.id==='rule-review'));
    await p.click('#finish-trial');
    await p.click('#start');
    const after=await p.evaluate(()=>window.scene.current());
    assert.ok(after.scope.screen && !after.scope.title && !after.ruleSaveFailed);
    assert.equal((await p.evaluate(()=>window.scene.commands)).filter(c=>c==='start').length,1);
  });
  await scenario(async p=>{
    await p.evaluate(()=>window.scene.replace({ruleSaveFailed:true}));
    await p.click('#secondary');
    assert.match(await p.innerText('#finish-trial'),/确认并保存名单/);
    await p.click('#finish-trial');
    await p.waitForSelector('#primary-action');
    assert.ok(await p.isHidden('#message'));
    assert.equal(await started(p),false);
    assert.equal(await p.evaluate(()=>window.scene.current().ruleSaveFailed),undefined);
  });
  await scenario(async p=>{
    await p.click('#primary-action');
    await p.click('label[for=basic]');
    await p.evaluate(()=>window.scene.replace({context:9}));
    await p.waitForSelector('#primary-action');
    assert.match(await p.innerText('#message'),/重新核对/);
    assert.equal(await started(p),false);
  });
}
