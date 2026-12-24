// Opt-in only. The parent creates a unique local DB and synthetic credentials.
// This file intentionally has no access to other addresses or user profiles.
import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { Protocol } from '../../client/host/protocol';
import { protect } from '../../client/host/privacy';
import { Fault } from '../../client/shared/validate';
import type { PairCommand } from '../../client/shared/model';

test('server-import accepts the desktop wire format, image receipt, lossless pause and session exit', async () => {
  const data = JSON.parse(process.env.NEKO_LIVE ?? '{}');
  delete process.env.NEKO_LIVE;
  assert.ok(typeof data.origin === 'string' && /^http:\/\/127\.0\.0\.1:\d+$/.test(data.origin), 'requires isolated fixture');
  for (const k of ['user','password','key','fingerprint','conflict','unbound']) {
    assert.ok(typeof data[k] === 'string' && data[k].length > 0, 'fixture incomplete');
  }
  const api = new Protocol({ session: randomUUID(), device: 'Fixture', fingerprint: data.fingerprint }, 30_000);
  const signal = AbortSignal.timeout(120_000);
  const auth = { endpoint: data.origin, key: data.key };
  const base: PairCommand = { kind: 'pair', method: 'key', endpoint: data.origin, user: '', secret: data.key,
    remember: false, context: 0 };
  assert.ok(await api.pair(base, signal) === data.key);
  assert.ok(await api.pair({ ...base, method: 'login', user: data.user, secret: data.password }, signal) === data.key);
  assert.ok(await api.pair({ ...base, secret: data.unbound }, signal) === data.unbound);
  await assert.rejects(api.pair({ ...base, secret: data.conflict }, signal), e => e instanceof Fault && e.issue === 'denied');
  const power = { ac: true, battery: 73, away: false };
  await api.authorize(auth, signal);
  const png = protect({ width: 64, height: 40, pixels: Buffer.alloc(64 * 40 * 4, 210) });
  assert.equal(await api.send(auth, { title: 'off', screen: 'mosaic', png }, power, signal), 'stored');
  await api.authorize(auth, signal);
  assert.equal(await api.send(auth, { title: 'off', screen: 'off' }, power, signal), 'none');
  await api.exit(auth, 'tray');
});
