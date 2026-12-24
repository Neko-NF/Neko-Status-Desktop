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

test('rollback: simultaneous startup and profile reads cannot reuse a rotating refresh token', async () => {
  const { registerAuthIpc } = require('../../src/main/ipc/auth.ipc');
  const state = { authToken: 'old', authRefreshToken: 'one-use', authUser: { id: 1 } };
  const handlers = new Map();
  let calls = 0;
  const inFlight = Promise.withResolvers();
  registerAuthIpc({
    ipcMain: { handle: (name, handler) => handlers.set(name, handler) },
    configStore: {
      getServerUrl: () => 'https://example.invalid',
      get: k => state[k],
      set: (k, v) => { state[k] = v; },
      setMany: updates => Object.assign(state, updates),
    },
    apiService: {
      authGetMe: async () => { throw Object.assign(new Error('expired'), { code: 'AUTH_TOKEN_EXPIRED', trustedJson: true }); },
      authRefresh: async () => {
        ++calls;
        await inFlight.promise;
        return { success: true, accessToken: 'new', refreshToken: 'next', user: { id: 1 } };
      },
    },
  });
  const getMe = handlers.get(IPC_CHANNELS.AUTH_ME);
  const results = Promise.all([getMe(), getMe()]);
  await new Promise(resolve => setImmediate(resolve));
  inFlight.resolve();
  const replies = await results;
  assert.equal(calls, 1, 'second refresh would cause server-import to revoke the token family');
  assert.ok(replies.every(result => result.ok && result.data.user.id === 1));
  assert.equal(state.authRefreshToken, 'next');
});

function vaultFixture({ initial = null, writable = true } = {}) {
  const { registerConfigIpc } = require('../../src/main/ipc/config.ipc');
  let disk = initial;
  let reads = 0;
  const storage = {
    available: true,
    isEncryptionAvailable() { return this.available; },
    encryptString: text => Buffer.from(text),
    decryptString: bytes => bytes.toString(),
  };
  const module = { exports: {} };
  const filename = require.resolve('../../src/main/config-store');
  const imports = {
    electron: { app: { getPath: () => 'synthetic' }, safeStorage: storage },
    './resilient-json-store': {
      readResilientJson: () => {
        ++reads;
        return { value: disk, source: disk ? 'primary' : 'missing' };
      },
      atomicWriteJson: (_, data) => {
        if (!writable) throw new Error('read only');
        disk = structuredClone(data);
      },
    },
  };
  const nodeRequire = createRequire(filename);
  runInNewContext(readFileSync(filename, 'utf8'), {
    module, Buffer, structuredClone, require: id => imports[id] || nodeRequire(id),
  }, { filename });
  const configStore = module.exports;
  const handlers = new Map();
  registerConfigIpc({ ipcMain: { handle: (name, handler) => handlers.set(name, handler) }, configStore });
  return { configStore, storage, save: values => handlers.get(IPC_CHANNELS.CONFIG_SET_MANY)(null, values),
    read: () => handlers.get(IPC_CHANNELS.CONFIG_GET_ALL)().data,
    original: () => disk, reads: () => reads, saved: () => disk._secure.values };
}

for (const [field, value] of [
  ['deviceKey', 'paired-key'],
  ['updateSources', [{ id: 'private', owner: 'fixture', repo: 'example', baseUrl: 'https://example.invalid', token: 'synthetic' }]],
]) {
  test('rollback: saving a locked redacted ' + field + ' cannot delete its protected value', async () => {
    const f = vaultFixture();
    f.configStore.set(field, value);
    const ciphertext = f.saved()[field];
    assert.ok(ciphertext);
    f.storage.available = false;
    const hidden = f.read()[field];
    await f.save({ [field]: hidden });
    assert.ok(f.saved()[field] === ciphertext, 'unavailable is not a request to erase a credential');
    f.storage.available = true;
    assert.equal(JSON.stringify(f.configStore.get(field)), JSON.stringify(value));
  });
}

