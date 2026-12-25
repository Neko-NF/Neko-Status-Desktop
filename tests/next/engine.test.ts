import { test, type TestContext } from 'node:test';
import { strict as assert } from 'node:assert';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as idle } from 'node:timers/promises';
import { Engine, trayLine, type Environment } from '../../client/host/engine';
import { DEFAULTS, emptyScope, type ImageResult, type Snapshot } from '../../client/shared/model';
import { Fault } from '../../client/shared/validate';
import { ReportTakeover } from '../../client/host/protocol';
import { Updater } from '../../client/host/update';
import { Store, type Profile, type Vault } from '../../client/host/store';

const seconds = 1000;
const grant = { title: true, screen: true, excluded: ['PRIVATE.exe'] };
function fixture(o: { saved?: boolean; windows?: boolean; monitorUnavailable?: boolean; locked?: boolean; store?: Store } = {}) {
  const logs: string[] = [], shots: Snapshot[] = [];
  const clock = { wall: 1000 * 1000, mono: 2000, previous: 'clear' as Snapshot['previous'], open: true };
  const profile: Profile = { endpoint: 'https://demo.example', key: o.saved ? 'private-key' : null,
    excluded: [], migration: null, prefs: { ...DEFAULTS } };
  const env: Environment = {
    now: () => clock.wall, elapsed: () => clock.mono, random: () => 0.5,
    device: '工作电脑', windows: o.windows ?? true, canSave: true, canPair: () => clock.open,
    sessionMonitorUnavailable: o.monitorUnavailable,
    sample: at => { logs.push('sample'); return { at, cpu: 20, used: 300, total: 400, ac: true, battery: 92 }; },
    power: () => ({ away: false, ac: true, battery: 91 }),
    previous: () => clock.previous,
    getStartup: () => false, setStartup: value => value,
    notify: () => shots.push(engine.snapshot()), hide: () => { clock.open = false; logs.push('hide'); }, quit: () => logs.push('quit'),
    source: {
      locked: () => false,
      foreground: () => { logs.push('foreground'); return { title: 'A hidden caption', name: 'secret-editor.exe', id: 'win-1' }; },
      thumbnail: async () => { logs.push('thumbnail'); return { width: 64, height: 40, pixels: Buffer.alloc(64 * 40 * 4, 166) }; },
    },
    store: o.store ?? {
      storageBlocked: false, checkPairing: () => {}, grantCurrent: () => true,
      read: () => ({ profile: structuredClone(profile), legacy: 'none', priorFeatures: [], warning: false,
        storageBlocked: false, locked: !!o.locked }),
      write: data => { logs.push('write'); Object.assign(profile, structuredClone(data)); },
      reviewMigration: () => { throw new Fault('legacy'); },
      migration: () => { throw new Fault('legacy'); },
    },
    api: {
      pair: async cmd => { logs.push('pair'); return cmd.secret; },
      authorize: async () => { logs.push('validate'); },
      send: async (_, data) => { logs.push('sent-' + data.screen); return data.screen === 'mosaic' ? 'stored' : 'none'; },
      exit: async (_, where) => { logs.push('exit-' + where); },
    },
    updater: {
      run: async action => { logs.push(action); },
      clear: () => logs.push('reset-update'), stop: () => logs.push('cancel-update'),
    },
  };
  const engine = new Engine(env);
  const state = () => engine.snapshot();
  const send = (kind: string, params = {}) => engine.request({ kind, ...params });
  const edit = (kind: string, params = {}) => send(kind, { context: state().context, ...params });
  const verify = (remember = false, context = state().context) => send('pair', { user: '', method: 'key',
    secret: 'private-key', endpoint: 'https://demo.example', remember, context });
  const pair = async (remember = false) => {
    const context = state().context;
    const result = await verify(remember, context);
    return result.issue ? result : send('acceptPair', { context });
  };
  const start = (minutes = 0, scope = grant) => edit('start', { scope, minutes });
  const step = async (ms = 0, wall = ms) => {
    clock.wall += wall; clock.mono += ms;
    engine.tick();
    await idle();
    return state();
  };
  return { env, engine, logs, shots, state, clock, send, edit, pair, verify, start, step, profile };
}

test('missing Windows bindings leave local readings and removal usable without transmitting credentials', async () => {
  const f = fixture({ windows:false, monitorUnavailable:true });
  assert.equal(f.state().sessionMonitorUnavailable,true);
  assert.equal((await f.pair()).issue,'sessionMonitor');
  assert.equal((await f.edit('pair', {method:'login',endpoint:'https://demo.example',user:'synthetic',
    secret:'dummy',remember:false})).issue,'sessionMonitor');
  assert.equal((await f.edit('settings',{prefs:DEFAULTS})).issue,'sessionMonitor');
  assert.equal((await f.step()).samples.length,1);
  assert.deepEqual(f.logs,['sample']);
  const g = fixture({saved:true, windows:false, monitorUnavailable:true});
  assert.equal((await g.start(0,emptyScope())).issue,'sessionMonitor');
  await g.step();
  assert.deepEqual(g.logs,['sample']);
  assert.equal((await g.edit('forget')).state.paired,false);
  assert.equal(g.profile.key,null);
});

test('local first. Closed histories are bounded, no remote tasks or fake zero when a sensor fails', async () => {
  const { env, state, logs, step, engine } = fixture();
  assert.equal(state().stage, 'local');
  assert.equal(state().lastAck, null);
  assert.equal(engine.delay(), 0);
  for (let i = 0; i < 65; ++i) { await step(5000); assert.equal(engine.delay(), 5000); }
  assert.equal(state().samples.length, 60);
  assert.ok(logs.every(x => x === 'sample'));
  env.sample = () => { throw new Error('unavailable'); };
  const sample = (await step(5000)).samples.at(-1);
  assert.equal(sample?.cpu, null);
  assert.equal(sample?.used, null);
  const view = state();
  view.prefs.interval = 5;
  view.samples.length = 0;
  assert.equal(state().prefs.interval, 10);
  assert.equal(state().samples.length, 60);
});

test('pair is separate from grant. Restoring a saved key does not resume. Secrets never cross window IPC', async () => {
  const f = fixture();
  const stale = f.state().context;
  assert.equal((await f.pair()).state.stage, 'ready');
  assert.equal(f.profile.key, null);
  assert.equal((await f.send('start', { context: stale, scope: grant, minutes: 0 })).issue, 'stale');
  assert.equal((await f.pair()).issue, 'busy');
  await f.step(60000);
  assert.ok(!f.logs.includes('validate'));
  await f.start(30);
  assert.equal(f.state().stage, 'queued');
  await f.step();
  assert.equal(f.state().stage, 'confirmed');
  assert.equal(f.state().receipts[0]?.imageResult, 'stored');
  assert.doesNotMatch(JSON.stringify(f.shots), /private-key|A hidden caption|secret-editor|pixels|fingerprint/);
  const saved = fixture({ saved: true });
  assert.equal((await saved.step(60000)).stage, 'ready');
  assert.deepEqual(saved.logs, ['sample']);
  const savedPair = fixture();
  await savedPair.pair(true);
  assert.equal(savedPair.profile.key, 'private-key');
  await savedPair.edit('forget');
  assert.equal(savedPair.profile.key, null);
});

test('cancelled pair or failed persistence never grants authority', async () => {
  const f = fixture();
  const delayed = Promise.withResolvers<string>();
  let aborted = false;
  f.env.api.pair = async (_, signal) => {
    signal.addEventListener('abort', () => { aborted = true; });
    return delayed.promise;
  };
  const connect = f.pair(true);
  assert.equal(f.state().connecting, true);
  assert.equal((await f.pair()).issue, 'busy');
  await f.send('cancel');
  delayed.resolve('late-key');
  assert.equal((await connect).issue, 'cancelled');
  assert.ok(aborted);
  assert.equal(f.profile.key, null);
  assert.equal(f.state().paired, false);
  f.env.store.write = () => { throw new Fault('storage'); };
  assert.equal((await f.pair(true)).issue, 'storage');
  assert.equal(f.state().paired, false);
  const g = fixture({ locked: true });
  assert.equal((await g.edit('settings', { prefs: { ...DEFAULTS, interval: 5 } })).issue, 'secret');
  assert.equal((await g.pair(true)).issue, 'secret');
  assert.deepEqual(g.logs, []);
  assert.equal((await g.edit('forget')).state.lockedCredential, false);
});

