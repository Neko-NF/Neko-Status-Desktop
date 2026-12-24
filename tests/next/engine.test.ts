import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { setImmediate as idle } from 'node:timers/promises';
import { Engine, type Environment } from '../../client/host/engine';
import { DEFAULTS, emptyScope, type ImageResult, type Snapshot } from '../../client/shared/model';
import { Fault } from '../../client/shared/validate';
import type { Profile } from '../../client/host/store';

const seconds = 1000;
const grant = { title: true, screen: true, excluded: ['PRIVATE.exe'] };
function fixture(o: { saved?: boolean; windows?: boolean; locked?: boolean } = {}) {
  const logs: string[] = [], shots: Snapshot[] = [];
  const clock = { wall: 1000 * 1000, mono: 2000, previous: 'clear' as Snapshot['previous'] };
  const profile: Profile = { endpoint: 'https://demo.example', key: o.saved ? 'private-key' : null,
    excluded: [], migration: null, prefs: { ...DEFAULTS } };
  const env: Environment = {
    now: () => clock.wall, elapsed: () => clock.mono, random: () => 0.5,
    device: '工作电脑', windows: o.windows ?? true, canSave: true,
    sample: at => { logs.push('sample'); return { at, cpu: 20, used: 300, total: 400, ac: true, battery: 92 }; },
    power: () => ({ away: false, ac: true, battery: 91 }),
    previous: () => clock.previous,
    getStartup: () => false, setStartup: value => value,
    notify: state => shots.push(state), hide: () => logs.push('hide'), quit: () => logs.push('quit'),
    source: {
      locked: () => false,
      foreground: () => { logs.push('foreground'); return { title: 'A hidden caption', name: 'secret-editor.exe', id: 'win-1' }; },
      thumbnail: async () => { logs.push('thumbnail'); return { width: 64, height: 40, pixels: Buffer.alloc(64 * 40 * 4, 166) }; },
    },
    store: {
      read: () => ({ profile: structuredClone(profile), legacy: 'none', priorFeatures: [], warning: false, locked: !!o.locked }),
      write: data => { logs.push('write'); Object.assign(profile, structuredClone(data)); },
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
  const pair = (remember = false) => edit('pair', { user: '', method: 'key', secret: 'private-key',
    endpoint: 'https://demo.example', remember });
  const start = (minutes = 0, scope = grant) => edit('start', { scope, minutes });
  const step = async (ms = 0, wall = ms) => {
    clock.wall += wall; clock.mono += ms;
    engine.tick();
    await idle();
    return state();
  };
  return { env, engine, logs, shots, state, clock, send, edit, pair, start, step, profile };
}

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
