'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { createRequire } = require('node:module');
const { runInNewContext } = require('node:vm');
const { registerConfigIpc } = require('../../src/main/ipc/config.ipc');
const { IPC_CHANNELS } = require('../../src/shared/ipc-contracts');

function runtime(services = {}) {
  const config = { enableAutoServiceStart: true, deviceKey: 'fixture', serverUrlProd: 'https://first.invalid' };
  const configStore = {
    sessionGeneration: 1,
    get: key => config[key],
    setMany: values => Object.assign(config, values),
    beginSessionChange() { this.sessionGeneration++; return () => {}; },
  };
  const filename = require.resolve('../../src/main/status-service');
  const imports = {
    './config-store': configStore, './api-service': {}, './system-utils': {},
    os: { hostname: () => 'test', platform: () => 'win32', arch: () => 'x64', cpus: () => [], totalmem: () => 0 },
  };
  // Keep callbacks callable after cancellation to simulate an already queued timer.
  const timers = new Set();
  const set = (callback, ms) => {
    const timer = { ms, fire() { timers.delete(timer); callback(); } };
    timers.add(timer);
    return timer;
  };
  const clear = timer => timers.delete(timer);
  const mod = { exports: {} };
  runInNewContext(readFileSync(filename, 'utf8'), {
    module: mod, require: key => imports[key] || createRequire(filename)(key),
    setTimeout: set, clearTimeout: clear, setInterval: set, clearInterval: clear,
    console: { log() {} },
  }, { filename });
  const service = mod.exports;
  const handlers = new Map();
  registerConfigIpc({ ipcMain: { handle: (key, fn) => handlers.set(key, fn) }, configStore, statusService: service, ...services });
  const one = (key, value) => handlers.get(IPC_CHANNELS.CONFIG_SET)(null, key, value);
  const many = values => handlers.get(IPC_CHANNELS.CONFIG_SET_MANY)(null, values);
  const timer = ms => [...timers].find(t => t.ms === ms);
  const launch = (ms = 1500) => { service.prepareAutoStart()?.(ms); return timer(ms); };
  return { service, timers, timer, config, configStore, launch, one, many };
}

test('disabling automatic reporting revokes both ordinary and Windows login timers, even after re-enabling', async () => {
  for (const ms of [1500, 30000]) {
    const r = runtime();
    const pending = r.launch(ms);
    const saved = ms === 1500 ? await r.one('enableAutoServiceStart', false)
      : await r.many({ enableAutoServiceStart: false, reportInterval: 10 });
    assert.ok(saved.ok);
    assert.equal(r.config.enableAutoServiceStart, false);
    assert.equal(r.timers.size, 0);
    assert.ok((await r.one('enableAutoServiceStart', true)).ok);
    pending.fire();
    assert.equal(r.service.isRunning, false);
    assert.equal(r.timers.size, 0);
  }
});

test('revoke before an asynchronous save or a failed write, even when the old preference survives', async () => {
  const deferred = Promise.withResolvers();
  const a = runtime({ activityAgent: { revoke: () => deferred.promise } });
  a.config.enableActivityFeature = true;
  const first = a.launch();
  const saving = a.many({ enableAutoServiceStart: false, enableExperimentalFeatures: false });
  assert.equal(a.config.enableAutoServiceStart, true);
  first.fire();
  assert.equal(a.service.isRunning, false);
  deferred.resolve();
  assert.ok((await saving).ok);

  const b = runtime();
  const second = b.launch();
  b.configStore.setMany = () => { throw Error('write failed'); };
  assert.equal((await b.one('enableAutoServiceStart', false)).ok, false);
  second.fire();
  assert.equal(b.service.isRunning, false);
});

test('a combined diagnostics save also revokes the pending launch', async () => {
  const r = runtime({ diagnosticsService: {
    onConsentChanged(enabled, values) {
      assert.equal(enabled, false);
      r.configStore.setMany(values);
    },
  } });
  const pending = r.launch();
  assert.ok((await r.many({ enableAutoServiceStart: false, diagnosticsImprovementEnabled: false })).ok);
  assert.equal(r.config.enableAutoServiceStart, false);
  assert.equal(r.timers.size, 0);
  await r.one('enableAutoServiceStart', true);
  pending.fire();
  assert.equal(r.service.isRunning, false);
});

test('scheduled reporting requires an authorized session and a device at both boundaries', async () => {
  for (const invalid of [r => { r.config.deviceKey = ''; }, r => { r.config.enableAutoServiceStart = 'true'; },
    r => { r.configStore.sessionGeneration = null; }]) {
    const a = runtime(), b = runtime();
    const pending = a.launch();
    invalid(a); invalid(b);
    pending.fire();
    assert.equal(a.service.isRunning, false);
    assert.equal(b.launch(), undefined);
  }
  for (const change of [r => { r.configStore.sessionGeneration++; },
    r => r.one('deviceKey', 'second'), r => r.one('serverUrlProd', 'https://second.invalid')]) {
    const r = runtime();
    const pending = r.launch();
    await change(r);
    assert.ok(r.configStore.sessionGeneration > 1);
    Object.assign(r.config, { enableAutoServiceStart: true, deviceKey: 'fixture' });
    pending.fire();
    assert.equal(r.service.isRunning, false);
  }
});