function activityFixture({ failure } = {}) {
  const { registerConfigIpc } = require('../../src/main/ipc/config.ipc');
  const { ActivityAgentController } = require('../../src/main/activity-agent-controller');
  const cfg = mergeDefaults({ enableExperimentalFeatures: true, enableActivityFeature: true,
    enableActivityPublishing: true, enableActivitySnapshots: true, enableIncognito: true,
    incognitoScope: 'screenshot', privacyRules: [] });
  const configStore = { get: key => cfg[key], setMany: values => Object.assign(cfg, values) };
  const calls = [];
  const activityAgent = {
    app: { getPath: () => 'synthetic' }, configStore,
    isEnabled: () => cfg.enableActivityFeature, isActive: () => true,
    snapshotProfileFields: ActivityAgentController.prototype.snapshotProfileFields,
    async syncProfile() {
      calls.push(this.snapshotProfileFields());
      return { ok: !failure };
    },
    async revoke() { calls.push('revoked'); return { ok: true }; },
    async releaseForAppExit({ exitAll }) { if (exitAll) calls.push('stopped'); return { ok: true }; },
  };
  const handlers = new Map();
  registerConfigIpc({ configStore, activityAgent, ipcMain: { handle: (name, handler) => handlers.set(name, handler) } });
  return { cfg, fields: () => activityAgent.snapshotProfileFields(), calls,
    save: rules => handlers.get(IPC_CHANNELS.CONFIG_SET)(null, 'privacyRules', rules) };
}

test('rollback: editing the privacy list also protects an active legacy snapshot agent', async () => {
  const f = activityFixture();
  const outcome = await f.save(['Notes.exe']);
  assert.ok(outcome.ok);
  assert.ok(f.calls.some(c => c.snapshotBlockedProcesses?.includes('notes.exe') || c.snapshotPrivacyBlockAll));
});

test('rollback: a failed privacy sync cannot leave an old snapshot publisher active', async () => {
  const f = activityFixture({ failure: true });
  const outcome = await f.save(['Notes.exe']);
  assert.equal(outcome.ok, false);
  assert.ok(f.calls.includes('revoked') || f.calls.includes('stopped'));
});

test('rollback: corrupt privacy list cannot become unrestricted agent snapshots', () => {
  const f = activityFixture();
  for (const rules of [null, 'invalid', [null], [{ name: 'Notes.exe' }]]) {
    f.cfg.privacyRules = rules;
    const profile = f.fields();
    assert.ok(!profile.snapshotEnabled || profile.snapshotPrivacyBlockAll, 'invalid privacy list silently ignored');
  }
});

for (const [why, writable, available, oldSettings] of [
  ['unavailable vault', true, false, { deviceKey: 'synthetic' }],
  ['read-only directory', false, true, {}],
]) {
  test('rollback: first-run Activity identity cannot prevent local startup with ' + why, async () => {
    const { ActivityAgentController } = require('../../src/main/activity-agent-controller');
    class NoExecutable extends ActivityAgentController {
      getAgentPath() { return null; }
    }
    const initial = { enableExperimentalFeatures: true, enableActivityFeature: true, ...oldSettings };
    const f = vaultFixture({ initial, writable });
    f.storage.available = available;
    const ready = Promise.withResolvers();
    let running = false;
    const app = { isPackaged: true, getPath: () => 'synthetic', isReady: () => running, whenReady: () => ready.promise };
    const agent = new NoExecutable({ app, configStore: f.configStore, logger: { warn() {}, error() {} } });
    assert.equal(agent.isEnabled(), false);
    assert.equal(f.reads(), 0, 'a config read can start migration before safeStorage is ready');
    running = true;
    ready.resolve();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.reads(), 1, 'initialization should attempt the existing profile once after ready');
    assert.equal(agent.isEnabled(), false);
    assert.equal(agent.provisionIdentity(), null);
    assert.equal(f.configStore.get('deviceKey'), '');
    assert.equal(f.original(), initial);
  });
}

test('rollback: read-only lifecycle storage reports a startup warning without blocking the local window', () => {
  const filename = require.resolve('../../src/main/lifecycle-service');
  const nodeRequire = createRequire(filename);
  const module = { exports: {} };
  const imports = {
    fs: { existsSync: () => false },
    electron: { app: { getPath: () => 'synthetic' } },
    './api-service': {},
    './config-store': { get: () => '', getQueueScope: () => null },
    './runtime-session': { runtimeSessionId: 'synthetic' },
    './resilient-json-store': {
      atomicWriteJson: () => { throw new Error('read-only fixture'); },
    },
  };
  runInNewContext(readFileSync(filename, 'utf8'), {
    module, require: id => imports[id] || nodeRequire(id), console: { warn() {}, error() {} },
  }, { filename });
  const result = module.exports.ensureOutbox();
  assert.ok(result === false || result?.ok === false, 'cannot claim durable storage on a read-only volume');
});
