'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { channelThreshold, maxRatio } = require('./pixels.cjs');
const review = require('../../docs/rewrite/evidence/legacy-linux/reviewed.json');

test('Linux references match the reviewed original-renderer captures and the full Windows matrix', () => {
  const root = path.resolve(__dirname, '../../tests/visual/baselines');
  const files = (platform) => fs.readdirSync(path.join(root, platform)).filter(file => file.endsWith('.png')).sort();
  const names = files('linux');
  assert.deepEqual(names, files('win32'));
  assert.deepEqual(names, review.rows.map(row => row.name + '.png').sort());
  assert.equal(names.length, 52);
  assert.equal(review.channelThreshold, channelThreshold);
  assert.equal(review.maxRatio, maxRatio);
  assert.equal(review.failed, 0);
  for (const row of review.rows) {
    const bytes = fs.readFileSync(path.join(root, 'linux', row.name + '.png'));
    assert.equal(createHash('sha256').update(bytes).digest('hex'), row.before, row.name);
    assert.equal(bytes.readUInt32BE(16), 1280, row.name);
    assert.equal(bytes.readUInt32BE(20), 840, row.name);
    assert.equal(row.total, 1280 * 840, row.name);
    assert.ok(row.changed / row.total <= maxRatio, row.name);
  }
});
