import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { setImmediate as settle } from 'node:timers/promises';
import { Engine, type Environment } from '../../client/host/engine';
import { collect, type CaptureSource } from '../../client/host/privacy';
import { Protocol } from '../../client/host/protocol';
import { windows } from '../../client/host/windows';
import { loginItem } from '../../client/host/startup';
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
      checkPairing: () => {}, grantCurrent: () => true,
      read: () => ({ legacy: 'none', priorFeatures: [], warning: false, storageBlocked: false, locked: false,
        profile: { prefs: { ...DEFAULTS }, migration: null, key: 'synthetic', endpoint: 'https://a.example', excluded: [] } }),
      write: () => {}, reviewMigration: () => assert.fail('unexpected preview'), migration: () => assert.fail('unexpected migration'),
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
function processSnapshot(t: TestContext) {
  if (process.platform !== 'win32') t.mock.property(process, 'platform', 'win32');
  if (process.arch !== 'x64') t.mock.property(process, 'arch', 'x64');
  const input = {
    images: ['another.exe'], login: '', registry: 2, handle: 1 as number | bigint,
    end: 18 as number | null, closed: 1,
  };
  const calls: string[] = [];
  let index = 0, lastError = 18;
  const adapter = {
    load: () => ({
      func(_call: string, name: string) {
        return (...args: unknown[]) => {
          calls.push(name);
          switch (name) {
            case 'CreateToolhelp32Snapshot':
              assert.deepEqual(args, [2, 0]);
              index = 0;
              return input.handle;
            case 'CloseHandle':
              assert.deepEqual(args, [input.handle]);
              lastError = 18;
              return input.closed;
            case 'SetLastError':
              assert.deepEqual(args, [0]);
              lastError = 0;
              return;
            case 'GetLastError': return lastError;
            case 'Process32FirstW': case 'Process32NextW': {
              assert.equal(args[0], input.handle);
              const row = args[1];
              assert.ok(Buffer.isBuffer(row));
              assert.equal(row.length, 568);
              assert.equal(row.readUInt32LE(), row.length);
              const image = input.images[index++];
              if (image === undefined) {
                lastError = input.end ?? lastError;
                return 0;
              }
              row.write(image + '\0', 44, 520, 'utf16le');
              return 1;
            }
            case 'RegGetValueW': return args[2] === input.login ? 0 : input.registry;
            default: return assert.fail('unexpected system adapter call ' + name);
          }
        };
      },
    }),
  };
  const host = windows(adapter as unknown as Parameters<typeof windows>[0]);
  return { host, input, calls };
}

test('detect production and development names of both legacy executables and login items', t => {
  const { host, input } = processSnapshot(t);
  assert.equal(host.previous(), 'clear');
  for (const image of ['NekoStatus.exe', 'NekoPresenceAgent.EXE', 'NekoStatusDev.exe']) {
    input.images = [image];
    assert.equal(host.previous(), 'running', image);
  }
  input.images = ['another.exe'];
  for (const login of ['NekoStatusPresenceAgent', 'NekoStatusPresenceAgentDev', 'com.koirin.neko-status', 'com.koirin.neko-status.dev']) {
    input.login = login;
    assert.equal(host.previous(), 'configured', login);
  }
  input.login = 'NekoNextElectron';
  assert.equal(host.previous(), 'clear');
});

test('only a complete Win32 process list permits consulting the login keys', t => {
  const { host, input, calls } = processSnapshot(t);
  input.images = ['NekoStatus.exe.bak', 'NekoNextNative.exe'];
  input.handle = 0x123456789abcdef0n;
  const scan = ['CreateToolhelp32Snapshot', 'Process32FirstW', 'SetLastError', 'Process32NextW',
    'SetLastError', 'Process32NextW', 'GetLastError', 'CloseHandle'];
  for (const end of [5, 6, 0, null, 18]) {
    calls.length = 0;
    input.end = end; // null simulates a failed call leaving an old error untouched
    assert.equal(host.previous(), end === 18 ? 'clear' : 'unknown');
    assert.deepEqual(calls, end === 18 ? [...scan, ...Array(4).fill('RegGetValueW')] : scan);
  }
  input.registry = 3;
  assert.equal(host.previous(), 'clear');
  input.registry = 5;
  assert.equal(host.previous(), 'unknown');
  calls.length = 0;
  input.closed = 0;
  assert.equal(host.previous(), 'unknown');
  assert.deepEqual(calls, scan);
});

