import { test, type TestContext } from 'node:test';
import { strict as assert } from 'node:assert';
import { startServer, type Received } from './server.mjs';
import { Protocol, ReportTakeover, type Identity } from '../../client/host/protocol';
import { protect } from '../../client/host/privacy';
import { Fault } from '../../client/shared/validate';
import type { PairCommand } from '../../client/shared/model';

const identity: Identity = { device: 'Fixture', fingerprint: 'synthetic', session: 'test-session-0001' };
const signal = () => new AbortController().signal;
const power = { ac: true, battery: 77, away: false };
const basic = { title: 'off', screen: 'off' } as const;
async function start(t: TestContext, scenarios: string[] = [], received?: () => void) {
  const requests: Received[] = [];
  const s = await startServer({ onRequest: item => { requests.push(item); received?.(); }, scenarios });
  t.after(() => s.close());
  const pair: PairCommand = { kind: 'pair', user: '', secret: s.key, method: 'key', endpoint: s.origin, remember: false, context: 0 };
  const auth = { key: s.key, endpoint: s.origin };
  return { api: new Protocol(identity, 4000), s, requests, pair, auth };
}

// Change only the JSON receipt after the real loopback fixture processed the
// request. Preserve its origin so the normal transport checks still run.
function rewriteReceipt(t: TestContext, change: (data: Record<string, unknown>, route: string) => void) {
  const request = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (...args: Parameters<typeof fetch>) => {
    const original = await request(...args);
    if (!original.ok) return original;
    const body = await original.json() as Record<string, unknown>;
    change(body, new URL(original.url).pathname);
    return Object.defineProperty(Response.json(body), 'url', { value: original.url });
  });
}

test('isolated profiles reject named or external destinations before any transport, including lifecycle', async t => {
  const { pair, auth, s } = await start(t);
  const api = new Protocol(identity, 4000, true);
  assert.equal(await api.pair(pair,signal()),s.key);
  const transport = t.mock.method(globalThis,'fetch',() => { throw new Error('unexpected network'); });
  for (const endpoint of ['https://service.invalid','https://127.0.0.1.example','https://[2001:db8::1]',
    'http://localhost:3000','https://127.0.0.2','http://127.1']) {
    const destination = {...auth,endpoint};
    await assert.rejects(api.authorize(destination,signal()),/invalid/);
    await assert.rejects(api.pair({...pair,endpoint,method:'login',user:'fixture'},signal()),/invalid/);
    await assert.rejects(api.send(destination,basic,power,signal()),/invalid/);
    await assert.rejects(api.exit(destination,'window_close'),/invalid/);
  }
  assert.equal(transport.mock.callCount(),0);
});

test('preflight only validates a key. Login exchanges credentials once, then ends the account session', async t => {
  const { api, s, pair, requests } = await start(t);
  assert.equal(await api.pair(pair, signal()), s.key);
  assert.deepEqual(requests, [{ route: '/api/device/validate', method: 'GET', auth: 'Bearer ' + s.key, data: {} }]);
  assert.equal(await api.pair({ ...pair, method: 'login', user: 'fixture', secret: 'synthetic' }, signal()), s.key);
  assert.deepEqual(requests.slice(1).map(r => r.route), ['/api/auth/login', '/api/auth/device-key', '/api/auth/logout']);
  assert.deepEqual(requests[1]?.data, {
    username: 'fixture', password: 'synthetic', clientInstanceId: identity.session, clientVersion: NEKO_VERSION,
  });
  const platform = process.platform === 'win32' ? 'Windows' : process.platform === 'linux' ? 'Linux'
    : process.platform === 'darwin' ? 'macOS' : process.platform;
  assert.deepEqual(requests[2]?.data, { deviceName: 'Fixture', platform, deviceFingerprint: 'synthetic' });
  assert.deepEqual(requests[3]?.data, { refreshToken: 'test-refresh' });
  assert.equal(s.counts.reports, 0);
  await assert.rejects(api.pair({ ...pair, secret: 'invalid' }, signal()), /denied/);
  await assert.rejects(api.pair({ ...pair, method: 'login', user: 'invalid' }, signal()), /denied/);
});

