import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate as settle } from 'node:timers/promises';
import { Engine, type Environment } from '../../client/host/engine';
import { collect, type CaptureSource } from '../../client/host/privacy';
import { Protocol } from '../../client/host/protocol';
import { windows } from '../../client/host/windows';
import { DEFAULTS, type Snapshot } from '../../client/shared/model';
import { Fault } from '../../client/shared/validate';

const scope = { title: true, screen: false, excluded: [] };
const activity = { name: 'Editor.exe', id: 'example', title: 'sample' };

function local() {
  let time = 1000, previous: Snapshot['previous'] = 'clear';
  const log: string[] = [];
  const env: Environment = {
    windows: true, canSave: false, canPair: () => true, device: '测试电脑',
    now: () => time, elapsed: () => time, random: () => 0.5, previous: () => previous,
    setStartup: enabled => enabled, getStartup: () => false,
    sample: at => ({ at, cpu: null, ac: null, battery: null, used: null, total: null }),
    power: () => ({ ac: null, battery: null, away: false }),
    source: {
      locked: () => false,
      foreground: () => { log.push('foreground'); return activity; },
      thumbnail: async () => assert.fail('title grant must not invoke the screen adapter'),
    },
    store: {
      storageBlocked: false,
      checkPairing: () => {},
      read: () => ({ legacy: 'none', priorFeatures: [], warning: false, storageBlocked: false, locked: false,
        profile: { prefs: { ...DEFAULTS }, migration: null, key: 'synthetic', endpoint: 'https://a.example', excluded: [] } }),
      write: () => {}, migration: () => assert.fail('unexpected migration'),
    },
    api: {
      pair: async command => command.secret, authorize: async () => {},
      send: async (auth, data) => { log.push('send-' + auth.endpoint + '-' + data.title); return 'none'; },
      exit: async () => {},
    },
    notify: () => {}, hide: () => {}, quit: () => {},
    updater: { run: async () => {}, clear: () => {}, stop: () => {} },
  };
  const engine = new Engine(env);
  const state = () => engine.snapshot();
  const tick = async (ms = 0) => { time += ms; engine.tick(); await settle(); };
  const command = async (kind: string, args = {}) => {
    const result = await engine.request({ kind, context: state().context, ...args });
    assert.equal(result.issue, undefined);
  };
  const start = () => command('start', { scope, minutes: 0 });
  const replace = async (endpoint: string) => {
    await command('forget');
    await command('pair', { endpoint, method: 'key', user: '', secret: 'synthetic', remember: false });
    await command('acceptPair');
  };
  return { env, engine, log, tick, state, start, replace, setPrevious: (p: typeof previous) => { previous = p; } };
}

test('a desktop lock during a title-only read withholds the caption and executable', async () => {
  let locked = false;
  const source: CaptureSource = {
    locked: () => locked,
    foreground: () => { locked = true; return activity; },
    thumbnail: async () => assert.fail('screen was not selected'),
  };
  assert.deepEqual(await collect(scope, source, false, new AbortController().signal),
    { title: 'locked', screen: 'off' });
});

test('the final lock check covers the last foreground read of a protected image', async () => {
  let calls = 0;
  const source: CaptureSource = {
    locked: () => calls >= 2,
    foreground: () => { calls++; return activity; },
    thumbnail: async () => ({ width: 24, height: 20, pixels: Buffer.alloc(24 * 20 * 4, 200) }),
  };
  const data = await collect({ ...scope, screen: true }, source, false, new AbortController().signal);
  assert.equal(data.title, 'locked');
  assert.equal(data.screen, 'locked');
  assert.equal(data.png, undefined);
  assert.equal(data.app, undefined);
});

test('a legacy agent starting while preflight is in progress prevents the very next observation', async () => {
  const f = local();
  const gate = Promise.withResolvers<void>();
  f.env.api.authorize = () => gate.promise;
  await f.start();
  await f.tick();
  assert.equal(f.state().stage, 'sending');
  f.setPrevious('running');
  gate.resolve();
  await settle();
  assert.deepEqual(f.log, []);
  assert.equal(f.state().previous, 'running');
  assert.equal(f.state().issue, 'legacy');
  assert.equal(f.state().stage, 'paused');
  assert.equal(f.state().nextAt, null);
  assert.equal(f.state().receipts.length, 0);
});

test('an inaccessible legacy process list stops reporting with a recoverable reason', async () => {
  const f = local();
  await f.start();
  f.env.previous = () => { throw new Error('native adapter unavailable'); };
  await f.tick();
  assert.deepEqual(f.log, []);
  assert.equal(f.state().previous, 'unknown');
  assert.equal(f.state().issue, 'legacy');
  assert.equal(f.state().stage, 'paused');
  assert.equal(f.state().nextAt, null);
});

