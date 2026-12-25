// From the project root, run "node scripts/next.mjs web" first.
// Use the real UI with an offline fixture. No CSS overrides or baseline writes.
import assert from 'node:assert/strict';
import { launch } from '../../tests/next/browser.mjs';

const { browser, render } = await launch();
const failures = [];
let notices = 0, pauses = 0;

function inspect(scene) {
  const node = id => document.getElementById(id);
  const rect = id => node(id).getBoundingClientRect();
  const area = rect('content');
  function gap(id, top = area.top, bottom = area.bottom) {
    const r = rect(id);
    if (!r.height || !r.width) return -Infinity;
    return Math.min(r.top - top, bottom - r.bottom, r.left, innerWidth - r.right);
  }
  const issues = [];
  const minimum = Math.min(...['line-screen', 'line-base', 'line-title'].map(id => gap(id)));
  if (minimum < 0) issues.push('permission clipped');
  if (scene === 'old' && gap('attention') < 0) issues.push('warning clipped');
  if (scene === 'denied' && gap('message', 0, innerHeight) < 0) issues.push('confirmation clipped');
  if (gap('title') < 0 || gap('line') < 0) issues.push('status clipped');
  for (const id of ['last', 'primary-action', 'secondary']) {
    if (gap(id, 0, innerHeight) < 0) issues.push(id + ' clipped');
  }
  const url = rect('destination');
  if (scene === 'protected' && !url.height) issues.push('destination missing');
  if (url.height && url.top < area.bottom && url.bottom > area.bottom) issues.push('partial destination');
  const content = node('content');
  if (content.scrollTop || content.scrollWidth > content.clientWidth || document.body.scrollWidth > innerWidth) {
    issues.push('scrolled or horizontally overflowing');
  }
  const boxes = {};
  if (scene === 'protected') {
    for (const id of ['last', 'primary-action', 'secondary', 'plot-cpu', 'plot-used']) {
      const r = rect(id);
      boxes[id] = [r.x, r.y, r.width, r.height];
    }
  }
  return { minimum, issues, boxes };
}

function record(width, scene, height, issues) {
  if (!issues.length) return;
  const detail = issues.join(', ');
  const last = failures.at(-1);
  if (last?.width === width && last.scene === scene && last.detail === detail && last.end === height - 1) {
    last.end = height;
  } else failures.push({ width, scene, start: height, end: height, detail });
}

async function sweep(width, scene) {
  const { context, page, errors } = await render(scene, { width, height: 401 });
  try {
    // Hold the confirmation open even when the machine is slow.
    await page.clock.install({ time: new Date('2026-08-22T06:35:20Z') });
    await page.clock.pauseAt(new Date('2026-08-22T06:35:21Z'));
    const before = new Map();
    if (scene === 'old') {
      await page.evaluate(() => window.scene.replace({ previous: 'running' }));
      assert.equal(await page.innerText('#title'), '本版本未分享');
    } else if (scene === 'denied') {
      await page.getByRole('button', { name: '处理配对' }).click();
      // Choose a distinct point on the confirmation, not the first button's
      // centre where two clicks are deliberately treated as one action.
      await page.getByRole('button', { name: '移除本机配对' }).click({position:{x:20,y:20}});
      assert.equal(await page.innerText('#message'), '已移除本机配对。');
    } else {
      for (let height = 401; height <= 700; height++) {
        await page.setViewportSize({ width, height });
        const row = await page.evaluate(inspect, scene);
        before.set(height, row.boxes);
        record(width, 'active', height, row.issues);
      }
      await page.keyboard.press('Control+Period');
      assert.equal(await page.innerText('#title'), '已暂停');
      assert.equal(await page.innerText('#line'), '不会自动恢复分享');
      assert.equal(await page.innerText('#announce'), '已暂停');
      assert.ok(await page.isHidden('#message'));
    }
    let minimum = Infinity;
    for (let height = 401; height <= 700; height++) {
      await page.setViewportSize({ width, height });
      const row = await page.evaluate(inspect, scene);
      minimum = Math.min(minimum, row.minimum);
      if (scene === 'protected') {
        pauses++;
        for (const [id, box] of Object.entries(row.boxes)) {
          if (box.some((v, i) => v !== before.get(height)[id][i])) row.issues.push(id + ' moved');
        }
      } else notices++;
      record(width, scene, height, row.issues);
    }
    console.log(width, scene, 'minimum clearance', minimum.toFixed(2), 'CSS px');
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
}

try {
  for (const width of [344, 360, 520]) {
    for (const scene of ['old', 'denied', 'protected']) await sweep(width, scene);
  }
  console.log(notices + ' notice layouts, ' + pauses + ' before/after pause comparisons');
  assert.deepEqual(failures, []);
} finally { await browser.close(); }