test('optional confirmation fields must be true booleans at each endpoint', async t => {
  const { api, auth, pair, requests } = await start(t);
  let fields: Record<string, unknown> = {};
  let target = '';
  rewriteReceipt(t, (data, route) => { if (!target || target === route) Object.assign(data, fields); });
  for (const key of ['accepted', 'ok']) {
    for (const bad of [false, 0, 1, 'false', 'true', null, [], {}]) {
      fields = { [key]: bad };
      await assert.rejects(api.authorize(auth, signal()), /unconfirmed/);
      await assert.rejects(api.send(auth, basic, power, signal()), /unconfirmed/);
      await assert.rejects(api.exit(auth, 'window_close'), /unconfirmed/);
    }
  }
  fields = { accepted: true, ok: true };
  await api.authorize(auth, signal());
  assert.equal(await api.send(auth, basic, power, signal()), 'none');
  await api.exit(auth, 'tray');
  const login = { ...pair, method: 'login' as const, user: 'fixture', secret: 'synthetic' };
  fields = { accepted: 'false' };
  for (target of ['/api/auth/login', '/api/auth/device-key']) {
    const before = requests.length;
    await assert.rejects(api.pair(login, signal()), /denied/);
    assert.deepEqual(requests.slice(before).map(r => r.route), target === '/api/auth/login'
      ? ['/api/auth/login', '/api/auth/logout']
      : ['/api/auth/login', '/api/auth/device-key', '/api/auth/logout']);
  }
});

test('a contradictory takeover can arrive after a protected image was accepted', async t => {
  const { api, auth, requests, s } = await start(t);
  let occurred = true;
  rewriteReceipt(t, data => { data.takeover = { occurred }; });
  const png = protect({ width: 32, height: 32, pixels: Buffer.alloc(4096, 255) });
  const capture = { title: 'off', screen: 'mosaic', png } as const;
  await assert.rejects(api.send(auth, capture, power, signal()), e => e instanceof ReportTakeover && e.issue === 'denied');
  assert.equal(requests[0]?.data.deviceFingerprint, '');
  assert.equal(s.counts.images, 1);
  assert.equal(s.counts.confirmed, 1);
  occurred = false;
  assert.equal(await api.send(auth, capture, power, signal()), 'stored');
});

test('a lifecycle response must echo this exact event, including on deduplication', async t => {
  const { api, auth, s } = await start(t);
  let eventId: unknown;
  rewriteReceipt(t, data => {
    data.deduplicated = true;
    if (eventId !== 'echo') data.eventId = eventId;
  });
  for (eventId of [undefined, null, '', 1, 'another-event']) {
    await assert.rejects(api.exit(auth, 'tray'), /unconfirmed/);
  }
  eventId = 'echo';
  await api.exit(auth, 'tray');
  assert.equal(s.counts.exits, 6);
});

test('a plain V2 report contains exactly the established fields and no local performance data', async t => {
  const { api, s, auth, requests } = await start(t);
  await api.send(auth, basic, power, signal());
  assert.deepEqual(requests[0], {
    method: 'POST', route: '/api/v2/status/report', auth: 'Bearer ' + s.key, data: {
      deviceKey: s.key, deviceFingerprint: '', clientVersion: NEKO_VERSION, appVersion: NEKO_VERSION,
      runtimeSessionId: identity.session, appName: '隐身模式', packageName: '', status: 'online',
      batteryLevel: 77, isCharging: true, screenStatus: 'on',
    },
    image: null, fields: ['data'],
  });
  assert.equal(s.counts.confirmed, 1);
  await api.send(auth, { screen: 'off', title: 'shared', app: { name: 'Editor.exe', title: 'Allowed title' } },
    { ...power, away: true }, signal());
  assert.equal(requests[1]?.data.appName, 'Allowed title');
  assert.equal(requests[1]?.data.packageName, 'Editor.exe');
  assert.equal(requests[1]?.data.status, 'away');
  assert.equal(s.counts.images, 0);
});

