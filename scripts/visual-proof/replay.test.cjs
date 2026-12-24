'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { replay } = require('./replay.cjs');

test('healthy frames resume after an error regardless of a second read', async () => {
  const once = await replay(false);
  const twice = await replay(true);
  assert.deepEqual(once.map(row => row.displayed), ['healthy', 'needs_action', 'healthy', 'healthy']);
  assert.deepEqual(twice.slice(0, -1), once);
  assert.equal(twice.at(-1).displayed, 'healthy');
  assert.ok(twice.at(-1).result > twice.at(-2).result);
});

test('an explicit local outage remains visible across long lists and repeated reads', async () => {
  const rows = await replay(true, true);
  for (const row of rows.slice(1)) {
    assert.equal(row.result, 'AGENT_MISSING');
    assert.equal(row.displayed, 'needs_action');
  }
});
