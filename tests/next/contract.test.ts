import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { DEFAULTS, emptyScope, type Command } from '../../client/shared/model';
import { endpoint, parse } from '../../client/shared/validate';

const pair = { kind: 'pair', method: 'key', endpoint: 'https://demo.example', user: '', secret: 'synthetic', context: 1, remember: false };

test('commands accept only the narrow capability vocabulary', () => {
  for (const input of [null, [], {}, { kind: 'raw' }, { kind: 'read', path: 'config' },
    { kind: 'hide', command: 'open' }, { kind: 'start', minutes: 0, context: -1, scope: emptyScope() },
    { kind: 'start', minutes: 0, context: 1, scope: emptyScope(), reviewedRules: 'true' },
    { kind: 'start', minutes: 0, context: 1, scope: emptyScope(), reviewedRules: false },
    { kind: 'start', minutes: 0, context: 1, scope: emptyScope(), reviewedRules: true, bypass: true },
    { ...pair, secret: 'x\ny' }, { ...pair, method: 'token' }, { ...pair, context: NaN },
    { kind: 'settings', context: 0, prefs: { ...DEFAULTS, channel: 'custom' } },
    { kind: 'settings', context: 0, prefs: { ...DEFAULTS, interval: 0 } },
    { kind: 'startup', enabled: 1 }, { kind: 'preview', example: 'emails', scope: emptyScope() },
    { kind: 'withdraw', item: 'none', context: 0 }, { kind: 'forget' }]) {
    assert.throws(() => parse(input), /invalid/);
  }
  assert.deepEqual(parse(pair), pair);
});
test('only HTTPS origins or explicit HTTP loopback origins are accepted', () => {
  for (const s of ['file:///dev/null', 'https://a@demo.example', 'http://192.168.1.1', 'https://a.b/#key',
    'http://0x7f000001', 'http://127.1', 'https://demo.example:0', 'https://a.b/path',
    'https://a.b?q=x', 'https://example.com\\@test.example', 'http://localhost.example', ' http://localhost']) {
    assert.throws(() => endpoint(s), /invalid/);
  }
  assert.equal(endpoint('https://Demo.Example:443/'), 'https://demo.example');
  assert.equal(endpoint('http://[::1]:4356'), 'http://[::1]:4356');
});
test('exclude list cannot be silently ignored or reinterpreted as a path', () => {
  for (const excluded of [undefined, 'x', [123], ['folder/x.exe'], ['notes.exe', 'NOTES.exe'], Array(65).fill('x.exe')]) {
    assert.throws(() => parse({ kind: 'start', context: 1, minutes: 30, scope: { title: true, screen: false, excluded } }));
  }
});
test('all shared happy paths and rejection fixtures are executable', () => {
  const fixtures: { valid: Command[]; invalid: unknown[] } = JSON.parse(readFileSync('tests/next/commands.json', 'utf8'));
  for (const c of fixtures.valid) assert.deepEqual(parse(c), c);
  for (const c of fixtures.invalid) assert.throws(() => parse(c), /invalid/);
});