test('only globally protected output under an active grant may enter multipart', async t => {
  const { api, auth, requests } = await start(t);
  const png = protect({ width: 32, height: 32, pixels: Buffer.alloc(4096, 255) });
  await api.send(auth, { title: 'excluded', screen: 'mosaic', png }, power, signal());
  assert.deepEqual(requests[0]?.fields, ['data', 'screenshot']);
  assert.equal(requests[0]?.image?.type, 'image/png');
  assert.equal(requests[0]?.image?.size, png.length);
  await api.send(auth, { ...basic, png, app: { name: 'Editor.exe', title: 'not authorized' } }, power, signal());
  assert.deepEqual(requests[1]?.fields, ['data']);
  assert.equal(requests[1]?.data.appName, '隐身模式');
  await assert.rejects(api.send(auth, { ...basic, screen: 'mosaic', png: Buffer.from('raw') as typeof png }, power, signal()));
  assert.equal(requests.length, 2);
});

test('no gateway, HTML, implicit, redirect or negative response can be labelled confirmed', async t => {
  const { api, auth, s, requests } = await start(t, ['gateway','html','redirect','empty','refused','expired','limited','drop','success']);
  for (const expected of ['offline','unconfirmed','unconfirmed','unconfirmed','unconfirmed','denied','limited','offline']) {
    await assert.rejects(api.send(auth, basic, power, signal()), e =>
      e instanceof Fault && e.issue === expected && (expected !== 'limited' || e.retrySeconds === 30));
  }
  assert.equal(s.counts.confirmed, 0);
  assert.ok(requests.every(r => r.route === '/api/v2/status/report'));
  await api.send(auth, basic, power, signal());
  assert.equal(s.counts.confirmed, 1);
});

test('a real 120 ms deadline covers even the first connection', async t => {
  const { auth } = await start(t, ['hang']);
  await assert.rejects(new Protocol(identity, 120).send(auth, basic, power, signal()), /timeout/);
});

test('time limits, cancellation and explicit lifecycle retain a single owner', {timeout:10000}, async t => {
  const received = Promise.withResolvers<void>();
  const { api, auth, requests, s } = await start(t, ['hang'], received.resolve);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(api.send(auth, basic, power, controller.signal), /cancelled/);
  assert.equal(requests.length, 0);
  // The previous test checks the actual wall clock deadline, which can fire
  // before the server receives anything on a busy runner. Here we explicitly
  // model a timeout *after* receipt and verify there is exactly one request.
  const clock = new AbortController();
  const timeout = t.mock.method(AbortSignal, 'timeout', (ms:number) => {
    assert.equal(ms,120);
    return clock.signal;
  }, {times:1});
  const pending = assert.rejects(new Protocol(identity, 120).send(auth, basic, power, signal()), /timeout/);
  await received.promise;
  clock.abort();
  await pending;
  assert.equal(timeout.mock.callCount(),1);
  assert.equal(s.counts.reports, 1);
  await api.exit(auth, 'tray');
  const event = requests[1]?.data;
  assert.equal(event?.eventType, 'client_exit');
  assert.equal(event?.source, 'tray');
  assert.equal(event?.runtimeSessionId, 'test-session-0001');
  assert.ok(event?.eventId);
  assert.equal(event?.reason, 'user_requested');
  assert.equal(s.counts.exits, 1);
});

test('a bound key requires a positive check with the same fingerprint. No unintended takeover', async t => {
  const { api, s, auth, pair } = await start(t);
  await api.authorize(auth, signal());
  s.setConflict(true);
  await assert.rejects(api.pair(pair, signal()), /denied/);
  await assert.rejects(api.authorize(auth, signal()), /denied/);
  assert.equal(s.counts.reports, 0);
});

test('server-import can confirm status while failing or omitting screenshot storage', async t => {
  const { api, auth } = await start(t, ['image-error','image-refused','no-image-receipt','success']);
  for (const expected of ['failed','failed','unknown','stored']) {
    const png = protect({ width: 32, height: 32, pixels: Buffer.alloc(4096, 255) });
    assert.equal(await api.send(auth, { title: 'off', screen: 'mosaic', png }, power, signal()), expected);
  }
  assert.equal(await api.send(auth, basic, power, signal()), 'none');
});
