import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { startSharingFixture } from './sharing-fixture.mjs';

async function client(t, mode) {
  const service = await startSharingFixture(mode);
  t.after(service.close);
  assert.match(service.origin, /^http:\/\/127\.0\.0\.1:[1-9]\d{3,4}$/);
  const runtimeSessionId = randomUUID();
  const key = 'neko-test-only';
  const request = (path, body) => fetch(service.origin + path, {
    redirect: 'error', headers: { authorization: 'Bearer ' + key }, method: body ? 'POST' : 'GET', body,
  });
  const validate = () => request('/api/device/validate?fingerprint=fixture');
  const action = service.command;
  const report = (override = {}, addPart = false) => {
    const form = new FormData();
    form.append('data', JSON.stringify({ deviceKey: key, deviceFingerprint: '', clientVersion: '2',
      appVersion: '2', runtimeSessionId, status: 'online', batteryLevel: 42, isCharging: true,
      appName: '隐身模式', packageName: '', screenStatus: 'on', ...override }));
    if (addPart) form.append('screenshot', new Blob(['synthetic']));
    return request('/api/v2/status/report', form);
  };
  const exit = (change = {}) => request('/api/v2/status/lifecycle', JSON.stringify({
    eventId: randomUUID(), eventType: 'client_exit', reason: 'user_requested', source: 'window_close',
    runtimeSessionId, occurredAt: new Date().toISOString(), clientVersion: '2', ...change,
  }));
  if (mode === 'paused') {
    action('deny');
    assert.equal((await validate()).status, 403);
  }
  action('pair');
  assert.equal((await validate()).status, 200);
  const preflight = async command => {
    if (command) action(command);
    assert.equal((await validate()).status, 200);
  };
  return { action, preflight, validate, report, exit };
}

test('a complete POST loses only its response, a fresh check precedes each new report', async t => {
  const c = await client(t, 'paused');
  await c.preflight('share');
  assert.equal((await c.report()).status, 200);
  await c.preflight();
  await assert.rejects(c.report());
  const lost = c.action('counts');
  assert.equal(lost.reports, 2);
  assert.equal(lost.confirmed, 1);
  await c.preflight('retry');
  assert.equal((await c.report()).status, 200);
  await c.preflight('resume');
  assert.equal((await c.report()).status, 200);
  const { retryMs, ...rest } = c.action('finish');
  assert.ok(retryMs >= 0 && retryMs < 4500);
  assert.deepEqual(rest, { validations: 6, reports: 4, confirmed: 3, images: 0, exits: 0 });
});

test('only one matching exit is accepted while active', async t => {
  const c = await client(t, 'active');
  await c.preflight('share');
  assert.equal((await c.report()).status, 200);
  c.action('exit');
  assert.equal((await c.exit()).status, 200);
  assert.deepEqual(c.action('finish'), { validations: 2, reports: 1, confirmed: 1, images: 0, exits: 1, retryMs: 0 });
});

for (const change of ['before-consent', 'bypass-preflight', 'extra-field', 'image', 'title',
                      'duplicate', 'wrong-session', 'wrong-source', 'repeated-exit', 'unarmed-retry']) {
  test('rejects ' + change + ' and fails the entire run', async t => {
    const c = await client(t, change === 'unarmed-retry' ? 'paused' : 'active');
    if (change === 'before-consent') assert.equal((await c.validate()).status, 400);
    else if (change === 'bypass-preflight') {
      c.action('share');
      assert.equal((await c.report()).status, 400);
    } else {
      await c.preflight('share');
      if (change === 'extra-field') assert.equal((await c.report({ cpu: 1 })).status, 400);
      else if (change === 'image') assert.equal((await c.report({}, true)).status, 400);
      else if (change === 'title') assert.equal((await c.report({ appName: 'Example' })).status, 400);
      else {
        assert.equal((await c.report()).status, 200);
        if (change === 'duplicate') assert.equal((await c.report()).status, 400);
        else if (change === 'unarmed-retry') {
          await c.preflight();
          await assert.rejects(c.report());
          assert.equal((await c.validate()).status, 400);
        } else {
          c.action('exit');
          if (change === 'repeated-exit') assert.equal((await c.exit()).status, 200);
          const wrong = change === 'wrong-session' ? { runtimeSessionId: randomUUID() } :
            change === 'wrong-source' ? { source: 'tray' } : {};
          assert.equal((await c.exit(wrong)).status, 400);
        }
      }
    }
    assert.throws(() => c.action('counts'));
  });
}
