'use strict';

const assert = require('node:assert/strict');

// Same BGRA rule as compareImages in tests/visual/electron-visual-app.js.
// Keep a separate count for non-identical pixels below the original threshold.
const channelThreshold = 24;
const maxRatio = 0.01;

function comparePixels(a, b, width, height) {
  assert.ok(Number.isInteger(width) && width > 0 && Number.isInteger(height) && height > 0);
  const total = width * height;
  assert.equal(a.length, total * 4, 'Unexpected source pixel format');
  assert.equal(b.length, total * 4, 'Unexpected target pixel format');
  let changed = 0;
  let any = 0;
  let x0 = width, y0 = height, x1 = 0, y1 = 0;
  for (let n = 0; n < a.length; n += 4) {
    const delta = Math.max(
      Math.abs(a[n] - b[n]),
      Math.abs(a[n + 1] - b[n + 1]),
      Math.abs(a[n + 2] - b[n + 2]),
      Math.abs(a[n + 3] - b[n + 3]),
    );
    if (delta > 0) any++;
    if (delta > channelThreshold) {
      changed++;
      const i = n / 4;
      const x = i % width;
      const y = Math.floor(i / width);
      x0 = Math.min(x0, x);
      x1 = Math.max(x1, x);
      y0 = Math.min(y0, y);
      y1 = Math.max(y1, y);
    }
  }
  const ratio = changed / total;
  return { any, changed, total, bounds: changed ? [x0, y0, x1, y1] : null, ratio, ok: ratio <= maxRatio };
}

module.exports = { comparePixels, channelThreshold, maxRatio };
