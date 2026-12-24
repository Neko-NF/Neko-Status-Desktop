// Offline lab only. Read the already compiled renderer. Never copy fixtures
// into an app package and never alter the desktop's production CSP.
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(new URL('.', import.meta.url));
process.chdir(join(here, '../..'));
const { demoCode, web, version } = await import('../../tests/next/browser.mjs');
const text = async file => (await readFile(file, 'utf8')).replaceAll('\r\n','\n').trim();
const [html, app, styles, fixture, frame, desk, sheet, shell, mark] = await Promise.all([
  text(join(web,'index.html')), text(join(web,'app.js')), text(join(web,'app.css')), demoCode(),
  ...['frame.js','desk.js','desk.css','desk.html'].map(name => text(join(here,name))),
  text('client/assets/observatory.svg'),
]);
const body = html.match(/<body>([\s\S]*?)<\/body>/i)?.[1];
if (!body || !body.includes('id="surface"') || !app.includes('neko') || !styles.includes('--paper')) {
  throw new Error('Expected the compiled desktop. Run npm run build:next first.');
}
function inject(source, args) {
  for (const [key,value] of Object.entries(args)) {
    if (!source.includes('[[ ' + key + ' ]]')) throw new Error('Missing slot ' + key);
    source = source.replace('[[ ' + key + ' ]]', () => value);
  }
  return source;
}
const fingerprint = code => "'sha256-" + createHash('sha256').update(code).digest('base64') + "'";
function policy(scripts, css) {
  return [
    "default-src 'none'", "connect-src 'none'", "base-uri 'none'", "object-src 'none'",
    "form-action 'none'", "frame-src 'none'", "worker-src 'none'", "media-src 'none'",
    "img-src data:", 'script-src ' + scripts.map(fingerprint).join(' '),
    'style-src ' + css.map(fingerprint).join(' '),
  ].join('; ');
}
const runtime = inject(frame, { fixture:fixture.trim() }) + '\n' + app;
if (/<\/script/i.test(runtime + desk) || /<\/style/i.test(styles + sheet)) throw new Error('Unsafe raw element in renderer');
const inner = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta http-equiv="Content-Security-Policy" content="${policy([runtime],[styles])}">
  <meta name="color-scheme" content="light dark">
  <title>窗台 · 模拟设备</title>
  <style>${styles}</style>
</head>
<body>${body}<script>${runtime}</script></body>
</html>`;
// srcdoc inherits the parent's CSP. Both policies allow these exact script
// and style bytes only. The frame has a unique opaque origin.
const output = inject(shell, {
  policy:policy([desk,runtime],[sheet,styles]),
  icon:Buffer.from(mark).toString('base64'), sheet, version,
  content:inner.replaceAll('&','&amp;').replaceAll('<','&lt;'),
  desk,
});
const dir = 'dist/walkthrough';
await mkdir(dir,{recursive:true});
const target = join(dir,'Neko-Walkthrough.html');
await writeFile(target, output + '\n');
console.log(target, Buffer.byteLength(output), 'bytes');