function localProfile(t: TestContext) {
  const folder = mkdtempSync(join(tmpdir(), 'neko-pairing-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const primary = join(folder, 'profile.v1.json');
  const backup = primary + '.bak';
  const keys = new Map<string, string>();
  const vault: Vault = {
    encrypt: value => { const id = 'handle-' + keys.size; keys.set(id, value); return Buffer.from(id); },
    decrypt: value => keys.get(value.toString()) ?? '',
  };
  const open = () => new Store(folder, [], vault);
  const launch = () => fixture({ store: open() });
  const profile: Profile = { prefs: { ...DEFAULTS }, migration: null, excluded: ['Private.exe'],
    endpoint: 'https://initial.example', key: null };
  return { folder, primary, backup, profile, open, launch };
}

test('a replaced, missing or unreadable profile cannot start sharing with an old key or list', async t => {
  for (const operation of ['replace', 'remove', 'truncate', 'change settings'] as const) {
    const { folder, primary, profile, open, launch } = localProfile(t);
    open().write({ ...profile, key:'synthetic' });
    const f = launch();
    if (operation === 'remove') renameSync(primary, join(folder,'moved'));
    else if (operation === 'truncate') writeFileSync(primary,'{');
    else open().write({ ...profile, excluded:['secret-editor.exe'] });
    if (operation === 'change settings') {
      assert.equal((await f.edit('settings',{prefs:{...DEFAULTS,theme:'dark'}})).issue,'storage');
      assert.equal(f.state().storageBlocked,true);
    }
    assert.equal((await f.start(0,{...grant,excluded:profile.excluded})).issue,'storage',operation);
    assert.equal((await f.step()).storageBlocked,true);
    assert.deepEqual(f.logs,['sample']);
    if (operation === 'replace') {
      const restored = launch().state();
      assert.deepEqual(restored.scope.excluded,['secret-editor.exe']);
      assert.equal(restored.paired,false);
    }
  }
});

test('the profile is checked across preflight, capture, retry and an explicit exit', async t => {
  for (const at of ['before preflight','during preflight','during capture','retry','exit'] as const) {
    const { primary, profile, open, launch } = localProfile(t);
    open().write({ ...profile,key: 'synthetic' });
    const f = launch();
    const replace = () => open().write({ ...profile,excluded:['secret-editor.exe'] });
    await f.start(0,{...grant,excluded:profile.excluded});
    if (at === 'before preflight' || at === 'exit') replace();
    if (at === 'during preflight') f.env.api.authorize = async () => { replace(); };
    if (at === 'during capture') f.env.source.thumbnail = async () => {
      replace(); return { width:96,height:60,pixels:Buffer.alloc(96*60*4,200) };
    };
    if (at === 'retry') {
      f.env.api.authorize = async () => { throw new Fault('offline'); };
      assert.equal((await f.step()).stage,'waiting');
      replace();
      f.env.api.authorize = async () => { f.logs.push('validate'); };
    }
    if (at === 'exit') await f.engine.shutdown('tray');
    else {
      const stopped = await f.step(10_000);
      assert.equal(stopped.stage,'paused',at);
      assert.equal(stopped.storageBlocked,true);
      assert.equal(stopped.receipts.length,0);
      await f.step(90_000);
    }
    assert.ok(!f.logs.some(e => e.startsWith('sent-') || e.startsWith('exit-')),at);
    if (at !== 'during capture') assert.ok(!f.logs.includes('foreground') && !f.logs.includes('validate'),at);
    assert.equal(JSON.parse(readFileSync(primary,'utf8')).protectedKey,null);
  }
});

test('a failed settings write cancels a pending report if another copy changed the profile', async t => {
  const { profile, open, launch } = localProfile(t);
  open().write(profile);
  const f = launch();
  await f.pair(false);
  const result = Promise.withResolvers<ImageResult>();
  let cancelled = false;
  f.env.api.send = async (_auth, _data, _power, signal) => {
    signal.addEventListener('abort', () => { cancelled = true; });
    return result.promise;
  };
  await f.start();
  assert.equal((await f.step()).receipts[0]?.outcome,'pending');
  open().write({...profile,excluded:['secret-editor.exe']});
  assert.equal((await f.edit('settings',{prefs:{...DEFAULTS,theme:'dark'}})).issue,'storage');
  assert.ok(cancelled);
  result.resolve('stored');
  const last = await f.step(40_000);
  assert.equal(last.receipts[0]?.outcome,'unknown');
  assert.equal(last.stage,'paused');
  assert.equal(last.lastAck,null);
  assert.equal(last.storageBlocked,true);
  assert.deepEqual(open().read().profile.excluded,['secret-editor.exe']);
});

test('incomplete startup never sends a password or key, even after the original file becomes readable', async t => {
  for (const kind of ['directory', 'oversized', 'encoding', 'future', 'backup']) {
    const { folder, primary, backup, profile, open, launch } = localProfile(t);
    const target = kind === 'backup' ? backup : primary;
    const original = kind === 'directory' ? null
      : kind === 'oversized' ? Buffer.alloc(128 * 1024 + 1, 65)
      : kind === 'encoding' ? Buffer.from([0xff, 0xfe, 0])
      : Buffer.from('{"version":2,"extra":"unreadable-fixture"}');
    if (original) writeFileSync(target, original);
    else mkdirSync(target);
    const f = launch();
    const before = f.state();
    assert.ok(before.storageWarning && before.storageBlocked && !before.lockedCredential && !before.paired);
    for (const remember of [false, true]) {
      for (const method of ['key', 'login']) {
        const context = f.state().context;
        const result = await f.send('pair', { method, context, remember, user: method === 'login' ? 'test-user' : '',
          endpoint: remember ? 'https://other.example' : before.endpoint, secret: 'synthetic-secret' });
        assert.equal(result.issue, 'storage');
        assert.equal(result.state.context, context + 1);
        assert.equal(result.state.endpoint, before.endpoint);
        assert.equal((await f.send('acceptPair', { context })).issue, 'stale');
      }
    }
    assert.deepEqual(f.logs, []);
    assert.ok(f.shots.every(s => !s.connecting && !s.paired && s.storageBlocked && s.stage === 'local'));
    assert.doesNotMatch(JSON.stringify(f.shots), /unreadable-fixture|synthetic-secret|test-user|other\.example/);
    assert.deepEqual(readdirSync(folder), [kind === 'backup' ? 'profile.v1.json.bak' : 'profile.v1.json']);
    if (original) assert.deepEqual(readFileSync(target), original);
    else assert.deepEqual(readdirSync(target), []);

    renameSync(target, join(folder, 'preserved'));
    open().write(profile);
    const repaired = readFileSync(primary);
    assert.equal((await f.verify()).issue, 'storage');
    assert.deepEqual(f.logs, []);
    assert.deepEqual(readFileSync(primary), repaired);
    const fresh = launch();
    assert.equal(fresh.state().storageBlocked, false);
    assert.equal(fresh.state().endpoint, profile.endpoint);
    const result = await fresh.pair();
    assert.equal(result.issue, undefined);
    assert.equal(result.state.stage, 'ready');
    assert.deepEqual(fresh.logs, ['pair']);
    assert.deepEqual(open().read().profile.excluded, profile.excluded);
  }
});

test('preflight checks both targets on every attempt without turning a temporary lock into a permanent block', async t => {
  for (const file of ['primary', 'backup'] as const) {
    const home = localProfile(t);
    const { primary, profile, open, launch, folder } = home;
    open().write(profile);
    const original = readFileSync(primary);
    const f = launch();
    const block = () => {
      if (file === 'primary') renameSync(primary, join(folder, 'preserved'));
      mkdirSync(home[file]);
    };
    const unblock = () => {
      rmdirSync(home[file]);
      if (file === 'primary') renameSync(join(folder, 'preserved'), primary);
    };
    block();
    const first = await f.verify();
    assert.equal(first.issue, 'storage');
    assert.ok(first.state.storageWarning && !first.state.storageBlocked);
    assert.deepEqual(f.logs, []);
    unblock();
    assert.equal((await f.verify()).issue, undefined);
    block();
    const late = await f.edit('acceptPair');
    assert.equal(late.issue, 'storage');
    assert.ok(!late.state.paired && !late.state.connecting && !late.state.storageBlocked);
    unblock();
    assert.deepEqual(readFileSync(primary), original);
    const retry = await f.pair();
    assert.equal(retry.issue, undefined);
    assert.ok(retry.state.paired && !retry.state.storageWarning && !retry.state.storageBlocked);
    assert.deepEqual(f.logs, ['pair', 'pair']);
  }
});

test('readable backup recovery allows pairing and preserves all exclusions', async t => {
  const { primary, profile, open, launch } = localProfile(t);
  open().write(profile);
  open().write(profile);
  writeFileSync(primary, '{');
  const f = launch();
  assert.ok(f.state().storageWarning && !f.state().storageBlocked);
  const result = await f.pair();
  assert.equal(result.issue, undefined);
  assert.ok(result.state.paired && !result.state.storageWarning);
  assert.deepEqual(open().read().profile.excluded, profile.excluded);
});

test('a newly incomplete migration blocks start with a saved key without interfering with revocation', async t => {
  const { primary, profile, open, launch, folder } = localProfile(t);
  open().write({ ...profile, key: 'synthetic-saved' });
  const f = launch();
  assert.ok(f.state().paired && f.state().saved && !f.state().storageBlocked);
  const preview = await f.edit('reviewMigration');
  assert.ok(preview.migration);
  const preserved = join(folder, 'preserved');
  renameSync(primary, preserved);
  mkdirSync(primary);
  const failed = await f.edit('migrate', { apply: false, reviewId:preview.migration.reviewId });
  assert.equal(failed.issue, 'storage');
  assert.ok(failed.state.storageBlocked && failed.state.storageWarning);
  rmdirSync(primary);
  renameSync(preserved, primary);
  const original = readFileSync(primary);
  assert.equal((await f.start(0, f.state().scope)).issue, 'storage');
  assert.equal((await f.step(30_000)).stage, 'ready');
  assert.deepEqual(f.logs, ['sample']);
  const forget = await f.edit('forget');
  assert.equal(forget.issue, 'storage');
  assert.ok(!forget.state.paired && forget.state.lockedCredential && forget.state.storageBlocked);
  assert.deepEqual(readFileSync(primary), original);
});

test('one sender. Late server success after pause is explicitly unknown, withdrawal stays paused', async () => {
  const f = fixture({ saved: true });
  const reply = Promise.withResolvers<ImageResult>();
  let sends = 0, aborted = false;
  f.env.api.send = async (_auth, _data, _power, signal) => {
    sends++;
    signal.addEventListener('abort', () => { aborted = true; });
    return reply.promise;
  };
  await f.start();
  await f.step();
  await f.step(50_000);
  assert.equal(sends, 1);
  assert.equal(f.state().receipts[0]?.outcome, 'pending');
  assert.equal((await f.send('retry')).issue, 'busy');
  await f.send('pause');
  assert.equal(f.state().receipts[0]?.outcome, 'unknown');
  assert.equal(f.state().receipts[0]?.imageResult, 'unknown');
  assert.equal(aborted, true);
  await f.edit('withdraw', { item: 'screen' });
  reply.resolve('stored');
  await f.step(500_000);
  assert.equal(f.state().stage, 'paused');
  assert.equal(f.state().lastAck, null);
  assert.deepEqual(f.state().scope, { ...grant, screen: false });
  assert.equal(sends, 1);
  await f.edit('withdraw', { item: 'all' });
  assert.equal(f.state().scope.title, false);
});

test('one displayed grant permits consecutive reductions but cannot modify its successor', async () => {
  for (const item of ['screen','all']) {
    const f = fixture({ saved:true });
    await f.start();
    const context = f.state().context;
    const change = await f.edit('settings', { prefs:{ ...DEFAULTS, theme:'dark' } });
    assert.equal(change.issue, undefined);
    assert.ok(change.state.context > context);
    const one = await f.send('withdraw', { context, item:'title' });
    assert.equal(one.issue, undefined);
    assert.equal(one.state.scope.screen, true);
    assert.equal((await f.send('forget', { context })).issue, 'stale');
    const two = await f.send('withdraw', { context, item });
    assert.equal(two.issue, undefined);
    assert.equal(two.state.scope.title || two.state.scope.screen, false);
    assert.equal(two.state.stage, item === 'all' ? 'paused' : 'queued');
    assert.equal((await f.send('withdraw', { context, item:'all' })).state.stage, 'paused');
    await f.start();
    for (const old of [context, two.state.context, f.state().context + 1]) {
      assert.equal((await f.send('withdraw', { context:old, item:'all' })).issue, 'stale');
      assert.deepEqual(f.state().scope, grant);
      assert.equal(f.state().stage, 'queued');
    }
  }
});

test('expiry is checked at every async boundary on either clock, even before a timer can run', async () => {
  for (const clock of ['wall', 'mono'] as const) {
    const f = fixture({ saved: true });
    const gate = Promise.withResolvers<void>();
    f.env.api.authorize = async () => gate.promise;
    await f.start(15);
    await f.step();
    f.clock[clock] += 900_001;
    gate.resolve();
    await idle();
    assert.equal(f.state().stage, 'expired');
    assert.ok(!f.logs.includes('foreground'));
    assert.equal(f.state().receipts.length, 0);
    assert.equal(f.state().nextAt, null);
    assert.equal(f.state().until, null);
  }
});

test('slow profile checks cannot carry work or a late reply across the grant deadline', async () => {
  for (const clock of ['wall', 'mono'] as const) {
    for (const phase of ['preflight','capture','dispatch','ack','error','exit'] as const) {
      const f = fixture({ saved: true });
      await f.start(15);
      const stopOn = { preflight:1, capture:2, dispatch:3, ack:4, error:4, exit:1 }[phase];
      let checks = 0;
      f.env.store.grantCurrent = () => {
        if (++checks === stopOn) f.clock[clock] += 900_000;
        return true;
      };
      if (phase === 'exit') {
        await f.engine.shutdown('tray');
        assert.ok(!f.logs.includes('exit-tray'),clock);
      } else {
        if (phase === 'error') f.env.api.send = async () => { throw new Fault('denied'); };
        const stopped = await f.step();
        assert.equal(stopped.stage,'expired',phase);
        assert.equal(stopped.lastAck,null,phase);
        assert.equal(stopped.nextAt,null,phase);
        if (phase === 'ack' || phase === 'error') {
          assert.equal(stopped.receipts[0]?.outcome,'unknown',phase);
        } else {
          assert.equal(stopped.receipts.length,0,phase);
          assert.ok(!f.logs.some(e=>e.startsWith('sent-')),phase);
          if (phase !== 'dispatch') assert.ok(!f.logs.includes('foreground'),phase);
          if (phase === 'preflight') assert.ok(!f.logs.includes('validate'),phase);
        }
      }
      assert.equal(checks,stopOn,phase);
    }
  }
});

test('a desktop locked during the final disk read drops the already collected content', async () => {
  const f = fixture({saved:true});
  await f.start(15);
  let reads = 0;
  f.env.store.grantCurrent = () => { reads++; return true; };
  f.env.source.locked = () => reads >= 3;
  const next = await f.step();
  assert.ok(f.logs.includes('thumbnail'));
  assert.ok(!f.logs.some(e=>e.startsWith('sent-')));
  assert.equal(next.receipts.length,0);
  assert.equal(next.stage,'queued');
});

test('a takeover reply stops sharing but cannot mark the sent image rejected or acknowledged', async () => {
  for (const conflict of [true, false]) {
    const f = fixture({ saved: true });
    await f.start(15);
    const previous = await f.step();
    assert.equal(previous.receipts[0]?.outcome, 'confirmed');
    let sends = 0;
    f.env.api.send = async (_, capture) => {
      sends++;
      assert.ok(capture.png);
      throw conflict ? new ReportTakeover() : new Fault('denied');
    };
    const stopped = await f.step(10000);
    assert.equal(stopped.stage, 'denied');
    assert.equal(trayLine(stopped), '设备验证异常，已停发');
    assert.equal(stopped.issue, 'denied');
    assert.equal(stopped.receipts[0]?.outcome, conflict ? 'unknown' : 'rejected');
    assert.equal(stopped.receipts[0]?.imageResult, 'unknown');
    assert.equal(stopped.receipts[0]?.acknowledgedAt, null);
    assert.equal(stopped.lastAck, previous.lastAck);
    assert.equal(stopped.nextAt, null);
    assert.equal(stopped.until, null);
    assert.equal((await f.start()).issue, 'denied');
    await f.step(100000);
    assert.equal(sends, 1);
    assert.equal(f.logs.filter(x => x === 'thumbnail').length, 2);
  }
});

test('unknown delivery, base-only fresh retry, ordinary next frame and bounded rolling history', async () => {
  const f = fixture({ saved: true });
  const delivery = f.env.api.send;
  await f.start();
  const before = await f.step();
  f.env.api.send = async () => { throw new Fault('unconfirmed'); };
  const failed = await f.step(10000);
  assert.equal(failed.stage, 'waiting');
  assert.equal(failed.lastAck, before.lastAck);
  assert.equal(failed.receipts[0]?.outcome, 'unknown');
  assert.equal(failed.nextAt, failed.now + 5000);
  f.env.api.send = delivery;
  await f.send('retry');
  assert.equal((await f.send('retry')).issue, 'busy');
  const back = await f.step();
  assert.equal(back.stage, 'confirmed');
  assert.equal(back.receipts[0]?.screen, 'retry');
  assert.equal(back.receipts[0]?.title, 'retry');
  assert.equal(back.receipts[1]?.outcome, 'unknown');
  assert.equal(f.logs.filter(x => x === 'thumbnail').length, 2);
  const regular = await f.step(10_000);
  assert.equal(regular.receipts[0]?.screen, 'mosaic');
  for (let i = 0; i < 20; ++i) await f.step(10000);
  assert.equal(f.state().receipts.length, 12);
  assert.equal(new Set(f.state().receipts.map(r => r.id)).size, 12);
  await f.edit('forget');
  assert.equal(f.state().receipts.length, 0);
  assert.equal(f.state().lastAck, null);
});

test('limits do not admit a manual bypass. Conflicts prevent observation and end the grant', async () => {
  const f = fixture({ saved: true });
  await f.start();
  f.env.api.authorize = async () => { throw new Fault('limited', 90); };
  const waiting = await f.step();
  assert.equal(waiting.stage, 'limited');
  assert.equal(waiting.nextAt, waiting.now + 90_000);
  assert.equal((await f.send('retry')).issue, 'limited');
  await f.edit('withdraw', { item: 'screen' });
  assert.equal(f.state().nextAt, waiting.nextAt);
  f.env.api.authorize = async () => { throw new Fault('denied'); };
  assert.equal((await f.step(89_999)).stage, 'limited');
  assert.equal((await f.step(1)).stage, 'denied');
  assert.ok(!f.logs.includes('foreground'));
  assert.equal(f.state().receipts.length, 0);
  assert.equal((await f.start()).issue, 'denied');
});

test('pause cancels collection. An old foreground cannot be sent by another session', async () => {
  const f = fixture({ saved: true });
  const pending = Promise.withResolvers<Awaited<ReturnType<typeof f.env.source.thumbnail>>>();
  f.env.source.thumbnail = () => pending.promise;
  await f.start();
  await f.step();
  await f.edit('forget');
  await f.pair();
  await f.start(0, emptyScope());
  await f.step();
  pending.resolve({ width: 64, height: 40, pixels: Buffer.alloc(64 * 40 * 4, 233) });
  await idle();
  assert.deepEqual(f.logs.filter(x => x.startsWith('sent-')), ['sent-off']);
  assert.equal(f.state().receipts.length, 1);
});

test('other resident clients block start or stop this instance before collection', async () => {
  const f = fixture({ saved: true });
  f.clock.previous = 'unknown';
  assert.equal((await f.start()).issue, 'legacy');
  f.clock.previous = 'running';
  assert.equal((await f.start()).issue, 'legacy');
  f.clock.previous = 'clear';
  await f.start();
  f.clock.previous = 'running';
  assert.equal((await f.step()).stage, 'paused');
  assert.ok(!f.logs.includes('validate'));
  assert.ok(!f.logs.includes('foreground'));
  assert.equal(f.state().issue, 'legacy');
  const linux = fixture({ saved: true, windows: false });
  assert.equal((await linux.start()).issue, 'unavailable');
  assert.equal((await linux.start(0, emptyScope())).state.stage, 'queued');
});

test('exit is idempotent and only an active sharing session emits an explicit lifecycle event', async () => {
  for (const running of [false, true]) {
    const f = fixture({ saved: true });
    if (running) { await f.start(); await f.step(); }
    await f.send('hide');
    assert.ok(f.logs.includes('hide'));
    await Promise.all([f.engine.shutdown('tray'), f.engine.shutdown('window_close')]);
    const count = f.logs.length;
    await f.step(300 * seconds);
    assert.equal(f.logs.length, count);
    assert.deepEqual(f.logs.filter(x => x.startsWith('exit-')), running ? ['exit-tray'] : []);
    assert.equal(f.logs.filter(x => x === 'quit').length, 1);
    assert.equal((await f.start()).issue, 'cancelled');
  }
});

test('system session end cancels outstanding delivery and never initiates a lifecycle request', async () => {
  const f = fixture({ saved: true });
  const delayed = Promise.withResolvers<ImageResult>();
  let stopped = false;
  f.env.api.send = async (_auth, _data, _power, signal) => {
    signal.addEventListener('abort', () => { stopped = true; });
    return delayed.promise;
  };
  await f.start();
  await f.step();
  assert.equal(f.state().receipts[0]?.outcome, 'pending');
  await f.engine.shutdown();
  assert.ok(stopped);
  assert.equal(f.engine.delay(), Infinity);
  delayed.resolve('stored');
  await f.step(60000);
  assert.equal(f.state().receipts[0]?.outcome, 'unknown');
  assert.equal(f.logs.filter(x => x === 'quit').length, 1);
  assert.ok(!f.logs.some(x => x.startsWith('exit-')));
});

test('saving exclusions is independent of authorization and cannot change a running grant', async () => {
  const f = fixture();
  const draft = ['Private.exe'];
  const saved = await f.edit('rules',{ excluded: draft });
  assert.equal(saved.issue, undefined);
  draft.length = 0;
  assert.deepEqual(f.profile.excluded, ['Private.exe']);
  assert.deepEqual(f.state().scope, { title:false, screen:false, excluded:['Private.exe'] });
  assert.deepEqual(f.logs, ['write']);
  await f.pair();
  await f.start();
  assert.equal((await f.edit('rules',{ excluded: [] })).issue, 'busy');
  assert.deepEqual(f.state().scope, grant);
  const stale = f.state().context;
  await f.send('pause');
  assert.equal((await f.send('rules',{ context: stale, excluded: [] })).issue, 'stale');
  f.env.store.write = () => { throw new Fault('storage'); };
  assert.equal((await f.edit('rules',{ excluded: [] })).issue, 'storage');
  assert.deepEqual(f.profile.excluded,grant.excluded);
  assert.equal(f.state().stage,'paused');
});

test('a failed rule write survives a settings change and needs review before sharing foreground data', async () => {
  for (const action of ['rules','start']) {
    const f = fixture({saved:true});
    const write = f.env.store.write;
    f.env.store.write = () => { throw new Fault('storage'); };
    const failed = action === 'rules' ? await f.edit('rules',{excluded:grant.excluded}) : await f.start();
    assert.equal(failed.issue,'storage');
    assert.equal(failed.state.ruleSaveFailed,true);
    assert.ok(!JSON.stringify(failed).includes(grant.excluded[0]!));
    f.env.store.write = write;
    assert.equal((await f.edit('settings',{prefs:DEFAULTS})).issue,undefined);
    assert.ok(f.state().ruleSaveFailed && !f.state().storageWarning);
    assert.equal((await f.start()).issue,'stale');
    assert.equal((await f.start(0,emptyScope())).issue,undefined);
    await f.send('pause');
    assert.ok(f.state().ruleSaveFailed);
    assert.equal((await f.start()).issue,'stale');
    const retry = await f.edit('start',{scope:grant,minutes:15,reviewedRules:true});
    assert.equal(retry.issue,undefined);
    assert.equal(retry.state.ruleSaveFailed,undefined);
    assert.deepEqual(f.profile.excluded,grant.excluded);
    assert.deepEqual(retry.state.scope,grant);
  }
});

test('a failed rule write can be retried without starting a grant', async () => {
  const f = fixture({saved:true});
  const write = f.env.store.write;
  f.env.store.write = () => { throw new Fault('storage'); };
  assert.equal((await f.edit('rules',{excluded:[]})).issue,'storage');
  f.env.store.write = write;
  const saved = await f.edit('rules',{excluded:[]});
  assert.equal(saved.issue,undefined);
  assert.equal(saved.state.ruleSaveFailed,undefined);
  assert.equal(f.state().stage,'ready');
  assert.deepEqual(f.logs,['write']);
});

test('a conflicting legacy client blocks sending credentials and adopting a pending key', async () => {
  for (const previous of ['running','configured','unknown'] as const) {
    const f = fixture();
    f.clock.previous = previous;
    const refused = await f.verify(true);
    assert.equal(refused.issue,'legacy');
    assert.equal(refused.state.previous,previous);
    assert.equal(refused.state.connecting,false);
    assert.deepEqual(f.logs,[]);
    f.clock.previous = 'clear';
    const verified = await f.verify(true);
    assert.ok(!verified.issue);
    f.clock.previous = previous;
    const reply = await f.send('acceptPair',{context:verified.state.context});
    assert.equal(reply.issue,'legacy');
    assert.equal(reply.state.paired,false);
    assert.equal(reply.state.connecting,false);
    assert.equal(f.profile.key,null);
    assert.deepEqual(f.logs,['pair']);
    assert.equal((await f.send('acceptPair',{context:verified.state.context})).issue,'stale');
  }
});

test('checking legacy processes is local and cannot silently restart a stopped session', async () => {
  const f = fixture({ saved: true });
  await f.start();
  f.clock.previous = 'configured';
  assert.equal((await f.send('recheck')).state.stage,'paused');
  assert.equal(f.state().previous,'configured');
  f.clock.previous = 'clear';
  const s = (await f.send('recheck')).state;
  assert.equal(s.stage,'paused');
  assert.equal(s.previous,'clear');
  assert.equal(s.issue,null);
  assert.deepEqual(f.logs,['write']);
});

test('verification keeps only the device candidate and needs one explicit acceptance in its original context', async () => {
  const f = fixture();
  const context = f.state().context;
  const original = structuredClone(f.profile);
  assert.equal((await f.edit('acceptPair')).issue, 'busy');
  f.env.api.pair = async () => 'issued-device-key';
  const reply = await f.edit('pair', { method: 'login', user: 'example-person', secret: 'example-password',
    endpoint: 'https://new.example/', remember: true });
  assert.equal(reply.issue, undefined);
  assert.equal(reply.state.context, context);
  assert.equal(reply.state.stage, 'local');
  assert.equal(reply.state.connecting, true);
  assert.equal(reply.state.paired, false);
  assert.equal(reply.state.saved, false);
  assert.equal(reply.state.endpoint, original.endpoint);
  assert.equal(reply.state.until, null);
  assert.deepEqual(f.profile, original);
  assert.doesNotMatch(JSON.stringify(f.engine), /example-person|example-password/);
  assert.doesNotMatch(JSON.stringify([reply, f.shots]), /issued-device-key|example-person|example-password|new.example/);
  assert.equal((await f.start()).issue, 'denied');
  assert.equal((await f.edit('settings', { prefs: DEFAULTS })).issue, 'busy');
  assert.equal((await f.edit('rules', { excluded: [] })).issue, 'busy');
  assert.equal((await f.send('install')).issue, 'busy');
  assert.equal((await f.verify()).issue, 'busy');
  assert.deepEqual(f.logs, []);
  const [accepted, replay] = await Promise.all([f.send('acceptPair', { context }), f.send('acceptPair', { context })]);
  assert.equal(accepted.issue, undefined);
  assert.equal(accepted.state.context, context + 1);
  assert.equal(accepted.state.connecting, false);
  assert.equal(accepted.state.paired, true);
  assert.equal(accepted.state.stage, 'ready');
  assert.equal(f.profile.key, 'issued-device-key');
  assert.equal(f.profile.endpoint, 'https://new.example');
  assert.equal(replay.issue, 'stale');
  assert.equal((await f.edit('acceptPair')).issue, 'busy');
  assert.deepEqual(f.logs, ['write']);
  assert.doesNotMatch(JSON.stringify(f.shots), /issued-device-key|example-person|example-password/);
});

test('a cancellation before verification fences delayed IPC and a stale cancel cannot revoke its successor', async () => {
  const f = fixture();
  const context = f.state().context;
  assert.equal((await f.send('cancelPair', { context })).state.context, context + 1);
  assert.equal((await f.verify(true, context)).issue, 'stale');
  assert.deepEqual(f.logs, []);
  await f.verify(true);
  const next = f.state();
  assert.equal((await f.send('cancelPair', { context })).issue, 'stale');
  assert.equal((await f.send('acceptPair', { context })).issue, 'stale');
  assert.deepEqual(f.state(), next);
  assert.equal((await f.edit('acceptPair')).state.paired, true);
  const authorized = f.state();
  assert.deepEqual((await f.edit('cancelPair')).state, authorized);
  assert.deepEqual(f.logs, ['pair', 'write']);
});

test('early accept is busy and a late result or error cannot consume a more recent candidate', async () => {
  for (const reject of [false, true]) {
    const f = fixture();
    const delayed = Promise.withResolvers<string>();
    let aborted = false;
    f.env.api.pair = async (_, signal) => {
      signal.addEventListener('abort', () => { aborted = true; });
      return delayed.promise;
    };
    const old = f.verify(true);
    assert.equal((await f.edit('acceptPair')).issue, 'busy');
    await f.edit('cancelPair');
    assert.ok(aborted);
    f.env.api.pair = async () => 'replacement-device-key';
    assert.equal((await f.verify(true)).issue, undefined);
    const current = f.state();
    if (reject) delayed.reject(new Fault('denied'));
    else delayed.resolve('discarded-key');
    assert.equal((await old).issue, 'cancelled');
    assert.deepEqual(f.state(), current);
    assert.equal((await f.edit('acceptPair')).issue, undefined);
    assert.equal(f.profile.key, 'replacement-device-key');
    assert.deepEqual(f.logs, ['write']);
  }
});

test('verification and disk failures consume their generations without storing or retrying a candidate', async () => {
  const f = fixture();
  f.env.api.pair = async () => { throw new Fault('denied'); };
  const denied = f.state().context;
  assert.equal((await f.verify(true)).issue, 'denied');
  assert.equal(f.state().context, denied + 1);
  assert.equal(f.state().connecting, false);
  assert.equal((await f.send('acceptPair', { context: denied })).issue, 'stale');
  f.env.api.pair = async () => 'temporary-key';
  const failed = (await f.verify(true)).state.context;
  const write = f.env.store.write;
  let attempts = 0;
  f.env.store.write = () => { attempts++; throw new Fault('storage'); };
  const result = await f.send('acceptPair', { context: failed });
  assert.equal(result.issue, 'storage');
  assert.equal(result.state.storageWarning, true);
  assert.equal(result.state.context, failed + 1);
  assert.equal(result.state.connecting, false);
  assert.equal(result.state.paired, false);
  assert.equal(f.profile.key, null);
  assert.doesNotMatch(JSON.stringify(f.engine), /temporary-key/);
  await f.step(60000);
  assert.equal((await f.edit('acceptPair')).issue, 'busy');
  assert.equal(attempts, 1);
  f.env.store.write = write;
  await f.verify(false);
  assert.equal((await f.send('acceptPair', { context: failed })).issue, 'stale');
  const retry = await f.edit('acceptPair');
  assert.equal(retry.state.paired, true);
  assert.equal(retry.state.saved, false);
  assert.equal(retry.state.storageWarning, false);
  assert.equal(f.profile.key, null);
});

test('confirmation expires on either clock with the normal scheduler or a late accept before its tick', async () => {
  for (const source of ['wall', 'mono'] as const) {
    for (const tick of [false, true]) {
      const f = fixture();
      await f.step();
      const context = (await f.verify(true)).state.context;
      await f.step(18_251);
      assert.equal(f.engine.delay(), 1749);
      f.clock[source] += 1749;
      assert.equal(f.engine.delay(), 0);
      if (tick) f.engine.tick();
      assert.equal((await f.send('acceptPair', { context })).issue, 'stale');
      assert.equal(f.state().context, context + 1);
      assert.equal(f.state().connecting, false);
      assert.equal(f.profile.key, null);
      assert.ok(!f.logs.includes('write'));
      assert.doesNotMatch(JSON.stringify(f.engine), /private-key/);
      assert.ok(f.engine.delay() > 0);
    }
  }
});

test('host dismissal, desktop interruption, pause and shutdown erase an unaccepted candidate', async () => {
  for (const action of ['hide', 'lock', 'dismiss', 'cancel', 'cancelPair', 'pause', 'exit']) {
    const f = fixture();
    const context = (await f.verify(true)).state.context;
    if (action === 'lock') f.engine.interruptCapture();
    else if (action === 'dismiss') f.engine.cancelPair();
    else if (action === 'cancelPair') await f.edit(action);
    else await f.send(action);
    assert.equal(f.state().connecting, false, action);
    assert.equal(f.state().paired, false, action);
    assert.equal(f.profile.key, null, action);
    assert.ok(!f.logs.includes('write'), action);
    assert.doesNotMatch(JSON.stringify(f.engine), /private-key/);
    assert.equal((await f.send('acceptPair', { context })).issue, action === 'exit' ? 'cancelled' : 'stale');
  }
});

test('hidden or unavailable windows cannot verify, finish a handshake, or accept its result', async () => {
  const f = fixture();
  const old = f.state().context;
  await f.send('hide');
  assert.equal((await f.verify(true, old)).issue, 'stale');
  assert.equal((await f.verify(true)).issue, 'cancelled');
  assert.deepEqual(f.logs, ['hide']);
  f.clock.open = true;
  const pending = Promise.withResolvers<string>();
  f.env.api.pair = () => pending.promise;
  const inFlight = f.verify(true);
  f.clock.open = false;
  pending.resolve('unsafe');
  assert.equal((await inFlight).issue, 'cancelled');
  assert.equal(f.state().connecting, false);
  f.clock.open = true;
  await f.verify(true);
  f.env.canPair = () => { throw new Error('window no longer exists'); };
  assert.equal((await f.edit('acceptPair')).issue, 'cancelled');
  assert.equal(f.state().connecting, false);
  assert.equal(f.state().paired, false);
  assert.equal(f.profile.key, null);
  assert.ok(!f.logs.includes('write'));
});

test('a lock detected by idle state alone revokes a pending result on the existing sample clock', async () => {
  const f = fixture();
  await f.step();
  const context = (await f.verify(true)).state.context;
  assert.equal(f.engine.delay(), 5000);
  f.clock.open = false;
  await f.step(5000);
  f.clock.open = true;
  assert.equal(f.state().connecting, false);
  assert.equal((await f.send('acceptPair', { context })).issue, 'stale');
  assert.equal(f.profile.key, null);
  assert.ok(!f.logs.includes('write'));
});

test('cancelPair leaves independent updates alone while the original cancel command still cancels both', async () => {
  for (const phase of ['checking', 'downloading'] as const) {
    const f = fixture();
    const update = { phase, version: null, issue: null, rollback: false };
    f.engine.update(update);
    await f.verify();
    await f.edit('cancelPair');
    assert.equal(f.state().connecting, false);
    assert.deepEqual(f.state().update, update);
    assert.deepEqual(f.logs, ['pair']);
    await f.verify();
    await f.send('cancel');
    assert.equal(f.state().connecting, false);
    assert.deepEqual(f.logs, ['pair', 'pair', 'reset-update']);
  }
});

test('pause invalidates a delayed start even from ready or paused and cannot clear a denial', async () => {
  const f = fixture({ saved: true });
  for (const phase of ['ready', 'paused']) {
    const context = f.state().context;
    assert.equal(f.state().stage, phase);
    const stop = await f.send('pause');
    assert.equal(stop.state.context, context + 1);
    assert.equal(stop.state.stage, 'paused');
    assert.equal((await f.send('start', { context, minutes: 0, scope: grant })).issue, 'stale');
    await f.step(5000);
    assert.ok(!f.logs.includes('validate'));
    assert.equal(f.state().nextAt, null);
  }
  f.env.api.authorize = async () => { throw new Fault('denied'); };
  await f.start();
  assert.equal((await f.step()).stage, 'denied');
  assert.equal((await f.send('pause')).state.stage, 'denied');
  assert.equal((await f.start()).issue, 'denied');
});

test('a pause fences a pair that has not arrived yet and forget consumes a single context', async () => {
  const f = fixture();
  const stale = f.state().context;
  assert.equal((await f.send('pause')).state.context, stale + 1);
  assert.equal((await f.verify(true, stale)).issue, 'stale');
  assert.deepEqual(f.logs, []);
  const pending = (await f.verify(true)).state.context;
  const cleared = await f.edit('forget');
  assert.equal(cleared.state.context, pending + 1);
  assert.equal(cleared.state.connecting, false);
  assert.equal(cleared.state.paired, false);
  assert.equal((await f.send('acceptPair', { context: pending })).issue, 'stale');
  assert.equal(f.profile.key, null);
  const g = fixture({ locked: true });
  const locked = g.state().context;
  const blocked = await g.verify(true);
  assert.equal(blocked.issue, 'secret');
  assert.equal(blocked.state.context, locked + 1);
  assert.deepEqual(g.logs, []);
});

test('a tray-only observer receives bounded status without cloning a window history', async t => {
  const f = fixture({saved:true});
  const labels: string[] = [];
  f.env.notify = status => {
    assert.deepEqual(Object.keys(status).sort(),['line','sharing']);
    assert.ok(!JSON.stringify(status).includes('PRIVATE.exe'));
    labels.push(status.line);
  };
  await f.start(0);
  const snapshot = t.mock.method(f.engine,'snapshot');
  for (let i=0;i<72;i++) {
    f.clock.mono += 5000;
    f.clock.wall += 5000;
    f.engine.tick();
    await idle();
  }
  assert.equal(snapshot.mock.callCount(),0);
  assert.equal(f.state().samples.length,60);
  assert.ok(f.logs.filter(s=>s==='validate').length>=12);
  assert.ok(labels.includes('分享中 · 允许标题和保护图'));
  assert.equal(f.engine.trayStatus().line,trayLine(f.state()));
  const copy = f.state();
  copy.samples.length = 0;
  copy.scope.excluded.length = 0;
  assert.equal(f.state().samples.length,60);
  assert.deepEqual(f.state().scope.excluded,['PRIVATE.exe']);
});

test('tray text signals possible legacy activity and distinguishes an expiring grant from a real retry', () => {
  const s = fixture().state();
  for (const stage of ['local', 'ready'] as const) {
    for (const previous of ['running', 'configured', 'unknown'] as const) {
      assert.equal(trayLine({ ...s, stage, previous }), '本版本未分享 · 请检查旧版');
    }
    assert.equal(trayLine({ ...s, stage, previous: 'clear' }), '只在本机');
  }
  for (const stage of ['waiting', 'limited'] as const) {
    const pending = { ...s, stage, nextAt: 200 };
    for (const until of [100, 200]) {
      assert.match(trayLine({ ...pending, until }), /到时停止 · 仅设备状态/);
    }
    for (const until of [null, 201]) {
      assert.match(trayLine({ ...pending, until }), /将重试 · 仅设备状态/);
    }
  }
  assert.equal(trayLine({ ...s, stage: 'queued', scope: grant }), '正在确认 · 允许标题和保护图');
  assert.equal(trayLine({ ...s, stage: 'confirmed', scope: grant }), '分享中 · 允许标题和保护图');
});

test('tray shows the granted categories and never implies that an older client stopped', () => {
  const s = fixture().state();
  for (const stage of ['confirmed', 'queued', 'sending', 'waiting', 'limited'] as const) {
    for (const [title,screen,label] of [
      [false,false,'仅设备状态'], [true,false,'允许标题，截图关闭'],
      [false,true,'允许保护图，标题关闭'], [true,true,'允许标题和保护图'],
    ] as const) {
      const text = trayLine({ ...s, stage, scope: { ...grant, title, screen } });
      assert.equal(text.split(' · ')[1], label);
      assert.doesNotMatch(text, /PRIVATE|demo\.example/);
    }
  }
  for (const previous of ['running','configured','unknown'] as const) {
    for (const stage of ['paused','expired','denied'] as const) {
      const state = { ...s, previous, stage, scope: grant };
      assert.match(trayLine(state), /^本版本(分享已暂停|分享已到期|设备验证异常，已停发) · 请检查旧版$/);
      assert.equal(trayLine({ ...state, sessionMonitorUnavailable: true }), '无法监听锁屏，本版本已停发 · 请退出重开并检查旧版');
    }
  }
});

test('failed disk removal revokes memory immediately, preserves the warning and permits a retry', async () => {
  const f = fixture({saved:true});
  await f.start();
  const write = f.env.store.write;
  f.env.store.write = () => { throw new Fault('storage'); };
  const result = await f.edit('forget');
  assert.equal(result.issue,'storage');
  const s = result.state;
  assert.equal(s.stage,'local');
  assert.ok(!s.paired && s.saved && s.storageWarning && s.lockedCredential);
  assert.equal(s.receipts.length,0);
  const reports = f.logs.filter(x=>x.startsWith('sent')).length;
  await f.step(120_000);
  assert.equal(f.logs.filter(x=>x.startsWith('sent')).length,reports);
  assert.equal((await f.verify()).issue,'secret');
  f.env.store.write = write;
  const retry = await f.edit('forget');
  assert.equal(retry.issue,undefined);
  assert.ok(!retry.state.saved && !retry.state.lockedCredential);
  assert.equal(f.profile.key,null);
});

test('closing a draft invalidates start even after a quick reopen, with no change to a completed grant', async () => {
  for (const phase of ['ready', 'paused']) {
    for (const boundary of ['hide', 'interrupt', 'minimize']) {
      const f = fixture({ saved: true });
      if (phase === 'paused') await f.send('pause');
      const context = f.state().context;
      if (boundary === 'hide') await f.send('hide');
      if (boundary === 'interrupt') f.engine.interruptCapture();
      if (boundary === 'minimize') f.engine.dismissWindow();
      f.clock.open = true;
      assert.equal((await f.send('start', { context, scope: grant, minutes: 15 })).issue, 'stale');
      assert.equal((await f.step()).stage, phase);
      assert.equal(f.state().receipts.length, 0);
      assert(!f.logs.includes('write') && !f.logs.includes('validate'));
      assert.equal((await f.start(15)).state.stage, 'queued');
      const authorized = f.state().context;
      await f.send('hide');
      assert.equal((await f.step()).stage, 'confirmed');
      assert.equal(f.state().context, authorized);
      assert.equal((await f.edit('withdraw', { item: 'all' })).state.stage, 'paused');
      assert.equal((await f.step(120_000)).receipts.length, 1);
    }
  }
});

test('start must still have a visible, unlocked owner before and after slow checks', async () => {
  for (const boundary of ['already hidden', 'cannot tell', 'during probe', 'during write']) {
    const f = fixture({ saved: true });
    const context = f.state().context;
    const check = f.env.canPair;
    if (boundary === 'already hidden') f.clock.open = false;
    if (boundary === 'cannot tell') f.env.canPair = () => { throw new Error('unmapped'); };
    if (boundary === 'during probe') f.env.previous = () => { f.clock.open = false; return 'clear'; };
    if (boundary === 'during write') {
      const write = f.env.store.write;
      f.env.store.write = p => { write(p); f.clock.open = false; };
    }
    assert.equal((await f.start(30)).issue, 'cancelled', boundary);
    assert.equal(f.logs.includes('write'), boundary === 'during write');
    f.clock.open = true;
    f.env.canPair = check;
    assert.equal((await f.send('start', { context, minutes: 30, scope: grant })).issue, 'stale');
    assert.equal((await f.step()).stage, 'ready');
    assert(!f.state().scope.screen && !f.state().scope.title && !f.logs.includes('validate'));
    assert.deepEqual(f.state().scope.excluded, f.profile.excluded);
  }
});

test('a competing client discovered at dispatch stops all scopes including basic-only and title-only', async () => {
  for (const scope of [emptyScope(), { ...grant, screen: false }, { ...grant, title: false }, grant]) {
    for (const result of ['running','configured','unknown'] as const) {
      const f = fixture({ saved: true });
      const power = f.env.power;
      f.env.power = () => { f.clock.previous = result; return power(); };
      await f.start(15, scope);
      const state = await f.step();
      assert.equal(state.stage, 'paused');
      assert.equal(state.previous, result);
      assert.equal(state.issue, 'legacy');
      assert.equal(state.receipts.length, 0);
      assert.equal(state.nextAt, null);
      assert(!f.logs.some(x => x.startsWith('sent-')));
    }
  }
});

test('a lock or unreadable desktop immediately before dispatch discards the protected payload', async () => {
  for (const scope of [grant, { ...grant, screen: false }, { ...grant, title: false }]) {
    for (const fails of [false, true]) {
      const f = fixture({ saved: true });
      const power = f.env.power;
      f.env.power = () => {
        f.env.source.locked = () => { if (fails) throw new Error('desktop unavailable'); return true; };
        return power();
      };
      await f.start(15, scope);
      const state = await f.step();
      assert.equal(state.stage, 'queued');
      assert.equal(state.receipts.length, 0);
      assert(!f.logs.some(x => x.startsWith('sent-')));
      assert(f.logs.includes('foreground'));
      f.env.power = power;
      f.env.source.locked = () => false;
      const first = (await f.step(10_000)).receipts[0]!;
      assert.equal(first.title, scope.title ? 'retry' : 'off');
      assert.equal(first.screen, scope.screen ? 'retry' : 'off');
      assert.equal(first.outcome, 'confirmed');
      assert.equal((await f.step(10_000)).receipts.length, 2);
    }
  }
});

test('pair preflight and staged replacement cannot outlive a dismissal or the confirmation deadline', async t => {
  for (const at of ['before network', 'after preparation', 'before swap', 'deadline']) {
    const { launch, open, folder } = localProfile(t);
    const f = launch();
    if (at === 'before network') {
      f.env.store.checkPairing = () => { f.clock.open = false; };
    } else {
      const saved = f.env.store.write.bind(f.env.store);
      f.env.store.write = (profile, guard) => saved(profile, () => {
        if (at === 'deadline') f.clock.wall += 20_001;
        if (at === 'before swap') f.clock.open = false;
        guard?.();
      });
    }
    const context = f.state().context;
    const pending = await f.verify(true);
    if (at === 'after preparation') f.env.store.checkPairing = () => { f.engine.dismissWindow(); };
    const result = pending.issue ? pending : await f.send('acceptPair', { context });
    assert.equal(f.logs.includes('pair'), at !== 'before network');
    assert.equal(result.issue, at === 'deadline' ? 'stale' : 'cancelled');
    assert(!f.state().paired && !f.state().connecting && !f.state().storageWarning);
    assert.equal(open().read().profile.key, null);
    assert.deepEqual(readdirSync(folder), []);
  }
});

test('an idle-state lock retires a visible grant once without a new timer or a power event', async () => {
  const f = fixture({ saved: true });
  const context = (await f.send('read')).state.context;
  f.clock.open = false;
  const closed = await f.step();
  assert.equal(closed.context, context + 1);
  assert.equal((await f.step(5000)).context, closed.context);
  f.clock.open = true;
  assert.equal((await f.send('start', { context, scope:grant, minutes:0 })).issue, 'stale');
  assert.equal((await f.start()).state.stage, 'queued');
});

test('hiding only invalidates drafts, without blocking a pending removal for the same device', async () => {
  for (const locked of [false, true]) {
    const f = fixture({ saved: !locked, locked });
    const context = f.state().context;
    await f.send('hide');
    f.engine.interruptCapture();
    const removed = await f.send('forget', { context });
    assert.equal(removed.issue, undefined);
    assert(!removed.state.saved && !removed.state.paired && !removed.state.lockedCredential);
    f.clock.open = true;
    assert.equal((await f.pair()).issue, undefined);
    assert.equal((await f.send('forget', { context })).issue, 'stale');
    assert(f.state().paired);
  }
});

test('denied portable update commands never hand off or shut down the desktop host', async t => {
  const f = fixture();
  const folder = mkdtempSync(join(tmpdir(), 'neko-portable-host-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  let probes = 0;
  f.env.updater = new Updater(folder, true, state => f.engine.update(state), {
    version: '2.0.0',
    async fetch(path) {
      probes++;
      return Object.defineProperty(new Response('[]', { headers: { 'content-type': 'application/json' } }),
        'url', { value: path });
    },
  });
  const checked = await f.send('checkUpdate');
  assert.equal(checked.issue, undefined);
  assert.deepEqual(checked.state.update, { phase: 'manual', version: null, rollback: false, issue: null });
  for (const action of ['download','install','rollback']) {
    const denied = await f.send(action);
    assert.equal(denied.issue, 'unavailable');
    assert.deepEqual(denied.state.update, checked.state.update);
  }
  assert.equal(probes, 1);
  assert.deepEqual(readdirSync(folder), []);
  assert.deepEqual(f.logs, []);
  assert.equal((await f.pair()).state.stage, 'ready');
});

test('a hidden window cannot start new work, edit preferences or launch an installer', async () => {
  const f = fixture({ saved: true });
  await f.send('hide');
  for (const command of ['checkUpdate','install','rollback','download','retry']) {
    assert.equal((await f.send(command)).issue, 'cancelled');
  }
  assert.equal((await f.edit('reviewMigration')).issue, 'cancelled');
  assert.equal((await f.edit('migrate', { apply:true, reviewId:'120ab000-0000-4444-8a00-000000000000' })).issue, 'cancelled');
  assert.equal((await f.send('startup', { enabled:true })).issue, 'cancelled');
  assert.equal((await f.edit('settings', { prefs:DEFAULTS })).issue, 'cancelled');
  assert.equal((await f.edit('rules', { excluded:['Private.exe'] })).issue, 'cancelled');
  assert.equal(f.state().ruleSaveFailed,true);
  assert.deepEqual(f.profile.excluded,[]);
  assert.deepEqual(f.logs, ['hide']);
  assert.equal((await f.send('pause')).state.stage, 'paused');
  f.clock.open = true;
  await f.send('read');
  assert.equal((await f.start()).issue,'stale');
  assert.deepEqual(f.logs,['hide']);
});

test('a new grant never inherits a successful delivery or its protected image during preflight',async () => {
  const f=fixture({saved:true});
  await f.start();
  const first=await f.step();
  assert.equal(first.receipts[0]?.imageResult,'stored');
  assert.equal(first.lastAck,f.clock.wall);
  await f.send('pause');
  assert.equal(f.state().lastAck,first.lastAck);
  f.env.api.authorize=async()=>{throw new Fault('offline');};
  await f.start(0,emptyScope());
  assert.equal(f.state().lastAck,first.lastAck);
  assert.equal(f.state().priorAck,true);
  const offline=await f.step();
  assert.equal(offline.stage,'waiting');
  assert.equal(offline.beforeReport,true);
  assert.deepEqual(offline.receipts,first.receipts);
  assert.equal(offline.lastAck,first.lastAck);
  assert.equal(offline.priorAck,true);
  f.env.api.authorize=async()=>{};
  const ok=await f.step(5001);
  assert.equal(ok.stage,'confirmed');
  assert.equal(ok.lastAck,f.clock.wall);
  assert.equal(ok.receipts[0]?.imageResult,'none');
  assert.equal(ok.beforeReport,false);
  assert.equal(ok.priorAck,false);
  assert.deepEqual(ok.receipts.slice(1),first.receipts);
  await f.edit('forget');
  assert.equal(f.state().beforeReport,false);
});

test('migration is reviewed by one visible editor, never via a snapshot, and never resumes sharing', async t => {
  const { folder, primary, profile } = localProfile(t);
  const legacy = join(folder, 'synthetic-legacy');
  const input = JSON.stringify({ themeMode:'dark', reportInterval:30, privacyRules:['PRIVATE.exe','Ideas.exe'],
    deviceKey:'not-a-real-key', serverUrlProd:'https://legacy.invalid', enableScreenshot:true });
  writeFileSync(legacy,input);
  const store = new Store(folder,[legacy],null);
  store.write(profile);
  const before = readFileSync(primary);
  const f = fixture({store});
  const review = async () => {
    const result = await f.edit('reviewMigration');
    assert.ok(result.migration);
    return result.migration;
  };
  const old = await review();
  assert.deepEqual(old,{ reviewId:old.reviewId,source:'primary',theme:'dark',interval:30,
    added:['Ideas.exe'],priorFeatures:['screen'] });
  assert.doesNotMatch(JSON.stringify([old,f.state()]), /synthetic-legacy|legacy\.invalid|not-a-real-key/);
  assert.doesNotMatch(JSON.stringify([f.shots,f.state()]), /Ideas\.exe|reviewId/);
  assert.deepEqual(readFileSync(primary),before);
  const apply = (reviewId: string) => f.edit('migrate',{apply:true,reviewId});
  writeFileSync(legacy, input.replace('Ideas.exe','Other.exe'));
  assert.equal((await apply(old.reviewId)).issue,'stale');
  assert.deepEqual(readFileSync(primary),before);
  const next = await review();
  await f.send('hide');
  f.clock.open = true;
  assert.equal((await apply(next.reviewId)).issue,'stale');
  assert.deepEqual(readFileSync(primary),before);
  const current = await review();
  assert.deepEqual(current.added,['Other.exe']);
  const saved = await apply(current.reviewId);
  assert.equal(saved.issue,undefined);
  assert.equal(saved.state.legacy,'imported');
  assert.equal(saved.state.paired,false);
  assert.equal(saved.state.stage,'local');
  assert.equal(saved.state.endpoint,profile.endpoint);
  assert.deepEqual(saved.state.scope,{ title:false,screen:false,excluded:['Private.exe','Other.exe'] });
  assert.deepEqual(saved.state.prefs,{ ...DEFAULTS, theme:'dark',interval:30 });
  assert.deepEqual(f.logs,['hide']);
  assert.equal(readFileSync(legacy,'utf8'),input.replace('Ideas.exe','Other.exe'));
});

test('unrelated edits cannot make a fallback or default address eligible for pairing', async t => {
  for (const damage of ['old-backup','no-backup','missing-primary'] as const) {
    const { primary,backup,profile,open,launch,folder } = localProfile(t);
    open().write(profile);
    if (damage !== 'no-backup') {
      const old = JSON.parse(readFileSync(primary,'utf8'));
      old.endpoint = 'https://retired.example';
      writeFileSync(backup,JSON.stringify(old));
    }
    if (damage === 'missing-primary') renameSync(primary,join(folder,'preserved'));
    else writeFileSync(primary,'{"version":1,');
    const f = launch();
    assert.ok(f.state().storageWarning && !f.state().storageBlocked);
    assert.equal(f.state().endpoint,'');
    assert.equal((await f.edit('settings',{ prefs:{ ...DEFAULTS,theme:'dark' } })).issue,undefined);
    assert.equal(f.state().endpoint,'');
    const more = [...f.state().scope.excluded,'New.exe'];
    assert.equal((await f.edit('rules',{ excluded:more })).issue,undefined);
    const g = launch();
    assert.equal(g.state().endpoint,'');
    assert.equal(g.state().prefs.theme,'dark');
    assert.deepEqual(g.state().scope.excluded,damage==='no-backup' ? ['New.exe'] : ['Private.exe','New.exe']);
    assert.equal((await g.edit('pair',{ endpoint:'',method:'key',secret:'sample',user:'',remember:false })).issue,'invalid');
    assert.deepEqual(g.logs,[]);
    assert.equal((await g.pair(true)).issue,undefined);
    assert.equal(g.state().endpoint,'https://demo.example');
    const remembered = launch();
    assert.ok(remembered.state().paired && remembered.state().saved);
    assert.equal((await remembered.edit('forget')).issue,undefined);
    assert.equal(launch().state().endpoint,'https://demo.example');
    assert.equal(JSON.parse(readFileSync(backup,'utf8')).endpoint,'');
  }
});

test('removing a locked credential never promotes its unverified service', async t => {
  const { folder,primary,profile,open,launch } = localProfile(t);
  open().write({ ...profile,key:'protected' });
  const bytes = readFileSync(primary);
  const f = fixture({store:new Store(folder,[],null)});
  assert.ok(f.state().lockedCredential && !f.state().paired);
  assert.equal((await f.edit('settings',{prefs:DEFAULTS})).issue,'secret');
  assert.deepEqual(readFileSync(primary),bytes);
  assert.ok(launch().state().paired);
  assert.equal((await f.edit('forget')).issue,undefined);
  assert.equal(f.state().endpoint,'');
  const after = launch().state();
  assert.ok(!after.paired && !after.lockedCredential && !after.saved);
  assert.equal(after.endpoint,'');
  assert.deepEqual(after.scope.excluded,profile.excluded);
});
