'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { createRequire } = require('node:module');
const { runInNewContext } = require('node:vm');
const { registerApiIpc } = require('../../src/main/ipc/api.ipc');
const { mergeDefaults } = require('../../src/main/config-store.helpers');
const { IPC_CHANNELS } = require('../../src/shared/ipc-contracts');

const raw = Buffer.from('unprotected synthetic pixels');

// Exercise the production status owner, with no Electron desktop, real device,
// files or credentials. Fake time advances one scheduled operation per run().
function fixture({ conflict = false, move = false, rules = ['Notes.exe'], screenshot } = {}) {
  const calls = [], ticks = [], timers = new Map();
  const config = mergeDefaults({
    serverMode: 'production', serverUrlProd: 'https://example.invalid', deviceKey: 'fixture-key',
    enableScreenshot: true, enableIncognito: true, incognitoScope: 'both',
    privacyRules: rules, blurAllScreenshots: false, enableAutoRestart: false,
  });
  const configStore = {
    sessionGeneration: 1,
    getServerUrl: () => config.serverUrlProd,
    get: key => config[key],
    set: (key, value) => { config[key] = value; },
  };
  const os = {
    hostname: () => 'fixture', arch: () => 'x64', platform: () => 'win32',
    cpus: () => [1, 2], totalmem: () => 1024,
  };
  let processName = 'Editor.exe';
  const system = {
    ...require('../../src/main/system-utils'),
    getIdleTimeMs: async () => 0,
    getActiveWindow: async () => ({ title: 'synthetic', processName }),
    getBatteryInfo: async () => ({ hasBattery: false, level: 0, isCharging: true }),
    getMediaInfo: async () => null,
    captureScreen: async () => {
      calls.push({ op: 'capture' });
      if (move) processName = 'Notes.exe';
      return { buffer: raw };
    },
    blurScreenshotBuffer: () => ({ buffer: Buffer.from('protected') }),
  };
  const apiService = {
    async validateDeviceKey(_key, fp) {
      calls.push({ op: 'verify', fp });
      if (conflict) throw Object.assign(new Error('revoked'), {
        trustedJson: true, status: 403, code: 'KEY_REVOKED',
      });
      return { success: true, valid: true, fingerprintMatch: true };
    },
    async reportStatusV2({ deviceFingerprint: fp, screenshotBuffer: pixels }) {
      calls.push({ op: 'publish', fp, pixels });
      return { success: true, screenshot };
    },
  };
  const filename = require.resolve('../../src/main/status-service');
  const imports = { './api-service': apiService, './config-store': configStore, './system-utils': system, os };
  const mod = { exports: {} };
  const schedule = (fn, delay) => { timers.set(fn, delay); return fn; };
  const clear = fn => timers.delete(fn);
  const nodeRequire = createRequire(filename);
  runInNewContext(readFileSync(filename, 'utf8'), {
    require: name => imports[name] ?? nodeRequire(name), module: mod,
    Buffer, AbortController, AbortSignal, URL, structuredClone,
    setTimeout: schedule, clearTimeout: clear, setInterval: schedule, clearInterval: clear,
    console: { log() {}, warn() {}, error() {} },
  }, { filename });
  const statusService = mod.exports;
  statusService.setTickCallback(tick => ticks.push(tick));
  const handlers = new Map();
  registerApiIpc({ configStore, statusService, apiService, os, ipcMain: {
    handle: (name, handler) => handlers.set(name, handler),
  } });
  return {
    calls, ticks, handlers, expected: statusService.getDeviceFingerprint(),
    async run() {
      statusService.start();
      const [fn] = [...timers].find(([, delay]) => delay === 0);
      timers.delete(fn);
      await fn();
      statusService.stop();
      return calls.find(item => item.op === 'publish');
    },
  };
}

test('rollback: preflight and device creation use the exact same fingerprint', async () => {
  const f = fixture();
  await f.handlers.get(IPC_CHANNELS.API_VALIDATE_KEY)();
  assert.ok(f.calls[0]?.fp === f.expected, 'configured key validated with a different identifier');
});

test('rollback: a conflicting key stops before capture or upload', async () => {
  const f = fixture({ conflict: true });
  await f.run();
  assert.ok(f.calls.some(item => item.op === 'verify' && item.fp === f.expected));
  assert.ok(!f.calls.some(item => ['capture', 'publish'].includes(item.op)));
});

test('rollback: no implicit rebinding on report, even if the binding changes after validation', async () => {
  const f = fixture();
  const sent = await f.run();
  assert.ok(sent);
  assert.ok(!sent.fp, 'server-import treats a non-empty mismatched fingerprint as permission to erase history');
});

test('rollback: a newly private window cannot send the unfiltered frame', async () => {
  const f = fixture({ move: true });
  const sent = await f.run();
  assert.ok(!sent?.pixels?.equals(raw), 'process changed between foreground lookup and capture');
});

for (const rules of ['Notes.exe', [null], [{ name: 'Notes.exe' }]]) {
  test('rollback: malformed rules cannot become permission to share raw pixels ' + JSON.stringify(rules), async () => {
    const sent = await fixture({ rules }).run();
    assert.ok(!sent?.pixels?.equals(raw), 'malformed privacy rules silently ignored');
  });
}

for (const [result, screenshot] of [
  ['stored', { uploaded: true, error: null }],
  ['failed', { uploaded: true, error: 'Database update failed' }],
  ['failed', { uploaded: false, error: 'File write failed' }],
  ['unknown', undefined],
]) {
  test('rollback: distinguish status confirmation from image result ' + JSON.stringify(screenshot), async () => {
    const f = fixture({ screenshot });
    const sent = await f.run();
    assert.ok(sent?.pixels, 'positive control needs an authorized image');
    const tick = f.ticks[0];
    assert.equal(tick?.success, true);
    if (result === 'stored') assert.equal(tick.hasScreenshot, true);
    else assert.ok(!tick.hasScreenshot || tick.imageResult === result, 'attachment is not a storage receipt');
  });
}
