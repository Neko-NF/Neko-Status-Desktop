'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { createRequire } = require('node:module');
const { runInNewContext } = require('node:vm');
const { mergeDefaults } = require('../../src/main/config-store.helpers');

const raw = Buffer.from('synthetic desktop');
const protectedImage = Buffer.from('protected');
const deferred = () => Promise.withResolvers();

function createRuntime(overrides = {}) {
  const config = {
    serverUrlProd: 'https://source.invalid', deviceKey: 'sample-key',
    reportInterval: 10, enableScreenshot: true, syncScreenshotInterval: true,
    enableIncognito: true, incognitoScope: 'both', blurAllScreenshots: true,
    privacyRules: ['Notes.exe'], enableAutoRestart: true,
  };
  const configStore = {
    get: key => config[key],
    set: (key, value) => { config[key] = value; },
    getServerUrl: () => config.serverUrlProd,
  };
  const calls = [], logs = [], ticks = [], timers = new Map();
  let id = 0;
  const set = (callback, ms) => { timers.set(++id, { callback, ms }); return id; };
  const clear = tid => timers.delete(tid);
  const system = {
    ...require('../../src/main/system-utils'),
    getIdleTimeMs: async () => 0,
    getActiveWindow: async () => ({ title: 'Private text', processName: 'Notes.exe' }),
    getMediaInfo: async () => ({ isPlaying: true, title: 'Private media' }),
    getBatteryInfo: async () => ({ level: 78, hasBattery: true }),
    captureScreen: async () => ({ buffer: raw }),
    blurScreenshotBuffer: () => ({ buffer: protectedImage }),
    ...overrides.system,
  };
  const api = {
    validateDeviceKey: async () => ({ success: true, valid: true, fingerprintMatch: true }),
    reportStatusV2: async params => {
      calls.push(params);
      return overrides.send ? overrides.send(params) : { success: true };
    },
    ...overrides.api,
  };
  const filename = require.resolve('../../src/main/status-service');
  const imports = { './config-store': configStore, './api-service': api, './system-utils': system };
  const mod = { exports: {} };
  runInNewContext(readFileSync(filename, 'utf8'), {
    require: name => imports[name] || createRequire(filename)(name),
    module: mod, Buffer, AbortController, AbortSignal, URL, structuredClone,
    setTimeout: set, clearTimeout: clear, setInterval: set, clearInterval: clear,
    console: { log: message => logs.push(message) },
  }, { filename });
  const service = mod.exports;
  service.setTickCallback(result => ticks.push(result));
  service.start();
  function run(delay = 0) {
    const next = [...timers].find(([, timer]) => timer.ms === delay);
    assert.ok(next, 'missing timer at ' + delay + ' ms');
    timers.delete(next[0]);
    return next[1].callback();
  }
  return { service, config, timers, run, calls, ticks, logs };
}

test('saved privacy cannot silently reset while automatic images stay enabled', () => {
  const config = mergeDefaults({ enableScreenshot: true, enableIncognito: true, incognitoScope: 'both' });
  assert.ok(config.enableIncognito && config.enableScreenshot);
  assert.equal(mergeDefaults({ enableScreenshot: 'true' }).enableScreenshot, false);
});

for (const [method, blurScreenshotBuffer] of [
  ['throws', () => { throw new Error('synthetic failure'); }],
  ['returns nothing', () => null],
  ['returns original pixels', () => ({ buffer: Buffer.from(raw) })],
]) {
  test('protected report omits the image if the filter ' + method, async () => {
    const rt = createRuntime({ system: { blurScreenshotBuffer } });
    await rt.run();
    assert.equal(rt.calls.length, 1);
    assert.equal(rt.calls[0].screenshotBuffer, null);
    assert.equal(rt.ticks[0].screenshotSkippedReason, 'privacy_filter_failed');
    assert.doesNotMatch(JSON.stringify([rt.ticks, rt.logs, rt.service.lastResult]), /Private|Notes.exe/);
  });
}

test('a protected report does not retain raw title, music or image in memory or logs', async () => {
  const rt = createRuntime();
  await rt.run();
  assert.equal(rt.calls[0].screenshotBuffer, protectedImage);
  assert.equal(rt.calls[0].music, null);
  assert.equal(rt.calls[0].iconBuffer, null);
  assert.equal(rt.calls[0].packageName, '');
  assert.equal(rt.service.lastResult.screenshotBase64, undefined);
  assert.doesNotMatch(JSON.stringify([rt.ticks, rt.logs, rt.service.lastResult]), /Private|Notes.exe/);
});

test('unknown foreground cannot be treated as a non-match when a rule is active', async () => {
  const rt = createRuntime({ system: { getActiveWindow: async () => { throw new Error(); } } });
  rt.config.blurAllScreenshots = false;
  await rt.run();
  assert.notDeepEqual(rt.calls[0].screenshotBuffer, raw);
});

test('manual stop cancels delayed restart, watchdog and startup even if already stopped', () => {
  const rt = createRuntime();
  rt.service.restart();
  rt.service.stop();
  assert.equal(rt.timers.size, 0);
  rt.service.start();
  rt.service._tryAutoRestart('test');
  rt.service.stop();
  assert.equal(rt.timers.size, 0);
  rt.service.startAfter(30000);
  rt.service.stop();
  assert.equal(rt.timers.size, 0);
});

for (const action of ['stop and switch account', 'revoke capture', 'change server', 'tighten rules']) {
  test('an old capture cannot pass a privacy boundary after ' + action, async () => {
    const started = deferred(), release = deferred();
    const rt = createRuntime({ system: { captureScreen: () => { started.resolve(); return release.promise; } } });
    const running = rt.run();
    await started.promise;
    if (action === 'stop and switch account') {
      rt.service.stop();
      rt.config.deviceKey = 'other';
    } else if (action === 'change server') rt.config.serverUrlProd = 'https://other.invalid';
    else if (action === 'tighten rules') rt.config.privacyRules.push('Other.exe');
    else rt.config.enableScreenshot = false;
    release.resolve({ buffer: raw });
    await running;
    assert.equal(rt.calls.length, 0);
    assert.equal(rt.ticks.length, 0);
    assert.equal(rt.service.lastResult, null);
  });
}

test('late success cannot replace paused status or reschedule a second sender', async () => {
  const started = deferred(), release = deferred();
  const rt = createRuntime({ send: () => { started.resolve(); return release.promise; } });
  const running = rt.run();
  await started.promise;
  rt.service.stop();
  release.resolve({ success: true });
  await running;
  assert.equal(rt.calls[0].signal.aborted, true);
  assert.equal(rt.service.serviceState, 'stopped');
  assert.equal(rt.timers.size, 0);
  assert.deepEqual(rt.ticks, []);
});

test('business rejection is never a successful receipt', async () => {
  const rt = createRuntime({ send: async () => ({ success: false }) });
  await rt.run();
  assert.equal(rt.ticks[0].success, false);
  assert.equal(rt.service.lastResult, null);
  assert.notEqual(rt.service.serviceState, 'running');
});
