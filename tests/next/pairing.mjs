import { strict as assert } from 'node:assert';

// All commands terminate at the local fixture. Inspect names only.
export async function pairingChecks(render) {
  for (const storageWarning of [true,false]) {
    const {page:p,context,errors} = await render('first',{width:344,height:401});
    try {
      // Opening a recovered profile and saving unrelated settings both
      // require a fresh destination, even after the write warning is gone.
      await p.evaluate(warning=>window.scene.replace({storageWarning:warning,endpoint:warning?'https://old.example':''}),storageWarning);
      await p.click('#primary-action');
      assert.equal(await p.inputValue('#endpoint'),'');
      assert.match(await p.innerText('#pair-form'),/重新填写.*信任的服务地址/);
      await p.fill('#secret','synthetic-key');
      await p.click('#connect');
      assert.equal(await p.getAttribute('#endpoint','aria-invalid'),'true');
      assert.doesNotMatch(await p.innerText('body'),/old\.example/);
      assert.deepEqual(await p.evaluate(()=>window.scene.commands),['read']);
      await p.fill('#endpoint','https://chosen.example');
      assert.equal(await p.inputValue('#secret'),'');
      assert.equal(await p.innerText('#pair-target'),'https://chosen.example');
      assert.deepEqual(errors,[]);
    } finally { await context.close(); }
  }
  for (const [width,height] of [[344,401],[520,716]]) {
    const {page:p,context,errors} = await render('first',{width,height});
    try {
      await p.click('#primary-action');
      await p.click('#by-login');
      for (const address of ['https://status.example', 'https://' + ('w'.repeat(58)+'.').repeat(4)+'example',
        'https://not.example/?secret=do-not-repeat']) {
        await p.fill('#endpoint',address);
        await p.fill('#user','demo');
        await p.fill('#secret','local-sample');
        await p.locator('#content').evaluate(n=>{n.scrollTop=n.scrollHeight;});
        const shown = await p.innerText('#pair-target');
        if (!address.includes('?')) assert.equal(shown,address);
        else assert.doesNotMatch(shown,/do-not-repeat|not\.example/);
        assert.equal(await p.getAttribute('#connect','aria-describedby'),'pair-target');
        const visible = await p.evaluate(()=>['pair-target','connect','cancel-pair'].every(id=>{
          const el=document.getElementById(id),r=el.getBoundingClientRect();
          return r.top>=0 && r.bottom<=innerHeight && r.left>=0 && r.right<=innerWidth &&
            el.scrollHeight<=el.clientHeight+1 && el.scrollWidth<=el.clientWidth+1;
        }) && document.getElementById('content').clientHeight>=78);
        assert.ok(visible,'destination and submit controls must remain visible together');
      }
      assert.deepEqual(errors,[]);
    } finally {await context.close();}
  }
  for (const login of [false,true]) {
    const {page:p,context,errors} = await render('first',{width:344,height:401});
    try {
      const address = 'https://other.example';
      const synthetic = 'synthetic-only';
      const sent = () => p.evaluate(() => window.scene.commands.filter(c=>c==='pair').length);
      const focus = () => p.evaluate(() => document.activeElement.id);
      await p.click('#primary-action');
      if (login) {
        await p.click('#by-login');
        await p.fill('#user','visitor');
      }
      await p.fill('#secret',synthetic);
      await p.click('label[for=remember]');
      const original = await p.locator('#secret').elementHandle();
      const account = await p.locator('#user').elementHandle();
      await p.fill('#endpoint',address);
      assert.equal(await original.evaluate(n => n.isConnected || !!n.value),false);
      if (login) assert.equal(await account.evaluate(n => n.isConnected || !!n.value),false);
      await original.evaluate(n => { n.value = 'stale-write'; n.dispatchEvent(new Event('input',{bubbles:true})); });
      assert.equal(await p.inputValue('#secret'),'','new endpoint needs a new secret');
      assert.equal(await p.inputValue('#user'),'');
      assert.equal(await p.isChecked('#remember'),false);
      await p.press('#endpoint','Enter');
      assert.equal(await focus(),login ? 'user' : 'secret');
      if (login) {
        await p.fill('#user','visitor');
        await p.press('#user','Enter');
        assert.equal(await focus(),'secret');
        await p.fill('#secret',synthetic);
        await p.click('label[for=remember]');
        const old = await p.locator('#secret').elementHandle();
        await p.fill('#user','other');
        assert.equal(await old.evaluate(n => n.isConnected || !!n.value),false);
        assert.equal(await p.inputValue('#secret'),'','new account needs a new password');
        assert.equal(await p.isChecked('#remember'),false);
      }
      await p.click('#connect');
      assert.equal(await sent(),0);
      // An integration can replace a destination with no input event at all.
      // Catch that replacement immediately before submission.
      await p.fill('#secret',synthetic);
      await p.evaluate(id => { document.getElementById(id).value = id === 'user' ? 'another' : 'https://new.example'; },login ? 'user' : 'endpoint');
      await p.click('#connect');
      assert.equal(await sent(),0);
      assert.equal(await p.inputValue('#secret'),'');
      await p.fill('#secret',synthetic);
      await p.evaluate(id => {
        const clipboardData = new DataTransfer();
        clipboardData.setData('text/plain','first\u2028second');
        document.getElementById(id).dispatchEvent(new ClipboardEvent('paste',{clipboardData,bubbles:true,cancelable:true}));
      },login ? 'user' : 'endpoint');
      assert.equal(await p.inputValue('#secret'),'');
      assert.equal(await p.inputValue(login ? '#user' : '#endpoint'),'');
      assert.equal(await sent(),0);
      await p.fill('#endpoint',address);
      if (login) await p.fill('#user','visitor');
      await p.fill('#secret',synthetic);
      await p.press('#secret','Enter');
      await p.waitForSelector('#start');
      assert.equal(await sent(),1);
      assert.equal(await p.isChecked('#basic'),false);
      assert.deepEqual(errors,[]);
    } finally { await context.close(); }
  }
}