test('a valid automatic request starts once and manual start, stop, restart keep independent controls', async () => {
  const r = runtime();
  const pending = r.launch();
  pending.fire();
  assert.ok(r.service.isRunning && r.timer(0));
  r.service.stop();
  pending.fire();
  assert.equal(r.timers.size, 0);
  const superseded = r.launch();
  r.service.start();
  assert.ok((await r.one('enableAutoServiceStart', false)).ok);
  assert.ok(r.service.isRunning);
  r.service.restart();
  superseded.fire();
  assert.equal(r.service.isRunning, false);
  await r.many({ enableAutoServiceStart: false });
  r.timer(500).fire();
  assert.ok(r.service.isRunning);
  r.service.stop();
  assert.equal(r.timers.size, 0);
});

test('automatic requests cannot replace an independent recovery timer', async () => {
  const r = runtime();
  r.config.enableAutoRestart = true;
  r.service.start();
  r.service._tryAutoRestart('synthetic');
  const recovery = r.timer(30000);
  assert.equal(r.launch(), undefined);
  await r.one('enableAutoServiceStart', false);
  assert.equal(r.timer(30000), recovery);
  recovery.fire();
  assert.ok(r.service.isRunning);
  r.service.stop();
  assert.equal(r.timers.size, 0);
});

test('a stop or new grant while the old activity agent is opening cannot arm the original launch', async () => {
  for (const revoke of [
    r => r.service.stop(),
    r => r.one('enableAutoServiceStart', false),
    r => r.many({ enableAutoServiceStart: false }),
    r => r.one('deviceKey', 'other'),
    r => r.one('serverUrlProd', 'https://other.invalid'),
  ]) {
    const r = runtime();
    const arm = r.service.prepareAutoStart();
    assert.equal(r.timers.size, 0);
    await revoke(r);
    assert.ok((await r.one('enableAutoServiceStart', true)).ok);
    arm(1500);
    assert.equal(r.timers.size, 0);
    assert.equal(r.service.isRunning, false);
  }
  const r = runtime();
  const arm = r.service.prepareAutoStart();
  arm(1500);
  arm(1500);
  assert.equal(r.timers.size, 1);
  r.service.stop();
  assert.equal(r.timers.size, 0);
});

test('visible stop controls cancel pending reports even when the service still appears idle', async () => {
  for (const id of ['btnStopReporter', 'reportToggleBtn']) {
    const r = runtime();
    const arm = r.service.prepareAutoStart();
    const button = {
      classList: { contains: name => name === 'btn-stop' },
      parentNode: { replaceChild() {} }, cloneNode() { return this; },
      addEventListener(event, callback) { if (event === 'click') this.click = callback; },
    };
    const window = {};
    const source = require.resolve('../../src/renderer/js/pages/service.page');
    runInNewContext(readFileSync(source, 'utf8'), {
      window, document: { getElementById: key => key === id ? button : null },
    }, { filename: source });
    const calls = [];
    window._nekoModules.pages.ServicePage.init({
      service: {
        isRunning: async () => false,
        start: async () => { calls.push('start'); r.service.start(); },
        stop: async () => { calls.push('stop'); r.service.stop(); },
      },
      config: { getAll: async () => r.config },
    });
    await button.click();
    arm(1500);
    assert.deepEqual(calls, ['stop']);
    assert.equal(r.timers.size, 0);
    assert.equal(r.service.isRunning, false);
  }
});

test('dashboard binding cannot simulate a second state and delayed renderer start cannot outlive stop', async () => {
  const pending = Promise.withResolvers();
  const actions = [];
  const buttons = {};
  for (const id of ['reportToggleBtn','btnStopReporter']) {
    const listeners = [];
    buttons[id] = {
      dataset:{}, className:'btn-start',
      classList:{contains: name => buttons[id].className.split(' ').includes(name)},
      parentNode:{replaceChild() {}}, cloneNode() { return this; },
      addEventListener(event, callback) { if (event === 'click') listeners.push(callback); },
      listeners,
    };
  }
  const window = {};
  for (const owner of ['service','dashboard']) {
    const source = require.resolve('../../src/renderer/js/pages/' + owner + '.page');
    runInNewContext(readFileSync(source, 'utf8'), {
      window, document: { getElementById: key => buttons[key] || null },
    }, { filename: source });
  }
  const pages = window._nekoModules.pages;
  pages.ServicePage.init({
    service: {
      isRunning: async () => false,
      start: async () => { actions.push('start'); return {isRunning:true}; },
      stop: async () => { actions.push('stop'); return {isRunning:false}; },
    },
    config: { getAll: () => pending.promise },
  });
  pages.DashboardPage.bindEvents();
  assert.equal(buttons.reportToggleBtn.listeners.length, 1);
  const toggle = buttons.reportToggleBtn.listeners[0];
  const start = toggle();
  assert.match(buttons.reportToggleBtn.className,/btn-pending/);
  await buttons.btnStopReporter.listeners[0]();
  pending.resolve({deviceKey:'fixture'});
  await start;
  assert.deepEqual(actions, ['stop']);
  assert.match(buttons.reportToggleBtn.className,/btn-start/);
  await toggle();
  await toggle();
  assert.deepEqual(actions, ['stop','start','stop']);
});
