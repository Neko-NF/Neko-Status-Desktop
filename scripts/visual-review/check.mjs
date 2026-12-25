// From the project root, run "node scripts/next.mjs web" before this check.
// The reviewed PNGs are read-only. Failed runs retain their actual frames for review.
import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { launch } from '../../tests/next/browser.mjs';

assert.equal(process.argv.length, 2, 'This check has no update or filter options.');
for (const asset of ['index.html', 'app.css', 'app.js']) {
  await access('dist/next/web/' + asset).catch(() => {
    throw Error('Missing Web bundle. First run node scripts/next.mjs web.');
  });
}
const reference = 'docs/rewrite/evidence/window/';
const intents = JSON.parse(await readFile('tests/next/intents.json', 'utf8'));
const small = { width: 344, height: 401 };
const compact = { width: 360, height: 440 };
await mkdir('dist/visual-review', { recursive: true });
const out = await mkdtemp('dist/visual-review/run-');
console.log(out);
const { browser, render } = await launch({ fullRaster: true, fixedSampleTime: true });
const report = { chromium: browser.version(), history: [], checks: [] };

// Decode both images in the same isolated blank page. No masks, channel tolerance,
// resizing or anti-aliasing exceptions. Bounds include both endpoints.
async function compare([left, right]) {
  async function decode(png) {
    const image = new Image();
    image.src = 'data:image/png;base64,' + png;
    await image.decode();
    const canvas = new OffscreenCanvas(image.width, image.height);
    const ctx = canvas.getContext('2d');
    ctx.drawImage(image, 0, 0);
    return ctx.getImageData(0, 0, image.width, image.height);
  }
  const [a, b] = await Promise.all([decode(left), decode(right)]);
  const { width, height } = a;
  if (width !== b.width || height !== b.height) {
    throw Error('Size changed from ' + width + 'x' + height + ' to ' + b.width + 'x' + b.height);
  }
  let changed = 0, x0 = width, y0 = height, x1 = -1, y1 = -1;
  const first = new Uint32Array(a.data.buffer), second = new Uint32Array(b.data.buffer);
  for (let i = 0; i < first.length; i++) {
    if (first[i] === second[i]) continue;
    const x = i % width, y = Math.floor(i / width);
    x0 = Math.min(x0, x); y0 = Math.min(y0, y);
    x1 = Math.max(x1, x); y1 = Math.max(y1, y);
    changed++;
  }
  return { width, height, changed, bounds: changed ? [x0, y0, x1, y1] : null };
}

const baseline = id => readFile(reference + id + '.png', 'base64');
async function capture(page, id) {
  await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
  const actual = await page.screenshot({ path: out + '/' + id + '.png' });
  const result = await inspector.evaluate(compare, [await baseline(id), actual.toString('base64')]);
  report.checks.push({ id, ...result });
  if (result.changed) console.error(id, result);
}

async function run(scene, options, exercise) {
  const { page, context, errors } = await render(scene, options);
  try {
    await exercise(page);
    assert.deepEqual(errors, [], scene);
  } finally { await context.close(); }
}

async function review(id, theme, size = {}) {
  const [, scene, route, ...terms] = intents.find(row => row[0] === id);
  await run(scene, { theme, ...size }, async page => {
    if (route !== 'home') for (const step of route.split(' ')) {
      await page.click(['basic', 'allow-screen'].includes(step) ? 'label[for="' + step + '"]' : '#' + step);
    }
    await capture(page, [id, theme, size.width].filter(Boolean).join('-'));
    const text = await page.innerText('body');
    for (const term of terms) assert.ok(text.includes(term), id + ' missing ' + term);
  });
}

// Exercise the actual tab order, never set focus by script.
async function tabTo(page, target) {
  for (let i = 0; i < 15; i++) {
    await page.keyboard.press('Tab');
    if (await page.evaluate(() => document.activeElement.id) === target) return;
  }
  assert.fail('Keyboard could not reach ' + target);
}

