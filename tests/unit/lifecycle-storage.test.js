'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createRequire } = require('node:module');
const { runInNewContext } = require('node:vm');

// Real JSON I/O in a private temporary directory. No Electron or network.
function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'neko-outbox-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'lifecycle-outbox-v2.json');
  const original = JSON.stringify({
    version: 2, scope: 'current', events: [{ eventType: 'client_exit', eventId: 'earlier' }],
  });
  fs.writeFileSync(file, original);
  const sent = [];
  const config = { get: () => 'synthetic', getQueueScope: () => 'current', sessionGeneration: 1 };
  const api = { async reportLifecycleEvent(_, event) { sent.push(event.eventId); return { success: true }; } };
  const imports = {
    electron: { app: { getPath: () => directory } }, './config-store': config,
    './api-service': api, './runtime-session': { runtimeSessionId: 'synthetic' },
  };
  const filename = require.resolve('../../src/main/lifecycle-service');
  const nodeRequire = createRequire(filename);
  const module = { exports: {} };
  runInNewContext(fs.readFileSync(filename, 'utf8'), {
    module, require: name => imports[name] || nodeRequire(name),
    AbortController, setTimeout, clearTimeout,
  }, { filename });
  return { service: module.exports, file, original, config, sent, api };
}

function failOnce(t, method, file) {
  const original = fs[method];
  let failed = false;
  t.mock.method(fs, method, (...args) => {
    if (!failed && args[method === 'renameSync' ? 1 : 0] === file) {
      failed = true;
      throw Object.assign(new Error('synthetic storage failure'), { code: 'EBUSY' });
    }
    return original(...args);
  });
}

test('startup exclusively creates the outbox and never truncates an existing queue', t => {
  const { file, original, service } = fixture(t);
  const exists = fs.existsSync;
  t.mock.method(fs, 'existsSync', name => name !== file && exists(name));
  assert.equal(service.ensureOutbox(), true);
  assert.equal(fs.readFileSync(file, 'utf8'), original);
  fs.unlinkSync(file);
  assert.equal(service.ensureOutbox(), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { version: 2, scope: null, events: [] });
});

test('only an explicit exit is saved under the current scope before its first send', async t => {
  const { file, original, service, api, config } = fixture(t);
  config.getQueueScope = () => 'another';
  const sends = [];
  api.reportLifecycleEvent = async (_, event) => {
    sends.push({ id: event.eventId, disk: JSON.parse(fs.readFileSync(file, 'utf8')) });
    return { success: true };
  };
  assert.equal((await service.recordUserExit('update')).skipped, true);
  assert.equal(fs.readFileSync(file, 'utf8'), original);
  const { eventId } = await service.recordUserExit('tray');
  assert.equal(sends.length, 1);
  assert.equal(sends[0].id, eventId);
  assert.equal(sends[0].disk.scope, 'another');
  assert.deepEqual(sends[0].disk.events.map(event => event.eventId), [eventId]);
});

for (const method of ['readFileSync', 'renameSync']) {
  test('explicit exit cannot overwrite a queue after failed ' + method, async t => {
    const { file, original, service, sent } = fixture(t);
    failOnce(t, method, file);
    assert.equal((await service.recordUserExit('tray')).queued, false);
    assert.deepEqual(sent, []);
    assert.equal(fs.readFileSync(file, 'utf8'), original);
    assert.equal((await service.flush()).sent, 1);
    assert.deepEqual(sent, ['earlier']);
  });

  test('receipt cleanup retries without replay or loss of a concurrent exit after failed ' + method, async t => {
    const { file, service, sent, api } = fixture(t);
    const receipt = Promise.withResolvers();
    api.reportLifecycleEvent = async (_, event) => {
      sent.push(event.eventId);
      return receipt.promise;
    };
    const initial = service.flush();
    const exit = service.recordUserExit('window_close');
    const before = fs.readFileSync(file, 'utf8');
    failOnce(t, method, file);
    receipt.resolve({ success: true });
    assert.equal((await initial).pending, null);
    const next = await exit;
    assert.equal(next.queued, true);
    assert.equal(fs.readFileSync(file, 'utf8'), before);
    assert.deepEqual(sent, ['earlier']);
    await service.flush();
    assert.deepEqual(sent, ['earlier', next.eventId]);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).events, []);
  });
}

test('an inaccessible outbox is not empty, and an obsolete backup never authorizes a replay', async t => {
  const { file, original, service, sent } = fixture(t);
  fs.writeFileSync(file + '.bak', original);
  failOnce(t, 'readFileSync', file);
  assert.equal((await service.flush()).pending, null);
  assert.equal(fs.readFileSync(file, 'utf8'), original);
  fs.unlinkSync(file);
  assert.equal((await service.flush()).sent, 0);
  assert.deepEqual(sent, []);
  assert.equal(fs.existsSync(file), false);
  assert.equal(fs.readFileSync(file + '.bak', 'utf8'), original);
});

test('an unavailable session scope cannot send, append or replace existing exits', async t => {
  const { file, original, service, sent, config } = fixture(t);
  for (const scope of [() => null, () => { throw new Error('storage unavailable'); }]) {
    config.getQueueScope = scope;
    assert.equal((await service.flush()).sent, 0);
    assert.equal((await service.recordUserExit('window_close')).skipped, true);
    assert.equal(fs.readFileSync(file, 'utf8'), original);
  }
  assert.deepEqual(sent, []);
});

test('a delayed removal is bound to its original scope even when another event uses the same ID', async t => {
  const { file, service, config, api, sent } = fixture(t);
  failOnce(t, 'renameSync', file);
  assert.equal((await service.flush()).pending, null);
  config.getQueueScope = () => 'another';
  const other = { version: 2, scope: 'another', events: [{ eventType: 'client_exit', eventId: 'earlier' }] };
  fs.writeFileSync(file, JSON.stringify(other));
  api.reportLifecycleEvent = async () => ({ success: false });
  assert.equal((await service.flush()).pending, 1);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), other);
  assert.deepEqual(sent, ['earlier']);
});

test('an invalid or newer outbox is preserved without a backup replay', async t => {
  const { file, service, original, sent } = fixture(t);
  fs.writeFileSync(file + '.bak', original);
  for (const data of ['{bad', '{"version":3,"events":[]}']) {
    fs.writeFileSync(file, data);
    assert.equal((await service.recordUserExit('tray')).queued, false);
    assert.equal(fs.readFileSync(file, 'utf8'), data);
  }
  assert.deepEqual(sent, []);
});

test('non-string event IDs cannot be sent repeatedly after reparsing', async t => {
  const { file, service, api, config, sent } = fixture(t);
  fs.writeFileSync(file, JSON.stringify({
    version: 2, scope: 'current', events: [{ eventType: 'client_exit', eventId: {} }],
  }));
  api.reportLifecycleEvent = async () => { config.sessionGeneration = null; sent.push('invalid'); };
  await service.flush();
  assert.deepEqual(sent, []);
});