test('a server retry deadline applies to that origin only, even if the same key was entered', async () => {
  const f = local();
  await f.start();
  f.env.api.authorize = async () => { throw new Fault('limited', 180); };
  await f.tick();
  const oldDeadline = f.state().nextAt;
  assert.equal(f.state().stage, 'limited');
  f.env.api.authorize = async () => {};
  await f.replace('https://a.example');
  await f.start();
  assert.equal(f.state().nextAt, oldDeadline);
  await f.replace('https://b.example');
  await f.start();
  await f.tick();
  assert.equal(f.state().stage, 'confirmed');
  assert.equal(f.state().issue, null);
  assert.equal(f.state().receipts[0]?.title, 'shared');
  assert.deepEqual(f.log, ['foreground', 'send-https://b.example-shared']);
  await f.replace('https://a.example');
  await f.start();
  assert.equal(f.state().stage, 'limited');
  assert.equal(f.state().nextAt, oldDeadline);
  await f.tick(179999);
  assert.equal(f.state().stage, 'limited');
  assert.equal(f.log.length, 2);
  await f.tick(1);
  assert.equal(f.state().stage, 'confirmed');
  assert.equal(f.log.at(-1), 'send-https://a.example-shared');
});

test('ordinary retry counters also belong to one destination', async () => {
  const f = local();
  await f.start();
  f.env.api.authorize = async () => { throw new Fault('offline'); };
  await f.tick();
  await f.tick(5000);
  assert.equal(f.state().nextAt, f.state().now + 10000);
  await f.replace('https://b.example');
  await f.start();
  await f.tick();
  assert.equal(f.state().nextAt, f.state().now + 5000);
});

for (const status of [401, 403]) {
  test('explicit HTTP ' + status + ' with a non-JSON body ends a grant instead of resending credentials', async t => {
    const f = local();
    let attempts = 0;
    t.mock.method(globalThis, 'fetch', async (url: string) => {
      ++attempts;
      const response = new Response('Denied', { status, headers: { 'content-type': 'text/plain' } });
      return Object.defineProperty(response, 'url', { value: url });
    });
    const real = new Protocol({ session: 'example-session', device: 'fixture', fingerprint: 'fixture' });
    f.env.api.authorize = real.authorize.bind(real);
    await f.start();
    await f.tick();
    await f.tick(60000);
    assert.equal(f.state().stage, 'denied');
    assert.equal(attempts, 1);
    assert.deepEqual(f.log, []);
  });
}

// This process-local adapter never loads Koffi, uses the registry or lists a
// developer's processes. The Windows branch runs against synthetic rows only.
test('detect production and development names of both legacy executables and login items', t => {
  if (process.platform !== 'win32') t.mock.property(process, 'platform', 'win32');
  if (process.arch !== 'x64') t.mock.property(process, 'arch', 'x64');
  let image = 'another.exe';
  let login = '';
  const adapter = {
    load: () => ({
      func(_call: string, name: string) {
        return (...args: unknown[]): number => {
          switch (name) {
            case 'CreateToolhelp32Snapshot': case 'CloseHandle': return 1;
            case 'Process32FirstW': {
              const row = args[1];
              assert.ok(Buffer.isBuffer(row));
              row.write(image, 44, 'utf16le');
              return 1;
            }
            case 'Process32NextW': return 0;
            case 'RegGetValueW': return args[2] === login ? 0 : 2;
            default: return assert.fail('unexpected system adapter call ' + name);
          }
        };
      },
    }),
  };
  const host = windows(adapter as unknown as Parameters<typeof windows>[0]);
  assert.equal(host.previous(), 'clear');
  for (image of ['NekoStatus.exe', 'NekoPresenceAgent.EXE', 'NekoStatusDev.exe']) {
    assert.equal(host.previous(), 'running', image);
  }
  image = 'another.exe';
  for (login of ['NekoStatusPresenceAgent', 'NekoStatusPresenceAgentDev', 'com.koirin.neko-status', 'com.koirin.neko-status.dev']) {
    assert.equal(host.previous(), 'configured', login);
  }
  login = 'NekoNextElectron';
  assert.equal(host.previous(), 'clear');
});

test('a legacy client that appears during a failed frame also blocks the retained caption', async () => {
  const f = local();
  const frame = Promise.withResolvers<never>();
  f.env.source.thumbnail = () => frame.promise;
  const reply = await f.engine.request({
    kind: 'start', scope: { ...scope, screen: true }, minutes: 0, context: f.state().context,
  });
  assert.equal(reply.issue, undefined);
  await f.tick();
  assert.equal(f.state().stage, 'sending');
  f.setPrevious('running');
  frame.reject(new Fault('unavailable'));
  await settle();
  assert.equal(f.state().stage, 'paused');
  assert.equal(f.state().issue, 'legacy');
  assert.equal(f.state().receipts.length, 0);
  assert.ok(f.log.every(action => action === 'foreground'));
});

test('an outstanding lifecycle acknowledgement cannot re-arm an overdue sampling tick', async () => {
  const f = local();
  const pending = Promise.withResolvers<void>();
  f.env.api.exit = () => pending.promise;
  await f.start();
  await f.tick();
  const stop = f.engine.shutdown('tray');
  await f.tick(5000);
  assert.equal(f.engine.delay(), Infinity);
  pending.resolve();
  await stop;
});
