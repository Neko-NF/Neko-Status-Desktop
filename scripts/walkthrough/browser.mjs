// Load the exact standalone bytes with the network off. This also works
// on managed CI machines where Chromium blocks navigating to file: URLs.
import assert from 'node:assert/strict';
import { readFile, mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

process.chdir(fileURLToPath(new URL('../..', import.meta.url)));
export const out = resolve('dist/walkthrough');
export const html = join(out,'Neko-Walkthrough.html');
export const proof = join(out,'proof');
export const app = page => page.frameLocator('iframe');
export const inner = page => page.frames().find(frame => frame.parentFrame());
export const settle = page => page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
export async function ready(page) {
  await page.locator('#loading').waitFor({state:'hidden'});
  await app(page).locator('#title').waitFor();
  await inner(page).evaluate(()=>document.fonts.ready);
  await settle(page);
}

export async function launch() {
  const binary = process.env.CHROMIUM || (process.platform === 'linux' ? '/usr/bin/chromium' : '');
  const artifact = await readFile(html,'utf8');
  await mkdir(proof,{recursive:true});
  const browser = await chromium.launch(binary ? { executablePath:binary } : {channel:'chrome'});
  const failures = [];
  async function open(width=1280,height=840,theme='light',extra={}) {
    const context = await browser.newContext({
      viewport:{width,height}, colorScheme:theme, deviceScaleFactor:1, timezoneId:'Asia/Shanghai',
      serviceWorkers:'block', reducedMotion:'reduce', locale:'zh-CN', offline:true,...extra,
    });
    await context.route('**/*', route => {
      failures.push('Unexpected resource request');
      return route.abort();
    });
    const page = await context.newPage();
    page.setDefaultTimeout(4500);
    page.on('pageerror', error => failures.push(error.name));
    page.on('console', message => {
      if (message.type() === 'error' && !message.text().includes('data:text/plain,probe')) {
        failures.push(message.text().slice(0,100));
      }
    });
    page.on('popup', () => failures.push('Unexpected new window'));
    page.on('download', () => failures.push('Unexpected download'));
    await page.setContent(artifact);
    await ready(page);
    assert.equal(await page.evaluate(() => navigator.onLine),false);
    return page;
  }
  return {browser,open,verify:()=>assert.deepEqual(failures,[])};
}
