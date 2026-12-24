// Tests for the exact small script injected into the packaged WebView.
// The fake transport observes calls only. No fixture enters the web bundle.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const shell = new URL('../../native/desktop/tauri/', import.meta.url);
const text = file => readFileSync(new URL(file, shell), 'utf8');
const source = text('src/bridge.js');

function context({ frame = false, register } = {}) {
  const calls = [];
  const handlers = new Map();
  const callbacks = new Map();
  const ipc = {
    async invoke(name, args) {
      calls.push({ name, args });
      if (name === 'watch_view') return register?.();
    },
    transformCallback(fn) { callbacks.set(77, fn); return 77; },
    unregisterCallback(id) { callbacks.delete(id); },
  };
  const window = { __TAURI_INTERNALS__: ipc };
  window.top = frame ? {} : window;
  const document = { addEventListener(name, fn) { handlers.set(name, fn); } };
  runInNewContext(source, { window, document });
  return { window, api: window.__TAURI__, calls, callbacks, handlers };
}

test('only the top-level document gets the sealed application API', async () => {
  assert.equal(context({ frame: true }).api, undefined);
  const { api, window, handlers, calls } = context();
  assert.deepEqual(Object.keys(api), ['core', 'event']);
  assert.deepEqual(Object.keys(api.core), ['invoke']);
  assert.deepEqual(Object.keys(api.event), ['listen']);
  assert.ok([api, api.core, api.event].every(Object.isFrozen));
  assert.throws(() => { window.__TAURI__ = {}; }, TypeError);
  assert.throws(() => { api.core.invoke = null; }, TypeError);
  for (const event of ['dragover', 'drop', 'contextmenu']) {
    let blocked = false;
    handlers.get(event)({ preventDefault() { blocked = true; } });
    assert.ok(blocked);
  }
  for (const name of ['watch_view', 'plugin:event|emit', 'plugin:window|close', 'constructor', '__proto__']) {
    await assert.rejects(api.core.invoke(name), reason => reason === 'denied');
  }
  await assert.rejects(api.event.listen('unrelated', () => {}));
  await assert.rejects(api.event.listen('neko-state', 0));
  await assert.rejects(api.core.invoke('interactive'));
  assert.deepEqual(calls, []);
});

test('render readiness follows the one live channel and only the four public operations pass', async () => {
  const { promise, resolve } = Promise.withResolvers();
  const { api, calls } = context({ register: () => promise });
  const state = api.event.listen('neko-state', () => {});
  const visible = api.event.listen('neko-visibility', () => {});
  const ready = api.core.invoke('interactive');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].args.events, '__CHANNEL__:77');
  resolve();
  await Promise.all([state, visible, ready]);
  const command = { command: { kind: 'read' } };
  await api.core.invoke('request', command);
  await api.core.invoke('remember_view', { view: { page: 'home', scroll: 0 } });
  await api.core.invoke('resume_view');
  assert.equal(calls[2].args, command);
  assert.deepEqual(calls.map(call => call.name),
    ['watch_view', 'interactive', 'request', 'remember_view', 'resume_view']);
});

test('out-of-order visibility cannot undo a more recent hide and disposal releases the callback', async () => {
  const { api, callbacks } = context();
  const seen = [];
  const unlisten = await api.event.listen('neko-visibility', e => seen.push(e.payload));
  await api.event.listen('neko-state', e => seen.push(e.payload.revision));
  const emit = (index, event, payload) => callbacks.get(77)({ index, message: { event, payload } });
  emit(3, 'neko-visibility', false);
  emit(1, 'neko-visibility', true);
  emit(0, 'neko-state', { revision: 7 });
  emit(4, 'neko-visibility', 'bad');
  emit(4, 'neko-visibility', true);
  emit(5, 'unrelated', 99);
  unlisten();
  emit(6, 'neko-visibility', false);
  assert.deepEqual(seen, [false, 7, true]);
  callbacks.get(77)({ end: true, index: 7 });
  assert.equal(callbacks.size, 0);
});

test('dispatch binds the visible generation even when a fast reopen overtakes hide', async () => {
  const { api, calls, callbacks } = context({ register: () => 7 });
  const seen = [];
  await api.event.listen('neko-visibility', e => seen.push(e.payload));
  const emit = (index, payload, epoch) => callbacks.get(77)({
    index, message: { event: 'neko-visibility', payload, epoch },
  });
  const send = kind => api.core.invoke('request', { command: { kind, context: 4 } });
  const earlier = ['pair', 'acceptPair', 'start'].map(send);
  emit(2, true, 9);
  emit(1, false, 8);
  assert.deepEqual(seen, [false, true]);
  await Promise.all(earlier);
  assert.deepEqual(calls.slice(1).map(c => c.args.epoch), [7, 7, 7]);
  await send('start');
  assert.equal(calls.at(-1).args.epoch, 9);
  emit(3, false, 10);
  await send('pause');
  assert.equal(calls.at(-1).args.epoch, 10);
  emit(4, true, 11);
  await send('pair');
  assert.deepEqual(seen, [false, true, false, true]);
  assert.equal(calls.at(-1).args.epoch, 11);
});

test('a slow channel acknowledgement cannot replace a newer visibility generation', async () => {
  const { promise, resolve } = Promise.withResolvers();
  const { api, calls, callbacks } = context({ register: () => promise });
  const observed = api.event.listen('neko-state', () => {});
  callbacks.get(77)({ index: 0, message: { event: 'neko-visibility', payload: true, epoch: 12 } });
  resolve(10);
  await observed;
  const command = { kind: 'acceptPair', context: 5 };
  await api.core.invoke('request', { command });
  assert.equal(calls.at(-1).args.epoch, 12);
  assert.deepEqual(command, { kind: 'acceptPair', context: 5 });
});

test('failed registration releases the callback and never signals a usable window', async () => {
  const { api, calls, callbacks } = context({ register() { throw new Error('offline'); } });
  await assert.rejects(api.event.listen('neko-state', () => {}), /offline/);
  await assert.rejects(api.core.invoke('interactive'), /offline/);
  assert.equal(callbacks.size, 0);
  assert.deepEqual(calls.map(call => call.name), ['watch_view']);
});

test('the packaged application embeds the shared assets and grants no broad plugin permissions', () => {
  const config = JSON.parse(text('tauri.conf.json'));
  const capability = JSON.parse(text('capabilities/desktop.json'));
  const { version } = JSON.parse(text(config.version));
  assert.equal(config.productName, 'Neko Next Tauri');
  assert.ok(text('Cargo.toml').includes('version = "' + version + '"'));
  assert.deepEqual(config.app.windows, []);
  assert.deepEqual(config.build, { frontendDist: '../../../dist/next/web' });
  assert.equal(config.app.withGlobalTauri, false);
  assert.equal(config.app.security.freezePrototype, true);
  assert.deepEqual(config.app.security.capabilities, [capability.identifier]);
  assert.deepEqual(readdirSync(new URL('capabilities/', shell)), ['desktop.json']);
  assert.equal(capability.local, true);
  assert.equal(capability.remote, undefined);
  assert.deepEqual(capability.windows, ['neko-*']);
  assert.deepEqual(capability.permissions.toSorted(), [
    'allow-interactive', 'allow-remember-view', 'allow-request', 'allow-resume-view', 'allow-watch-view',
  ]);
  const policy = /http-equiv="Content-Security-Policy" content="([^"]+)"/.exec(text('../../../client/web/index.html'));
  assert.equal(config.app.security.csp, policy[1] + "; frame-ancestors 'none'");
  assert.doesNotMatch(config.app.security.csp, /unsafe-|https:|\*/);
});
