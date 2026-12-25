import { strict as assert } from 'node:assert';

export async function reconcileChecks(render) {
  async function visit(name,fn) {
    const {page,context,errors} = await render(name,{width:344,height:401});
    try { await fn(page); assert.deepEqual(errors,[]); }
    finally { await context.close(); }
  }
  const commands = page => page.evaluate(()=>window.scene.commands);
  await visit('ready',async p => {
    await p.evaluate(()=>{
      const send=window.neko.request;
      window.neko.request=async c=>c.kind==='start' ? new Promise(()=>{}) :
        c.kind==='pause' ? new Promise(resolve=>{window.commitPause=()=>resolve(send(c));}) : send(c);
    });
    await p.click('#primary-action');
    await p.click('label[for=basic]');
    await p.click('#start');
    await p.keyboard.press('Escape');
    assert.equal(await p.innerText('#title'),'正在确认停发');
    assert.ok(await p.isDisabled('#primary-action'));
    await p.keyboard.press('Control+Enter');
    assert.equal(await p.locator('#start').count(),0);
    await p.evaluate(()=>window.commitPause());
    await p.waitForSelector('#scene[data-stage=paused]');
    assert.equal(await p.innerText('#title'),'已暂停');
    assert.ok(await p.isEnabled('#primary-action'));
  });
  for (const action of ['Escape','cancel','hide']) {
    await visit('ready',async p => {
      await p.evaluate(()=>{
        const send=window.neko.request;
        window.neko.request=async c=>{
          if (c.kind==='start') return new Promise(resolve=>{window.resumeStart=()=>resolve(send(c));});
          if (c.kind==='pause' && !window.pauseFailed) { window.pauseFailed=true; throw Error(); }
          return send(c);
        };
      });
      await p.click('#primary-action');
      await p.click('label[for=basic]');
      await p.click('label[for=allow-screen]');
      await p.click('#start');
      if (action==='cancel') await p.click('#cancel');
      else if (action==='hide') await p.evaluate(()=>{
        for (const value of [true,false]) {
          Object.defineProperty(document,'hidden',{configurable:true,value});
          document.dispatchEvent(new Event('visibilitychange'));
        }
      });
      else await p.keyboard.press('Escape');
      await p.waitForFunction(()=>window.pauseFailed);
      assert.match(await p.innerText('#title'),/停发.*未确认/);
      assert.match(await p.innerText('#message'),/托盘/);
      assert.doesNotMatch(await p.innerText('#manage-text'),/全部关闭/);
      await p.click('#secondary');
      assert.match(await p.innerText('.lead'),/分享可能仍在继续/);
      assert.doesNotMatch(await p.innerText('.lead'),/当前未分享/);
      assert.ok(await p.isVisible('#quick-pause'));
      await p.keyboard.press('Escape');
      await p.click('#preferences');
      await p.keyboard.press('Escape');
      assert.match(await p.innerText('#primary-action'),/再次暂停/);
      await p.evaluate(()=>window.resumeStart());
      await p.waitForFunction(()=>window.scene.current().stage==='sending');
      assert.match(await p.innerText('#title'),/停发.*未确认/);
      await p.click('#primary-action');
      await p.waitForSelector('#scene[data-stage=paused]');
      assert.match(await p.innerText('#title'),/已暂停/);
      assert.doesNotMatch(await p.textContent('#message'),/仍在继续/);
      assert.deepEqual((await commands(p)).filter(k=>k==='start'||k==='pause'),['start','pause']);
    });
  }
  for (const lost of ['answer','answer-and-event']) {
    await visit('first',async p=>{
      await p.evaluate(kind=>{
        const send=window.neko.request;
        window.neko.request=async c=>{
          if (c.kind!=='acceptPair') return send(c);
          if (kind==='answer') await send(c);
          else {
            const committed=await send(c);
            // Lose the return and simulate no usable snapshot until a read.
            window.scene.replace({paired:false,connecting:false,saved:false,stage:'local'});
            window.neko.request=async next=>{
              if (next.kind==='read') {
                const {paired,saved,stage,context}=committed.state;
                window.scene.replace({paired,saved,stage,context});
              }
              return send(next);
            };
          }
          throw Error();
        };
      },lost);
      await p.click('#primary-action');
      await p.fill('#secret','synthetic-device-key');
      await p.click('label[for=remember]');
      await p.click('#connect');
      await p.waitForSelector('#scene[data-stage=ready]');
      assert.match(await p.innerText('#message'),/已配对.*未开始分享/);
      assert.equal(await p.locator('#secret').count(),0);
      assert.equal(await p.evaluate(()=>window.scene.current().saved),true);
      assert.equal((await commands(p)).filter(k=>k==='pair'||k==='acceptPair').length,2);
      assert.ok(!(await commands(p)).includes('start'));
    });
  }
  await visit('protected',async p=>{
    await p.click('#secondary');
    await p.evaluate(()=>window.scene.replace({stage:'denied',issue:'denied',context:5,until:null,nextAt:null}));
    await p.waitForSelector('#scene[data-stage=denied]');
    assert.match(await p.innerText('#primary-action'),/处理配对/);
    assert.equal(await p.locator('#withdraw,#revoke-screen,#revoke-title').count(),0);
    assert.ok(!(await commands(p)).includes('withdraw'));
  });
  await visit('protected',async p=>{
    await p.evaluate(()=>{
      const send=window.neko.request;
      window.neko.request=async c=>{
        const reply=await send(c);
        if (c.kind!=='withdraw') return reply;
        return new Promise(resolve=>{window.releaseWithdraw=()=>resolve(reply);});
      };
    });
    await p.click('#secondary');
    await p.click('#withdraw');
    await p.waitForFunction(()=>!!window.releaseWithdraw);
    await p.keyboard.press('Escape');
    await p.click('#primary-action');
    await p.click('label[for=basic]');
    await p.click('label[for=allow-screen]');
    await p.click('#start');
    await p.waitForSelector('#scene[data-stage="sending"],#scene[data-stage="confirmed"]');
    await p.evaluate(()=>window.releaseWithdraw());
    assert.equal(await p.evaluate(()=>window.scene.current().scope.screen),true);
    assert.doesNotMatch(await p.innerText('#message'),/停止|撤回/);
    assert.match(await p.innerText('#scope-screen'),/16 × 10/);
  });
  await visit('ready',async p=>{
    await p.evaluate(()=>{
      const send=window.neko.request;
      window.neko.request=c=>c.kind==='forget' ? new Promise(resolve=>{
        window.releaseForget=()=>resolve(send(c));
      }) : send(c);
    });
    await p.click('#preferences');
    await p.click('#forget');
    await p.click('#forget-now');
    await p.waitForFunction(()=>!!window.releaseForget);
    await p.keyboard.press('Escape');
    assert.ok(await p.isVisible('#forget'));
    await p.evaluate(()=>window.releaseForget());
    await p.waitForSelector('#pair');
    assert.equal(await p.locator('#forget').count(),0);
    assert.doesNotMatch(await p.innerText('#content'),/已在本机加密保存/);
    assert.equal(await p.evaluate(()=>window.scene.current().saved),false);
  });
  await visit('old',async p=>{
    await p.click('#preferences');
    assert.equal(await p.locator('#pair').count(),0);
    await p.click('#import');
    await p.click('#recheck');
    await p.keyboard.press('Escape');
    await p.click('#pair');
    await p.fill('#secret','synthetic-key');
    await p.evaluate(()=>window.scene.replace({previous:'running'}));
    await p.waitForSelector('#recheck');
    assert.equal(await p.locator('#secret').count(),0);
    await p.keyboard.press('Escape');
    assert.equal(await p.locator('#secret').count(),0);
    assert.ok(!(await commands(p)).includes('pair'));
  });
}
