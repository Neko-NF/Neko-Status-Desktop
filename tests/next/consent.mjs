import { strict as assert } from 'node:assert';

export async function consentChecks(render) {
  // At 344 × 401 a user can return from a trial with the real scope
  // scrolled completely off screen. The last line must describe the grant.
  for (const options of [
    {width:320,height:360,forced:true}, {width:344,height:401,theme:'dark'},
    {width:520,height:716,dpr:1.5}, {width:930,height:640},
  ]) {
    const {page:p,context,errors} = await render('ready',options);
    async function summary(expected,enabled) {
      const result = await p.evaluate(()=>{
        const start = document.getElementById('start');
        const name = start.getAttribute('aria-describedby');
        const note = name && document.getElementById(name);
        if (!note) return {};
        const a = note.getBoundingClientRect(), b = start.getBoundingClientRect();
        const box = document.getElementById('content').getBoundingClientRect();
        return {line:note.innerText,enabled:!start.disabled,announced:note.getAttribute('role'),
          visible:box.bottom <= a.top && box.height >= 80 && a.height > 0 && a.bottom <= b.top &&
            b.bottom <= innerHeight && a.left >= 0 && a.right <= innerWidth && note.scrollWidth <= note.clientWidth};
      });
      assert.deepEqual(result,{line:expected,enabled,announced:'status',visible:true},JSON.stringify(options));
    }
    try {
      if (options.width===930) await p.evaluate(()=>window.scene.replace({legacy:'dismissed'}));
      await p.click('#primary-action');
      if (options.width===930) assert.match(await p.innerText('#content'),/尚未导入旧版排除名单/);
      assert.equal(await p.locator('label[for=allow-screen]').evaluate(n=>getComputedStyle(n).opacity),'1');
      await summary('先勾选设备状态，再按需选择标题和截图。',false);
      await p.click('label[for=basic]');
      await summary('仅设备状态 · 至暂停或退出',true);
      await p.click('label[for=allow-screen]');
      await summary('状态、截图 · 未排除应用 · 至暂停或退出',true);
      await p.click('#try-scope');
      await p.click('label[for=test-title]');
      await p.click('label[for=test-screen]');
      await p.fill('#app-rule','Notes.exe');
      await p.press('#app-rule','Enter');
      await p.click('#finish-trial');
      assert.equal(await p.isChecked('#allow-title'),false);
      assert.equal(await p.isChecked('#allow-screen'),true);
      await summary('状态、截图 · 排除 1 个应用 · 至暂停或退出',true);
      await p.click('label[for=allow-title]');
      await p.selectOption('#until','15');
      await p.evaluate(()=>document.getElementById('content').scrollTo(0,10000));
      await summary('状态、标题、截图 · 排除 1 个应用 · 15 分钟后停',true);
      await p.click('label[for=basic]');
      await summary('先勾选设备状态，再按需选择标题和截图。',false);
      await p.click('label[for=basic]');
      await summary('仅设备状态 · 保存 1 条排除规则 · 15 分钟后停',true);
      await p.click('label[for=allow-title]');
      await summary('状态、标题 · 排除 1 个应用 · 15 分钟后停',true);
      await p.click('#start');
      const state = await p.evaluate(()=>window.scene.current());
      assert.deepEqual(state.scope,{title:true,screen:false,excluded:['Notes.exe']});
      assert.equal(state.until - state.now,900000);
      assert.deepEqual(errors,[]);
    } finally { await context.close(); }
  }
}
