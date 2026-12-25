'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { comparePixels } = require('./pixels.cjs');

test('24 is tolerated in all channels and only one changed pixel per 100 is accepted', () => {
  const before = Buffer.alloc(400);
  const after = Buffer.alloc(400, 24);
  assert.deepEqual(comparePixels(before, after, 10, 10), {
    any: 100, changed: 0, total: 100, bounds: null, ratio: 0, ok: true,
  });
  after[4 * 63 + 3] = 25;
  assert.deepEqual(comparePixels(before, after, 10, 10), {
    any: 100, changed: 1, total: 100, bounds: [3, 6, 3, 6], ratio: 0.01, ok: true,
  });
  after.fill(25, 4 * 25, 4 * 26);
  assert.deepEqual(comparePixels(after, before, 10, 10), {
    any: 100, changed: 2, total: 100, bounds: [3, 2, 5, 6], ratio: 0.02, ok: false,
  });
});

test('refuses truncated or empty image buffers', () => {
  assert.throws(() => comparePixels(Buffer.alloc(12), Buffer.alloc(16), 2, 2));
  assert.throws(() => comparePixels(Buffer.alloc(16), Buffer.alloc(12), 2, 2));
  assert.throws(() => comparePixels(Buffer.alloc(0), Buffer.alloc(0), 0, 0));
});
