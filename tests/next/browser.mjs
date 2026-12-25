// Static page routing is local and deny-by-default. No external requests.
import { chromium } from 'playwright-core';
import { build } from 'esbuild';
import { readFile, mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';

export const version = JSON.parse(await readFile('client/version.json','utf8')).version;
export const web = resolve('dist/next/web');
export const artifacts = resolve('dist/next-evidence');
export async function demoCode() {
  const result = await build({ entryPoints: ['tests/next/fixture.ts'], bundle:true, write:false, platform:'browser',
    define:{NEKO_VERSION:JSON.stringify(version)}, format:'iife', minify:true });
  return result.outputFiles[0].text;
}
export async function launch({fullRaster=false,fixedSampleTime=false} = {}) {
  const engine = process.env.CHROMIUM || (process.platform === 'linux' ? '/usr/bin/chromium' : '');
  // Pixel-exact comparisons need one consistent raster path for rounded edges.
  // Production, interaction and accessibility runs keep the browser defaults.
  const browser = await chromium.launch({
    ...(engine ? {executablePath:engine} : {channel:'chrome'}),
    args: fullRaster ? ['--disable-partial-raster'] : [],
  });
  const fixture = await demoCode();
  await mkdir(artifacts,{recursive:true});
  async function render(name, options = {}) {
    const {width=520,height=716,dpr=1,theme='light',forced=false,reduced=true,css=''} = options;
    const context = await browser.newContext({viewport:{width,height},deviceScaleFactor:dpr,timezoneId:'Asia/Shanghai',
      colorScheme:theme, forcedColors:forced ? 'active' : 'none', reducedMotion:reduced ? 'reduce':'no-preference',
      serviceWorkers:'block',locale:'zh-CN'});
    const page = await context.newPage();
    page.setDefaultTimeout(4500);
    const errors = [];
    page.on('pageerror',e => errors.push(e.message));
    page.on('console',e => { if (e.type() === 'error') errors.push(e.text().slice(0,200)); });
    await page.route('**/*',async route => {
      const url = new URL(route.request().url());
      if (url.origin !== 'http://neko.invalid' || !['/index.html','/app.css','/app.js'].includes(url.pathname)) {
        errors.push('unexpected resource'); return route.abort();
      }
      const file = web + url.pathname;
      return css && url.pathname === '/app.css' ?
        route.fulfill({contentType:'text/css',body:await readFile(file,'utf8') + '\n' + css}) :
        route.fulfill({path:file});
    });
    // For still-frame comparisons only, sample exactly at the synthetic
    // snapshot rather than late by a machine-dependent fraction of a second.
    // Leave animation frames, input timestamps and browser timers running.
    if (fixedSampleTime) await page.addInitScript(() => {
      const instant = Date.UTC(2026,7,22,6,35,20);
      Date.now = () => instant;
      performance.now = () => 0;
    });
    if (options.axe) await page.addInitScript({ path:resolve('node_modules/axe-core/axe.min.js') });
    await page.addInitScript({content:fixture});
    await page.goto('http://neko.invalid/index.html?' + new URLSearchParams({scene:name,theme}));
    await page.waitForSelector('#title');
    await page.evaluate(() => document.fonts.ready);
    return { page, context, errors };
  }
  return {browser,render};
}
