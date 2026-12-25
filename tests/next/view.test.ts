import { test } from 'node:test';
import assert from 'node:assert/strict';
import { place } from '../../client/shared/view';

test('only the scroll offset of a durable page survives releasing a web view', () => {
  for (const page of ['home', 'history', 'preferences']) {
    const data = { page, scroll: 55 };
    assert.deepEqual(place({ ...data, text: 'sensitive draft', context: 4 }), data);
  }
  for (const page of ['pair', 'scope', 'confirm', null, 1, '', '__proto__']) {
    assert.equal(place({ page, scroll: 1 }), undefined);
  }
  for (const scroll of [-1, 0.5, Infinity, NaN, 1e8, '12', null]) {
    assert.equal(place({ page: 'history', scroll }), undefined);
  }
  assert.equal(place(null), undefined);
  assert.equal(place([]), undefined);
});