test('invalid snapshots, failed first reads and unterminated rows never establish absence', t => {
  const { host, input, calls } = processSnapshot(t);
  for (input.handle of [0, -1, 0xffffffffffffffffn]) {
    calls.length = 0;
    assert.equal(host.previous(), 'unknown');
    assert.deepEqual(calls, ['CreateToolhelp32Snapshot']);
  }
  input.handle = 42;
  for (input.images of [[], ['x'.repeat(260)], ['NekoStatus.exe']]) {
    calls.length = 0;
    assert.equal(host.previous(), input.images[0] === 'NekoStatus.exe' ? 'running' : 'unknown');
    assert.deepEqual(calls, ['CreateToolhelp32Snapshot', 'Process32FirstW', 'CloseHandle']);
  }
  calls.length = 0;
  input.images = ['another.exe', 'neKostatus.EXE'];
  assert.equal(host.previous(), 'running');
  assert.deepEqual(calls, ['CreateToolhelp32Snapshot', 'Process32FirstW', 'SetLastError', 'Process32NextW', 'CloseHandle']);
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

test('login item conflicts and unreadable registrations stay distinct from a missing entry', async () => {
  const { env } = local();
  let current: ReturnType<Environment['getStartup']> = 'other';
  let writes = 0;
  env.getStartup = () => current;
  env.setStartup = enabled => { writes++; return current = enabled; };
  const engine = new Engine(env);
  const recheck = async () => (await engine.request({kind:'recheck'})).state;
  const change = (enabled: boolean) => engine.request({kind:'startup',enabled});
  assert.equal(engine.snapshot().startupProblem, 'other');
  assert.equal((await change(false)).issue, 'storage');
  assert.equal(writes, 0);
  current = 'unavailable';
  assert.equal((await recheck()).startupProblem, 'unavailable');
  assert.equal((await change(true)).issue, 'storage');
  assert.equal(writes, 0);
  current = false;
  const available = await recheck();
  assert.equal(available.startup, false);
  assert.equal(available.storageWarning, false); // the local profile was healthy
  assert.ok(!Object.hasOwn(available, 'startupProblem'));
  assert.equal((await change(true)).state.startup, true);
  assert.equal((await change(false)).state.startup, false);
  assert.equal(writes, 2);

  // Replacement during a write must be visible even when the setter fails.
  env.setStartup = () => { current = 'other'; throw new Fault('storage'); };
  const replaced = await change(true);
  assert.equal(replaced.issue, 'storage');
  assert.equal(replaced.state.startupProblem, 'other');
  assert.equal(replaced.state.storageWarning, false);
  env.getStartup = () => { throw new Error('synthetic path'); };
  assert.equal(new Engine(env).snapshot().startupProblem, 'unavailable');
  assert.doesNotMatch(JSON.stringify(await recheck()), /synthetic path/);
});

test('an isolated or non-Windows session never inspects or edits login settings', async () => {
  const { env } = local();
  for (const windows of [false, true]) {
    let calls = 0;
    const engine = new Engine({...env, windows, isolated:windows,
      getStartup() { ++calls; return true; }, setStartup() { ++calls; return true; },
    });
    const { state } = await engine.request({ kind:'recheck' });
    assert.equal(state.startup, false);
    assert.ok(!Object.hasOwn(state,'startupProblem'));
    assert.equal((await engine.request({kind:'startup',enabled:true})).issue,'unavailable');
    assert.equal(calls, 0);
  }
});

test('Win32 login values require the same complete REG_SZ before and after an edit', t => {
  if (process.platform !== 'win32') t.mock.property(process, 'platform', 'win32');
  if (process.arch !== 'x64') t.mock.property(process, 'arch', 'x64');
  const exe = 'C:\\Neko 试用\\NekoNextElectron.exe';
  const path = t.mock.property(process, 'execPath', exe);
  const owned = Buffer.from('"' + exe + '" --background\0', 'utf16le');
  const foreign = Buffer.from('"D:\\Other\\NekoNextElectron.exe" --background\0', 'utf16le');
  const slot = { bytes: null as Buffer | null, type: 1, denied: false, key: false, linked: false,
    raced: false, changed: false, replaced: false, writeError: 0, writes: 0, open: 0 };
  const api = {load: () => ({func(_: string, call: string) {
    return (...args: unknown[]) => {
      const buffer = (i: number) => {
        const b = args[i];
        assert.ok(Buffer.isBuffer(b));
        return b;
      };
      switch (call) {
        case 'RegOpenKeyExW': case 'RegCreateKeyExW': {
          if (slot.denied) return 5;
          const creating = call === 'RegCreateKeyExW';
          if (!creating) assert.equal(args[2], 8); // REG_OPTION_OPEN_LINK
          const flags = Number(args[creating ? 5 : 3]);
          assert.ok(flags & 0x100); // fixed 64-bit view
          if (args[1] === 'Run') {
            if (!slot.key && !creating) return 2;
            if (slot.changed && (flags & 2)) slot.bytes = foreign;
            slot.key = true;
          }
          if (creating) buffer(8).writeUInt32LE(slot.raced ? 2 : 1);
          buffer(creating ? 7 : 4).writeBigUInt64LE(BigInt(++slot.open));
          return 0;
        }
        case 'RegCloseKey': --slot.open; return 0;
        case 'RegQueryValueExW': {
          if (args[1] === 'SymbolicLinkValue') {
            if (!slot.linked) return 2;
            buffer(3).writeUInt32LE(6);
            return 0;
          }
          assert.equal(args[1], 'NekoNextElectron');
          if (!slot.bytes) return 2;
          buffer(3).writeUInt32LE(slot.type);
          buffer(5).writeUInt32LE(slot.bytes.length);
          if (slot.bytes.length > buffer(4).length) return 234;
          slot.bytes.copy(buffer(4));
          return 0;
        }
        case 'RegSetValueExW': case 'RegDeleteValueW':
          ++slot.writes;
          assert.equal(args[1], 'NekoNextElectron');
          if (slot.writeError) return slot.writeError;
          if (call === 'RegSetValueExW') {
            assert.equal(args[3], 1);
            assert.equal(args[5], owned.length);
            assert.deepEqual(buffer(4), owned);
            slot.bytes = slot.replaced ? foreign : buffer(4);
          } else slot.bytes = null;
          return 0;
        default: return assert.fail(call);
      }
    };
  }})};
  const ffi = api as unknown as Parameters<typeof loginItem>[0];
  const env = t.mock.property(process, 'env', { NEKO_NEXT_HOME:'C:\\Fixture' });
  assert.throws(() => loginItem(ffi), Fault);
  env.mock.mockImplementation({});
  const item = loginItem(ffi);
  assert.equal(item.read(), false);
  assert.equal(item.set(false), false);
  assert.equal(slot.key, false);
  assert.equal(item.set(true), true);
  assert.equal(item.set(true), true);
  assert.equal(item.read(), true);
  assert.equal(item.set(false), false);
  assert.equal(slot.writes, 2);
  for (const [type, bytes] of [[1, foreign], [1, Buffer.from(exe + ' --background\0', 'utf16le')],
      [1, owned.subarray(0, -2)], [1, Buffer.concat([owned, Buffer.alloc(2)])],
      [1, Buffer.alloc(530)], [2, owned], [3, owned]] as const) {
    Object.assign(slot, { type, bytes });
    assert.equal(item.read(), 'other');
    assert.throws(() => item.set(false), Fault);
    assert.throws(() => item.set(true), Fault);
  }
  Object.assign(slot, { type:1, bytes:owned, changed:true });
  assert.throws(() => item.set(false), Fault);
  assert.equal(item.read(), 'other');
  slot.linked = true;
  assert.equal(item.read(), 'unavailable');
  assert.throws(() => item.set(true), Fault);
  slot.linked = false;
  slot.denied = true;
  assert.equal(item.read(), 'unavailable');
  assert.throws(() => item.set(false), Fault);
  assert.equal(slot.writes, 2);
  Object.assign(slot, { changed:false, denied:false, bytes:null, writeError:5 });
  assert.throws(() => item.set(true), Fault);
  assert.equal(item.read(), false);
  Object.assign(slot, { key:false, raced:true, writeError:0 });
  assert.throws(() => item.set(true), Fault);
  assert.equal(slot.writes, 3);
  Object.assign(slot, { raced:false, replaced:true });
  assert.throws(() => item.set(true), Fault);
  assert.equal(item.read(), 'other');
  assert.equal(slot.writes, 4);

  const token = 'C:\\Neko\\NekoNextElectron.exe';
  path.mock.mockImplementation(token);
  slot.bytes = Buffer.from(token + ' --background\0', 'utf16le');
  assert.equal(item.read(), 'other'); // current executable moved
  const previous = loginItem(ffi);
  assert.equal(previous.read(), true); // old Electron single-token command
  assert.equal(previous.set(false), false);
  assert.equal(slot.open, 0);
});
