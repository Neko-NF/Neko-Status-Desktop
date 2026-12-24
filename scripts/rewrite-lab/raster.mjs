import { writeFile, mkdtemp } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { launch } from '../../tests/next/browser.mjs';
import assert from 'node:assert/strict';

const dir=await mkdtemp('/tmp/raster-');
const all={};
for (const flags of ['', '--disable-partial-raster', '--disable-gpu-rasterization --disable-partial-raster',
  '--disable-partial-raster --disable-threaded-scrolling', '--disable-partial-raster --disable-composited-antialiasing']) {
  const runner=dir+'/measure';
  await writeFile(runner,'#!/bin/sh\nexec /usr/bin/chromium '+flags+' "$@"\n',{mode:0o700});
  process.env.CHROMIUM=runner;
  const {browser,render}=await launch();
  const counts={};
  try {
    for (let i=0;i<10;i++) for (const width of [344,610]) {
      const {page,context,errors}=await render('first',{width,height:401});
      await page.click('#secondary');
      for (const v of ['regular','notes']) {
        await page.locator('[data-action=example][data-value='+v+']').press('Space');
        await page.locator('#simulation[aria-busy=false]').waitFor();
      }
      assert.match(await page.innerText('#example-note'), /Notes\.exe/);
      const print=async id=>{
        const png=await page.screenshot();
        const hash=createHash('sha256').update(png).digest('hex').slice(0,12);
        const bucket=counts[width+'-'+id]??={};
        bucket[hash]=(bucket[hash]||0)+1;
      };
      await page.evaluate(()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done))));
      await print('final');
      await print('again');
      assert.deepEqual(errors,[]);
      await context.close();
    }
    console.log('Repeatability:',flags,JSON.stringify(counts));
    all[flags]=counts;
  } finally { await browser.close(); }
}
assert.ok(Object.values(all).some(c=>Object.values(c).every(v=>Object.keys(v).length===1)));