const inspector = await browser.newPage();
try {
  // Historical changes are evidence of design iterations, separate from the pass criterion.
  for (const [before, after] of [
    ['pass1/long-name', 'pass2/long-name'],
    ['pass1/service-unreachable', 'pass2/service-unreachable'],
    ['pass2/long-name', 'pass3/long-name'],
    ['pass2/conflicting-application', 'pass3/conflicting-application'],
    ['pass3/long-name', 'long-name-light-360'],
    ['before-fix/check-running-agent', 'check-running-agent-light-344'],
    ['before-fix/expand-address', 'expand-address-light-344'],
    ['before-fix/data-stale-light', 'data-stale-light'],
    ['before-fix/migration-light', 'migration-light'],
    ['before-fix/migration-before-network', 'migration-light'],
    ['before-fix/trial-example-light', 'trial-example-light'],
    ['before-fix/consent-default-light', 'consent-default-light'],
    ['before-fix/consent-selected-light', 'consent-selected-light'],
    ['before-fix/slow-consent-light', 'slow-consent-light'],
    ['before-fix/choose-screen-focus-light-344', 'choose-screen-focus-light-344'],
    ['before-fix/migration-other-dark-344', 'migration-other-dark-344'],
    ['before-fix/pause-by-key', 'pause-by-key-light-344'],
    ['before-fix/pause-at-breakpoint', 'pause-by-key-light-421'],
    ['before-fix/overnight-light-581', 'overnight-light-581'],
    ['image-not-saved-dark-1040', 'image-error-dark-1040'],
  ]) {
    const result = await inspector.evaluate(compare, [await baseline(before), await baseline(after)]);
    assert.ok(result.changed > 0, 'Expected distinct historical frames for ' + before);
    report.history.push({ before, after, ...result });
  }
  for (const id of ['read-current', 'consent-default', 'consent-selected', 'trial-example',
    'authorization-rejected', 'time-ended', 'stopped', 'prior-ack', 'slow-consent']) await review(id, 'light');
  for (const [theme, size] of [['light', { width: 520, height: 716 }], ['dark', small]]) {
    await run('first', { theme, ...size }, async page => {
      await page.click('#primary-action');
      await page.click('#by-login');
      await page.fill('#user', 'demo');
      await page.fill('#secret', 'local-sample');
      await page.locator('#secret').evaluate(n => n.scrollIntoView({ block: 'center' }));
      assert.equal(await page.innerText('#pair-target'), 'https://status.example');
      await capture(page, 'pair-login-' + theme + '-' + size.width);
    });
  }
  for (const width of [344,610]) {
    await run('first', {width,height:401}, async page => {
      await page.click('#secondary');
      await page.locator('[data-action=example][data-value=regular]').press('Space');
      await page.locator('[data-action=example][data-value=notes]').press('Space');
      await page.locator('#simulation[aria-busy=false]').waitFor();
      assert.match(await page.innerText('#example-note'), /Notes\.exe/);
      await capture(page, 'trial-focus-' + width);
    });
  }
  await review('data-stale', 'light');
  await review('migration', 'light');
  await review('migration-preview', 'light');
  await review('migration-other', 'dark');
  await review('migration-other', 'dark', small);
  for (const id of ['read-current', 'service-unreachable', 'withdraw-choice', 'no-delivery']) await review(id, 'dark');
  await review('read-current', 'light', { width: 1280, height: 840 });
  await review('image-error', 'dark', { width: 1040, height: 750 });
  await review('long-name', 'light', compact);
  await run('overnight', { width: 360, height: 581 }, p => capture(p, 'overnight-light-581'));
  await run('old', small, async p => {
    await p.evaluate(() => window.scene.replace({ previous: 'running' }));
    await capture(p, 'check-running-agent-light-344');
  });
  await run('long', small, async p => {
    await p.getByRole('button', { name: '查看完整服务地址' }).click();
    await capture(p, 'expand-address-light-344');
  });
  await run('offline', { ...small, forced: true }, async p => {
    await tabTo(p, 'retry');
    await capture(p, 'retry-contrast-light-344');
  });
  await run('offline', compact, async p => {
    await capture(p, 'service-unreachable-light-360');
    await tabTo(p, 'retry');
    await p.keyboard.press('Enter');
    await p.waitForFunction(() => window.scene.current().stage === 'confirmed');
    const [sent, previous] = await p.evaluate(() => window.scene.current().receipts);
    assert.deepEqual([sent.title, sent.screen, previous.outcome], ['retry', 'retry', 'unknown']);
    await capture(p, 'reconnect-safely-light-360');
  });
  await run('ready', small, async p => {
    await p.keyboard.press('Control+Enter');
    for (const id of ['basic', 'allow-screen']) {
      await tabTo(p, id);
      await p.keyboard.press('Space');
    }
    assert.deepEqual(await p.evaluate(() => window.scene.commands), ['read']);
    await capture(p, 'choose-screen-focus-light-344');
  });
  const breakpoint = { width: 360, height: 421 };
  await run('denied', breakpoint, async p => {
    // The two actions can occupy the same position on this short screen.
    // A double-click must stop at review. Deliberately click another point
    // on the button after checking that the pairing is intact.
    await p.getByRole('button', { name: '处理配对' }).dblclick();
    assert.deepEqual(await p.evaluate(() => window.scene.commands), ['read']);
    assert.ok(await p.evaluate(() => window.scene.current().paired));
    await p.getByRole('button', { name: '移除本机配对' }).click({position:{x:20,y:20}});
    assert.equal(await p.innerText('#message'), '已移除本机配对。');
    await capture(p, 'unpair-confirmed-light-421');
  });
  for (const [size, suffix] of [[small, '344'], [breakpoint, '421']]) {
    await run('protected', size, async p => {
      await p.keyboard.press('Control+Period');
      await p.waitForSelector('#scene[data-stage="paused"]');
      assert.ok(await p.isHidden('#message'));
      assert.equal(await p.evaluate(() => window.scene.current().stage), 'paused');
      await capture(p, 'pause-by-key-light-' + suffix);
      await p.keyboard.press('Control+Enter');
      assert.ok(await p.isDisabled('#start'));
      assert.equal(await p.locator('input[type=checkbox]:checked').count(), 0);
    });
  }
  await run('protected', small, async p => {
    await tabTo(p, 'secondary');
    await p.keyboard.press('Enter');
    await tabTo(p, 'revoke-screen');
    await capture(p, 'withdraw-screen-focus-light-344');
    await p.keyboard.press('Enter');
    await capture(p, 'withdraw-screen-done-light-344');
    const { stage, scope } = await p.evaluate(() => window.scene.current());
    assert.deepEqual([stage, scope.title, scope.screen], ['confirmed', true, false]);
    await p.keyboard.press('Escape');
    await capture(p, 'review-remaining-light-344');
  });
  console.log(report.checks.length + ' current frames, ' + report.history.length + ' historical comparisons');
  assert.deepEqual(report.checks.filter(row => row.changed), [], 'Review each changed frame in ' + out);
} finally {
  await browser.close();
  await writeFile(out + '/review.json', JSON.stringify(report, null, 2) + '\n');
}
