import { _electron } from 'playwright-core';
import { mkdtemp, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import assert from 'node:assert/strict';
import { app, html, inner, out, ready } from './browser.mjs';
import { pathToFileURL } from 'node:url';

const profile = await mkdtemp(join(out,'isolated-'));
const env = {...process.env, NEKO_WALKTHROUGH_TEST_HOME:profile};
delete env.ELECTRON_RUN_AS_NODE;
let instance;
try {
  instance = await _electron.launch({args:[resolve('scripts/walkthrough/file-window.cjs')],env,timeout:20000});
  const page = await instance.firstWindow();
  page.setDefaultTimeout(6000);
  await ready(page);
  assert.equal(page.url(),pathToFileURL(html).href);
  assert.equal(await app(page).locator('#title').innerText(),'只在本机');
  await page.click('#scene-offline');
  await ready(page);
  await app(page).locator('#retry').click();
  await app(page).locator('#scene[data-stage=confirmed]').waitFor();
  assert.equal(await inner(page).evaluate(()=>window.scene.current().receipts[0].screen),'retry');
  assert.equal(await instance.evaluate(()=>globalThis.rejected),0);
  console.log('Local file opened. Simulated recovery confirmed. No additional resource requests.');
} finally {
  if (instance) await instance.close();
  await rm(profile,{recursive:true,force:true,maxRetries:3});
}
