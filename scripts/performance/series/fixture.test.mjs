import test from 'node:test';
import assert from 'node:assert/strict';
import { startFixture } from './fixture.mjs';

const headers = { authorization: 'Bearer neko-test-only' };
function body(changes = {}) {
  const bag = new FormData();
  bag.append('data', JSON.stringify({ deviceKey: 'neko-test-only', deviceFingerprint: '', clientVersion: '2.0.0',
    appVersion: '2.0.0', runtimeSessionId: 'fake', appName: '隐身模式', packageName: '', status: 'online',
    batteryLevel: 0, isCharging: false, screenStatus: 'on', ...changes }));
  return bag;
}
const post = (s, form) => fetch(s.origin + '/api/v2/status/report', { method: 'POST', body: form, headers });

test('only accepted posts count as confirmations across a forced interruption', async t => {
  const s = await startFixture();
  t.after(s.close);
  const check = () => fetch(s.origin + '/api/device/validate?fingerprint=synthetic', { headers });
  assert.equal((await check()).status, 200);
  assert.equal((await post(s, body())).status, 200);
  s.setOffline(true);
  await assert.rejects(check());
  await assert.rejects(post(s, body()));
  s.setOffline(false);
  assert.equal((await post(s, body({ status: 'away' }))).status, 200);
  const exit = await fetch(s.origin + '/api/v2/status/lifecycle', { method: 'POST', headers,
    body: JSON.stringify({ eventType: 'client_exit', eventId: 'e', reason: 'user_requested', occurredAt: 'now',
      clientVersion: '2.0.0', source: 'tray', runtimeSessionId: 'fake' }) });
  assert.equal(exit.status, 200);
  assert.deepEqual(s.counts(), { reports: 3, confirmed: 2, images: 0, exits: 1, authorizations: 2,
    unexpected: 0, metricProbes: 0, metadata: 0 });
});

test('a rejected field, malformed report or unexpected route never becomes a success', async t => {
  const s = await startFixture();
  t.after(s.close);
  const photo = body();
  photo.append('screenshot', new Blob(['synthetic']));
  const other = body();
  other.append('shadow', 'another');
  for (const item of [body({ packageName: 'fake' }), body({ deviceFingerprint: 'fake' }),
    body({ appName: '' }), body({ music: '' }), body({ deviceKey: 'bad' }), photo, other, 'not multipart']) {
    assert.equal((await post(s, item)).status, 400);
  }
  assert.equal((await fetch(s.origin + '/other')).status, 400);
  assert.equal(s.counts().unexpected, 9);
  assert.equal(s.counts().images, 1);
  assert.equal(s.counts().confirmed, 0);
});
