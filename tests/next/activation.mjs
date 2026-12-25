import { strict as assert } from 'node:assert';

// Each run uses the in-memory host. No real credential, permission or rule is changed.
export async function activationChecks(render) {
  async function visit(name,options,fn) {
    const {page,context,errors} = await render(name,options);
    try {
      await fn(page);
      assert.deepEqual(errors,[]);
    } finally { await context.close(); }
  }
  const commands = p => p.evaluate(() => window.scene.commands);
  const screen = p => p.locator('#surface').getAttribute('data-page');
  async function holdEnter(p) {
    for (let i=0;i<5;i++) await p.keyboard.down('Enter');
    await p.keyboard.up('Enter');
  }
  for (const name of ['denied','locked','protected','paused']) {
    await visit(name,{},async p => {
      const pairing = name === 'denied' || name === 'locked';
      const before = await p.evaluate(() => window.scene.current());
      await p.dblclick(pairing ? '#primary-action' : '#secondary');
      assert.equal(await screen(p),pairing ? 'forget' : 'access',name);
      assert.equal(await p.evaluate(()=>document.activeElement.id),'title',name);
      await p.keyboard.press('Enter');
      assert.deepEqual(await commands(p),['read'],name);
      assert.deepEqual(await p.evaluate(() => window.scene.current()),before);
      // Keyboard and assistive activation do not have to wait for a timer.
      const action = pairing ? 'forget-now' : 'withdraw';
      await p.focus('#'+action);
      await p.keyboard.press('Enter');
      assert.deepEqual(await commands(p),['read',pairing ? 'forget' : 'withdraw']);
    });
  }
  for (const [width,height] of [[344,401],[520,716],[930,715]]) {
    await visit('ready',{width,height},async p => {
      await p.click('#primary-action');
      await p.click('label[for=basic]');
      await p.click('label[for=allow-screen]');
      for (const gesture of ['double','two-taps','held-enter']) {
        await p.click('#try-scope');
        if (gesture === 'double') {
          await p.fill('#app-rule','Notes.exe');
          await p.click('#append-rule');
        }
        if (gesture === 'held-enter') {
          await p.focus('#finish-trial');
          await holdEnter(p);
        } else if (gesture === 'two-taps') {
          // Two independent pointer clicks can both carry detail=1.
          const {x,y,width:w,height:h} = await p.locator('#finish-trial').boundingBox();
          await p.mouse.click(x+w/2,y+h/2);
          await p.mouse.click(x+w/2,y+h/2);
        } else await p.dblclick('#finish-trial');
        assert.equal(await screen(p),'scope',gesture+' at '+width);
        if (gesture !== 'held-enter') {
          assert.notEqual(await p.evaluate(()=>document.activeElement.id),'start');
          await p.keyboard.press('Enter');
        }
        assert.ok(await p.isChecked('#allow-screen'));
        assert.ok(!(await commands(p)).includes('start'));
        assert.equal(await p.evaluate(()=>window.scene.current().stage),'ready');
      }
      await p.click('#start');
      assert.equal((await commands(p)).filter(k=>k==='start').length,1);
      assert.deepEqual(await p.evaluate(()=>window.scene.current().scope),
        {title:false,screen:true,excluded:['Notes.exe']});
      await p.click('#primary-action');
      assert.equal(await p.evaluate(()=>window.scene.current().stage),'paused');
    });
  }
  for (const gesture of ['double','held-enter']) {
    await visit('ready',{},async p => {
      await p.evaluate(() => window.scene.replace({scope:{title:false,screen:false,
        excluded:['Notes.exe','Finance.exe','Private.exe','Wallet.exe']}}));
      await p.click('#secondary');
      const first = p.locator('[data-action=remove-rule]').first();
      if (gesture === 'double') await first.dblclick();
      else { await first.focus(); await holdEnter(p); }
      assert.deepEqual(await p.locator('#rules bdi').allTextContents(),
        ['Finance.exe','Private.exe','Wallet.exe']);
      await first.focus();
      await p.keyboard.press('Enter');
      assert.deepEqual(await p.locator('#rules bdi').allTextContents(),['Private.exe','Wallet.exe']);
    });
  }
  await visit('protected',{},async p => {
    await p.dblclick('#primary-action');
    assert.deepEqual(await commands(p),['read','pause']);
    assert.equal(await screen(p),'home');
    assert.equal(await p.evaluate(()=>window.scene.current().stage),'paused');
  });
  await visit('protected',{},async p => {
    await p.dblclick('#preferences');
    assert.equal(await screen(p),'preferences');
    assert.deepEqual(await commands(p),['read']);
    await p.click('#quick-pause');
    assert.equal(await p.evaluate(()=>window.scene.current().stage),'paused');
  });
  await visit('first',{width:344,height:401},async p => {
    await p.click('#primary-action');
    await p.fill('#secret','fixture-key');
    await p.click('#connect');
    await p.waitForSelector('#start');
    assert.deepEqual(await commands(p),['read','pair','acceptPair']);
    assert.ok(await p.isDisabled('#start'));
  });
}
