'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { createRequire } = require('node:module');
const { runInNewContext } = require('node:vm');
const path = require('node:path');
const { registerAuthIpc } = require('../../src/main/ipc/auth.ipc');
const { registerConfigIpc } = require('../../src/main/ipc/config.ipc');
const { registerApiIpc } = require('../../src/main/ipc/api.ipc');

const offline = () => { throw new Error('synthetic offline'); };
const destination = 'https://new.invalid';
const trigger = { type: 'exception', featureId: 'core.config', errorCode: 'CONFIG_RECOVERED' };
const accepted = { success: true };
const supported = { diagnosticsUpload: true, diagnosticSchemaVersionMax: 1 };

// Run the actual singleton modules in isolation. The adapters cannot touch a
// user profile, a network interface, an Electron process or Windows credentials.
function createRuntime({ files = new Map(), secure = true } = {}) {
  const trace = [], handlers = {}, timers = new Map();
  const storage = {
    available: secure,
    isEncryptionAvailable() { return this.available; },
    encryptString: value => Buffer.from('synthetic:' + value),
    decryptString: value => value.toString().slice('synthetic:'.length),
  };
  const fs = {
    existsSync: file => files.has(file),
    mkdirSync() {},
    readFileSync(file, encoding) {
      if (!files.has(file)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return encoding ? files.get(file) : Buffer.from(files.get(file));
    },
    writeFileSync: (file, data) => files.set(file, data),
    copyFileSync: (src, dst) => files.set(dst, files.get(src)),
    renameSync(src, dst) { files.set(dst, files.get(src)); files.delete(src); },
    unlinkSync: file => files.delete(file),
    readdirSync: dir => [...files.keys()].filter(f => path.dirname(f) === dir).map(f => path.basename(f)),
    statSync: file => ({ size: Buffer.byteLength(fs.readFileSync(file)), mtimeMs: Date.now() }),
  };
  const os = {
    type: () => 'Synthetic', release: () => '0', arch: () => 'x64',
    cpus: () => [{ model: 'CPU' }], totalmem: () => 0, hostname: () => 'fake-host',
  };
  const apiService = {
    async getDiagnosticsCapabilities() { return supported; },
    async uploadDiagnosticReport(...args) { trace.push(['upload', ...args]); return accepted; },
    async reportLifecycleEvent(...args) { trace.push(['event', ...args]); return accepted; },
  };
  const imports = {
    fs, os, './api-service': apiService, './runtime-session': { runtimeSessionId: 'synthetic' },
    electron: { app: { getPath: () => '/synthetic' }, safeStorage: storage },
  };
  function load(name) {
    const filename = require.resolve('../../src/main/' + name);
    const mod = { exports: {} };
    runInNewContext(readFileSync(filename, 'utf8'), {
      require: name => imports[name] || createRequire(filename)(name),
      process, module: mod, Buffer, URL, AbortController, AbortSignal, structuredClone,
      setTimeout(fn, delay) { timers.set(fn, delay); return fn; },
      clearTimeout: fn => timers.delete(fn),
      setInterval(fn, delay) { timers.set(fn, delay); return fn; },
      clearInterval: fn => timers.delete(fn),
      console: { log() {}, warn() {}, error() {} },
    }, { filename });
    return mod.exports;
  }
  imports['./resilient-json-store'] = load('resilient-json-store');
  const configStore = imports['./config-store'] = load('config-store');
  const diagnosticsService = load('diagnostics-service');
  const lifecycleService = load('lifecycle-service');
  const dependencies = {
    ipcMain: { handle(channel, handler) { handlers[channel] = handler; } },
    os, apiService, configStore, diagnosticsService, lifecycleService,
    statusService: {
      stop: () => trace.push(['stop']),
      invalidateReport: () => trace.push(['invalidate']),
      getDeviceFingerprint: () => 'synthetic',
    },
    activityAgent: {
      async revoke(reason) { trace.push(['revoke', reason, configStore.get('authToken')]); },
      isEnabled: () => false,
    },
  };
  registerConfigIpc(dependencies);
  registerAuthIpc(dependencies);
  registerApiIpc(dependencies);
  const invoke = (channel, ...args) => handlers[channel](null, ...args);
  const prepare = (extra = {}) => configStore.setMany({
    serverMode: 'production', serverUrlProd: 'https://old.invalid', serverConfigured: true,
    deviceKey: 'device-A', deviceId: 1, authToken: 'token-A', authUser: { id: 'A' },
    diagnosticsImprovementEnabled: true, diagnosticsConsentPolicyVersion: 1, ...extra,
  });
  const calls = name => trace.filter(([kind]) => kind === name);
  return {
    files, fs, trace, calls, timers, invoke, prepare, ...dependencies,
    config: configStore, diagnostics: diagnosticsService, lifecycle: lifecycleService, api: apiService,
  };
}

for (const code of ['AUTH_TOKEN_INVALID', 'AUTH_REFRESH_INVALID', 'AUTH_REFRESH_EXPIRED', 'AUTH_SESSION_REVOKED']) {
  test('F4 trusted ' + code + ' uses the persistent Activity cleanup reason', async () => {
    const r = createRuntime();
    r.prepare();
    r.api.authGetMe = async () => { throw Object.assign(new Error('revoked'), { trustedJson: true, code }); };
    const result = await r.invoke('auth:me');
    assert.equal(result.error.code, code);
    assert.deepEqual(r.calls('revoke'), [['revoke', 'credential_invalid', 'token-A']]);
    assert.equal(r.trace[0][0], 'stop');
    assert.equal(r.config.get('authToken'), '');
    assert.equal(r.config.get('authSessionState'), 'needs_login');
  });
}

test('F5 a failed batch never publishes partly applied fields or replaces the old ciphertext', async () => {
  const r = createRuntime();
  r.prepare({ enableScreenshot: true, reportInterval: 17 });
  r.fs.writeFileSync = () => { throw new Error('ENOSPC'); };
  const result = await r.invoke('config:setMany', {
    deviceKey: 'device-B', reportInterval: 45, enableScreenshot: false,
  });
  assert.equal(result.ok, false);
  assert.equal(r.config.get('deviceKey'), 'device-A');
  assert.equal(r.config.get('reportInterval'), 17);
  assert.equal(createRuntime(r).config.get('deviceKey'), 'device-A');
  assert.equal(r.trace[0][0], 'stop');
  assert.equal((await r.invoke('config:set', 'reportInterval', 55)).ok, false);
  assert.equal(r.config.get('reportInterval'), 17);
});

test('F5 safe storage unavailable cannot silently persist credentials in plaintext', async () => {
  const r = createRuntime({ secure: false });
  const result = await r.invoke('config:set', 'deviceKey', 'device-A');
  assert.equal(result.ok, false);
  assert.equal(r.config.get('deviceKey'), '');
  assert.doesNotMatch([...r.files.values()].join(''), /device-A/);
  assert.equal((await r.invoke('config:set', 'reportInterval', 30)).ok, true);
  assert.equal(r.config.get('reportInterval'), 30);
});

test('F5 bulk reads retain the device form field without revealing unused account credentials', async () => {
  const r = createRuntime();
  r.prepare({ authRefreshToken: 'refresh-A', githubToken: 'github-A' });
  const { data } = await r.invoke('config:getAll');
  assert.equal(data.deviceKey, 'device-A');
  assert.doesNotMatch(JSON.stringify(data), /token-A|refresh-A|github-A|_secure/);
  assert.equal((await r.invoke('config:set', '_secure', {})).ok, false);
  assert.equal((await r.invoke('config:get', '_secure')).ok, false);
  assert.equal((await r.invoke('config:setMany', { authToken: 'bypass' })).ok, false);
  assert.equal(r.config.get('authToken'), 'token-A');
});

test('F6 a server switch while probing capabilities aborts the old request before awaiting cleanup', async () => {
  const r = createRuntime();
  r.prepare();
  const probe = Promise.withResolvers(), revoke = Promise.withResolvers();
  let signal;
  r.api.getDiagnosticsCapabilities = abort => { signal = abort; return probe.promise; };
  r.activityAgent.revoke = () => revoke.promise;
  await r.diagnostics.capture(trigger);
  const flushing = r.diagnostics.flush();
  const change = r.invoke('config:setMany', { serverUrlProd: destination, deviceKey: 'device-A' });
  assert.equal(r.trace[0]?.[0], 'stop');
  assert.equal(signal.aborted, true);
  revoke.resolve();
  assert.equal((await change).ok, true);
  probe.resolve(supported);
  await flushing;
  assert.equal(r.calls('upload').length, 0);
  assert.equal(r.config.getServerUrl(), destination);
  assert.equal(r.config.get('deviceKey'), '');
  assert.equal(r.config.get('authToken'), '');
  assert.equal(r.config.get('authUser'), null);
  assert.equal(r.config.get('diagnosticsImprovementEnabled'), false);
});

for (const capability of [{ diagnosticsUpload: true }, { diagnosticsUpload: true, diagnosticSchemaVersionMax: '1' }]) {
  test('F6 malformed capability blocks diagnostics ' + JSON.stringify(capability), async () => {
    const r = createRuntime();
    r.prepare();
    r.api.getDiagnosticsCapabilities = async () => capability;
    await r.diagnostics.capture(trigger);
    await r.diagnostics.flush();
    assert.equal(r.calls('upload').length, 0);
  });
}

test('F6 expired, unbound or revoked reports never leave the queue', async () => {
  const r = createRuntime();
  r.prepare();
  r.api.getDiagnosticsCapabilities = async () => ({ diagnosticsUpload: false });
  const { reportId } = await r.diagnostics.capture(trigger);
  await r.diagnostics.flush();
  const file = [...r.files.keys()].find(f => f.includes(reportId));
  const report = JSON.parse(r.files.get(file));
  report.occurredAt = '2000-01-01T00:00:00Z';
  r.files.set(file, JSON.stringify(report));
  r.files.set(path.join(path.dirname(file), 'legacy.json'), JSON.stringify({
    ...report, occurredAt: new Date().toISOString(), reportId: 'legacy',
  }));
  r.api.getDiagnosticsCapabilities = async () => supported;
  await r.diagnostics.flush();
  assert.equal(r.calls('upload').length, 0);
  assert.equal(r.files.has(file), false);
  await r.invoke('config:set', 'diagnosticsImprovementEnabled', false);
  assert.equal([...r.files.keys()].some(f => f.includes('diagnostics-queue')), false);
});

test('F7 concurrent exit and startup flush send one copy per ID and preserve a failed newer exit', async () => {
  const r = createRuntime();
  r.prepare();
  r.api.reportLifecycleEvent = offline;
  const first = await r.lifecycle.recordUserExit('tray');
  const hold = Promise.withResolvers();
  const sent = [];
  r.api.reportLifecycleEvent = async (_, event) => {
    sent.push(event.eventId);
    if (sent.length === 1) return hold.promise;
    throw new Error('offline');
  };
  const flush = r.lifecycle.flush();
  const exit = r.lifecycle.recordUserExit('window_close');
  hold.resolve(accepted);
  await flush;
  const second = await exit;
  assert.deepEqual(sent, [first.eventId, second.eventId]);
  const restarted = createRuntime(r);
  const result = await restarted.lifecycle.flush();
  assert.equal(result.sent, 1);
  assert.equal(restarted.calls('event')[0][2].eventId, second.eventId);
  assert.equal((await restarted.lifecycle.flush()).pending, 0);
});

test('F7 queued exits survive restart without being delivered under another credential', async () => {
  const r = createRuntime();
  r.prepare();
  r.api.reportLifecycleEvent = offline;
  await r.lifecycle.recordUserExit('tray');
  const restarted = createRuntime(r);
  await restarted.invoke('config:set', 'deviceKey', 'device-B');
  await restarted.lifecycle.flush();
  assert.equal(restarted.calls('event').length, 0);
});

test('F5 account and nested secrets are never copied to public settings or written in clear text', async () => {
  const r = createRuntime();
  const localTestAccounts = [{ username: 'demo', password: 'local-pass' }];
  r.prepare({
    localTestAccounts, streamConfig: { streamKey: 'stream-A', obsWsPassword: 'obs-pass' },
    updateSources: [{ id: 'repo', token: 'custom-token', owner: 'demo', baseUrl: destination }],
  });
  assert.doesNotMatch([...r.files.values()].join(''), /local-pass|stream-A|obs-pass|custom-token/);
  assert.doesNotMatch(JSON.stringify((await r.invoke('config:getAll')).data), /local-pass|stream-A|obs-pass|custom-token/);
  const loaded = createRuntime(r);
  assert.equal(loaded.config.get('localTestAccounts')[0].password, 'local-pass');
  assert.equal(loaded.config.get('streamConfig').streamKey, 'stream-A');
  assert.equal(loaded.config.get('updateSources')[0].token, 'custom-token');
});

test('logout immediately cancels active work and cannot post another exit or resume on startup', async () => {
  const r = createRuntime();
  r.prepare({ authRefreshToken: 'refresh-A', enableAutoServiceStart: true, enableScreenshot: true });
  const remote = Promise.withResolvers();
  r.api.authLogout = () => remote.promise;
  const logout = r.invoke('auth:logout');
  assert.equal(r.trace[0]?.[0], 'stop');
  remote.resolve();
  assert.equal((await logout).ok, true);
  const loaded = createRuntime(r);
  assert.equal(loaded.config.get('deviceKey'), '');
  assert.equal(loaded.config.get('enableAutoServiceStart'), false);
  assert.equal(loaded.config.get('enableScreenshot'), false);
  await loaded.lifecycle.recordUserExit('window_close');
  assert.equal(loaded.calls('event').length, 0);
});

for (const action of ['auth:login', 'auth:me', 'auth:generateDeviceKey', 'pairing:handshake']) {
  test('a delayed ' + action + ' cannot restore identity after a server change', async () => {
    const r = createRuntime();
    r.prepare();
    const delayed = Promise.withResolvers();
    r.api.authLogin = r.api.authGetMe = r.api.authGenerateDeviceKey = r.api.performHandshake = () => delayed.promise;
    const pending = r.invoke(action, { username: 'alice', password: 'synthetic', token: 'pair' });
    const changed = await r.invoke('config:set', 'serverUrlProd', destination);
    assert.equal(changed.ok, true);
    delayed.resolve({ success: true, token: 'late', user: { id: 'old' }, key: 'late', deviceKey: 'late' });
    assert.equal((await pending).ok, false);
    assert.equal(r.config.get('authToken'), '');
    assert.equal(r.config.get('authUser'), null);
    assert.equal(r.config.get('deviceKey'), '');
  });
}

test('F6 a queue remains available when an upload is rejected and can be retried after restart', async () => {
  const r = createRuntime();
  r.prepare();
  r.api.uploadDiagnosticReport = async () => ({ success: false });
  const { reportId } = await r.diagnostics.capture(trigger);
  await r.diagnostics.flush();
  const next = createRuntime(r);
  await next.diagnostics.flush();
  const [upload] = next.calls('upload');
  assert.equal(upload[2].reportId, reportId);
  assert.doesNotMatch(JSON.stringify(upload[2]), /device-A|token-A|_queueScope/);
  await next.diagnostics.flush();
  assert.equal(next.calls('upload').length, 1);
});

test('F7 a negative acknowledgement keeps the event for retry', async () => {
  const r = createRuntime();
  r.prepare();
  r.api.reportLifecycleEvent = async () => ({ success: false });
  const { eventId } = await r.lifecycle.recordUserExit('tray');
  const next = createRuntime(r);
  await next.lifecycle.flush();
  assert.equal(next.calls('event')[0][2].eventId, eventId);
});

test('revoking consent cancels an in-flight upload even if writing the preference fails', async () => {
  const r = createRuntime();
  r.prepare();
  const sent = Promise.withResolvers(), release = Promise.withResolvers();
  r.api.uploadDiagnosticReport = (_credential, _report, signal) => { sent.resolve(signal); return release.promise; };
  await r.diagnostics.capture(trigger);
  const signal = await sent.promise;
  const pending = r.diagnostics.flush();
  r.fs.writeFileSync = () => { throw new Error('ENOSPC'); };
  const result = await r.invoke('config:set', 'diagnosticsImprovementEnabled', false);
  assert.equal(result.ok, false);
  assert.equal(signal.aborted, true);
  assert.equal(r.diagnostics.isEnabled(), false);
  assert.equal([...r.files.keys()].some(f => f.includes('diagnostics-queue')), false);
  release.resolve(accepted);
  assert.equal((await pending).sent, 0);
  assert.equal((await r.diagnostics.capture(trigger)).skipped, 'consent_disabled');
});

test('switching away and back cannot reuse either previous outbox', async () => {
  const r = createRuntime();
  r.prepare();
  r.api.reportLifecycleEvent = offline;
  r.api.uploadDiagnosticReport = offline;
  await r.lifecycle.recordUserExit('tray');
  await r.diagnostics.capture(trigger);
  await r.diagnostics.flush();
  await r.invoke('config:set', 'deviceKey', 'device-B');
  await r.invoke('config:set', 'deviceKey', 'device-A');
  const replay = createRuntime(r);
  await replay.lifecycle.flush();
  await replay.diagnostics.flush();
  assert.equal(replay.calls('upload').length + replay.calls('event').length, 0);
});

test('a late lifecycle receipt cannot remove an event belonging to a newer identity', async () => {
  const r = createRuntime();
  r.prepare();
  const sent = Promise.withResolvers(), release = Promise.withResolvers();
  r.api.reportLifecycleEvent = (_device, _event, signal) => { sent.resolve(signal); return release.promise; };
  const first = r.lifecycle.recordUserExit('tray');
  const signal = await sent.promise;
  await r.invoke('config:set', 'deviceKey', 'device-B');
  assert.equal(signal.aborted, true);
  r.api.reportLifecycleEvent = offline;
  const next = await r.lifecycle.recordUserExit('window_close');
  release.resolve(accepted);
  await first;
  const replay = createRuntime(r);
  await replay.lifecycle.flush();
  assert.equal(replay.calls('event').length, 1);
  assert.equal(replay.calls('event')[0][1], 'device-B');
  assert.equal(replay.calls('event')[0][2].eventId, next.eventId);
});

test('a pending upload from another consent cannot acknowledge a new report', async () => {
  const r = createRuntime();
  r.prepare();
  const sent = Promise.withResolvers(), release = Promise.withResolvers();
  r.api.uploadDiagnosticReport = (_credential, _report, signal) => { sent.resolve(signal); return release.promise; };
  await r.diagnostics.capture(trigger);
  const pending = r.diagnostics.flush();
  const signal = await sent.promise;
  await r.invoke('config:set', 'diagnosticsImprovementEnabled', false);
  assert.equal(signal.aborted, true);
  await r.invoke('config:set', 'diagnosticsImprovementEnabled', true);
  r.api.uploadDiagnosticReport = offline;
  const next = await r.diagnostics.capture(trigger);
  await r.diagnostics.flush();
  release.resolve(accepted);
  await pending;
  const replay = createRuntime(r);
  await replay.diagnostics.flush();
  assert.equal(replay.calls('upload').length, 1);
  assert.equal(replay.calls('upload')[0][2].reportId, next.reportId);
});

test('independent permissions survive normal preference changes while capture changes invalidate only the report', async () => {
  const r = createRuntime();
  r.prepare({ enableScreenshot: true, enableActivityFeature: true });
  const changed = await r.invoke('config:setMany', { privacyRules: ['synthetic.exe'], enableScreenshot: false });
  assert.equal(changed.ok, true);
  assert.deepEqual(r.trace, [['invalidate']]);
  assert.equal(r.config.get('enableActivityFeature'), true);
  await r.invoke('config:set', 'reportInterval', 17);
  assert.deepEqual(r.trace, [['invalidate']]);
});

test('a rejected privacy update stops the old sender instead of continuing collection', async () => {
  const r = createRuntime();
  r.prepare({ enableScreenshot: true });
  r.fs.writeFileSync = offline;
  assert.equal((await r.invoke('config:set', 'enableScreenshot', false)).ok, false);
  assert.deepEqual(r.trace, [['invalidate'], ['stop']]);
});

test('a late terminal authentication error does not log out the new user', async () => {
  const r = createRuntime();
  r.prepare();
  const pending = Promise.withResolvers();
  r.api.authGetMe = () => pending.promise;
  r.api.authLogin = async () => ({ success: true, accessToken: 'token-B', user: { id: 'B' } });
  const me = r.invoke('auth:me');
  const result = await r.invoke('auth:login', { username: 'bob', password: 'synthetic' });
  assert.equal(result.ok, true);
  pending.reject(Object.assign(new Error('revoked'), { trustedJson: true, code: 'AUTH_SESSION_REVOKED' }));
  assert.equal((await me).ok, false);
  assert.equal(r.config.get('authToken'), 'token-B');
  assert.equal(r.config.get('deviceKey'), '');
  assert.deepEqual(r.calls('revoke'), [['revoke', 'account_change', 'token-A']]);
});

test('an ambiguous token error cannot trigger a refresh that forwards a second credential', async () => {
  const r = createRuntime();
  r.prepare({ authRefreshToken: 'refresh-A' });
  r.api.authGetMe = async () => { throw Object.assign(new Error('ambiguous'), { trustedJson: false, code: 'AUTH_TOKEN_INVALID' }); };
  r.api.authRefresh = () => r.trace.push(['refresh']);
  const result = await r.invoke('auth:me');
  assert.equal(result.data.sessionState, 'offline_cached');
  assert.equal(r.calls('refresh').length, 0);
});

test('a trusted profile response naming a different account cannot keep the first device', async () => {
  const r = createRuntime();
  r.prepare();
  r.api.authGetMe = async () => ({ success: true, user: { id: 'B' } });
  const result = await r.invoke('auth:me');
  assert.equal(result.ok, false);
  assert.equal(r.config.get('deviceKey'), '');
  assert.equal(r.trace[0][0], 'stop');
});

function transientReadFailure({ withBackup = true, code = 'EBUSY' } = {}) {
  const primary = path.join('/synthetic', 'neko-config.json');
  const files = new Map([[primary, JSON.stringify({
    privacyRules: ['Private.exe'], reportInterval: 15, deviceId: 13, themeMode: 'dark',
  })]]);
  if (withBackup) files.set(primary + '.bak', JSON.stringify({
    privacyRules: [], enableAutoServiceStart: true, enableScreenshot: true,
    deviceKey: 'obsolete', authToken: 'obsolete', diagnosticsImprovementEnabled: true,
  }));
  const before = new Map(files);
  const r = createRuntime({ files });
  const reads = [], writes = [], requests = [];
  const read = r.fs.readFileSync;
  r.fs.readFileSync = (file, ...args) => {
    reads.push(file);
    if (file === primary && reads.length === 1) {
      throw Object.assign(new Error('private error detail'), { code });
    }
    return read(file, ...args);
  };
  for (const method of ['mkdirSync', 'writeFileSync', 'copyFileSync', 'renameSync', 'unlinkSync']) {
    const original = r.fs[method];
    r.fs[method] = (...args) => { writes.push(method); return original(...args); };
  }
  for (const method of ['authLogin', 'authRegister', 'performHandshake',
    'validateDeviceKey', 'reportLifecycleEvent', 'getDiagnosticsCapabilities',
    'uploadDiagnosticReport']) {
    r.api[method] = async () => { requests.push(method); return { success: false }; };
  }
  function assertUnchanged() {
    assert.deepEqual(reads, [primary]);
    assert.deepEqual(requests, []);
    assert.deepEqual(writes, []);
    assert.deepEqual(files, before);
  }
  return { ...r, assertUnchanged };
}

for (const withBackup of [false, true]) {
  test('an unreadable primary is locked until restart, backup=' + withBackup, async () => {
    const r = transientReadFailure({ withBackup });
    const recovery = r.config.getRecoveryStatus();
    assert.equal(recovery.source, 'unreadable');
    assert.doesNotMatch(JSON.stringify(recovery), /private error|obsolete|synthetic/i);
    assert.equal(recovery.isolated.length, 0);
    assert.equal(r.config.readBlocked, true);
    assert.equal(r.config.sessionGeneration, null);
    assert.equal(r.config.getServerUrl(), '');
    assert.equal(r.config.get('authToken'), '');
    assert.equal(r.config.getAll().deviceKey, '');
    for (const key of ['enableAutoServiceStart', 'enableScreenshot', 'enableActivityFeature',
      'diagnosticsImprovementEnabled', 'autoCheckUpdate', 'autoDownload']) {
      assert.equal(r.config.get(key), false, key);
    }
    assert.equal(r.config.getQueueScope('lifecycle'), null);
    assert.equal(r.config.getQueueScope('diagnostics'), null);
    assert.throws(() => r.config.beginSessionChange(), { code: 'CONFIG_WRITE_FAILED' });
    assert.throws(() => r.config.set('activityInstallationId', 'new'), { code: 'CONFIG_WRITE_FAILED' });
    assert.throws(() => r.config.setMany({ deviceKey: 'new' }), { code: 'CONFIG_WRITE_FAILED' });
    assert.equal((await r.invoke('config:set', 'reportInterval', 30)).ok, false);
    assert.equal((await r.invoke('config:setMany', { serverUrlProd: destination })).ok, false);
    assert.equal((await r.lifecycle.recordUserExit('tray')).skipped, true);
    await r.lifecycle.flush();
    await r.diagnostics.capture(trigger);
    await r.diagnostics.flush();
    r.assertUnchanged();

    const fresh = createRuntime(r);
    assert.equal(fresh.config.readBlocked, false);
    assert.equal(fresh.config.getRecoveryStatus(), null);
    assert.equal(fresh.config.get('privacyRules')[0], 'Private.exe');
    assert.equal(fresh.config.get('reportInterval'), 15);
    fresh.config.set('reportInterval', 27);
    assert.equal(createRuntime(fresh).config.get('reportInterval'), 27);
  });
}

test('an unreadable first configuration cannot be repaired by the activity identity initializer', () => {
  const { ActivityAgentController } = require('../../src/main/activity-agent-controller');
  class NoExecutable extends ActivityAgentController {
    getAgentPath() { return null; }
  }
  const r = transientReadFailure({ code: 'EACCES' });
  const agent = new NoExecutable({ app: {}, configStore: r.config, logger: { warn() {} } });
  assert.equal(agent.identityIssue?.code, 'AGENT_STORAGE_UNAVAILABLE');
  assert.equal(agent.provisionIdentity(), null);
  assert.equal(agent.isEnabled(), false);
  r.assertUnchanged();
});

test('an unreadable first configuration never grants a session for login or pairing', async () => {
  for (const [channel, ...args] of [
    ['pairing:handshake', { token: 'synthetic' }],
    ['auth:login', { username: 'alice', password: 'synthetic' }],
    ['auth:register', { username: 'alice', password: 'synthetic' }],
    ['api:validateKey'],
  ]) {
    const r = transientReadFailure({ code: 'EPERM' });
    assert.equal((await r.invoke(channel, ...args)).ok, false, channel);
    r.assertUnchanged();
  }
});

test('an unreadable profile stops startup before Windows shortcuts, queues, IPC and quit hooks', async () => {
  const filename = require.resolve('../../src/main/main');
  const r = transientReadFailure();
  const actions = [];
  let shell;
  const app = {
    isPackaged: true, setName() {}, setAppUserModelId() {}, on() {}, getVersion: () => 'test',
    getPath: () => '/synthetic', requestSingleInstanceLock: () => true, whenReady: () => Promise.resolve(),
    quit: () => actions.push('quit'), exit: code => actions.push(['exit', code]),
  };
  const modules = {
    electron: { app, dialog: { showErrorBox: (_, message) => actions.push(['error', message, shell.getIsQuitting()]) } },
    fs: r.fs, path, './config-store': r.config, './user-data-path': { configureUserDataPath() {} },
    './activity-agent-controller': { ActivityAgentController: class {} },
    './app-shell': { createAppShell: deps => { shell = deps; return {}; } },
    './windows-app-identity': { ensureWindowsAppIdentityShortcuts: () => actions.push('identity') },
    './lifecycle-service': r.lifecycle, './diagnostics-service': r.diagnostics,
    './ipc': { registerConfigIpc: () => actions.push('register') },
  };
  runInNewContext(readFileSync(filename, 'utf8'), {
    __dirname: path.dirname(filename), require: name => modules[name] || {},
    process: { argv: ['--autostart', '--page=activity'], env: {}, on() {} },
    console: { error: () => actions.push('unexpected error') },
  }, { filename });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(actions, [['error', r.config.getRecoveryStatus().message, true], ['exit', 1]]);
  assert.match(actions[0][1], /已保留.*重开/);
  r.assertUnchanged();
});

test('a stale backup cannot resurrect previously revoked authorizations', async () => {
  const r = createRuntime();
  r.prepare({ enableAutoServiceStart: true, enableScreenshot: true, enableActivityFeature: true });
  await r.invoke('auth:logout');
  const primary = [...r.files.keys()].find(file => file.endsWith('neko-config.json'));
  r.files.set(primary, '{"truncated-secret": invalid');
  const recovered = createRuntime(r);
  assert.equal(recovered.config.get('authToken'), '');
  assert.equal(recovered.config.get('deviceKey'), '');
  assert.equal(recovered.config.get('enableScreenshot'), false);
  assert.equal(recovered.config.get('enableAutoServiceStart'), false);
  assert.equal(recovered.config.get('enableActivityFeature'), false);
  assert.equal(recovered.config.get('diagnosticsImprovementEnabled'), false);
  assert.doesNotMatch(JSON.stringify(recovered.config.getRecoveryStatus()), /truncated-secret/);
  assert.equal(createRuntime(recovered).config.get('deviceKey'), '');
});

test('an unavailable credential vault leaves a legacy configuration untouched until migration succeeds', () => {
  const primary = path.join('/synthetic', 'neko-config.json');
  const old = JSON.stringify({ deviceKey: 'legacy-device', localTestAccounts: [{ password: 'legacy-password' }] });
  const files = new Map([[primary, old]]);
  const locked = createRuntime({ files, secure: false });
  assert.equal(locked.config.get('deviceKey'), '');
  assert.throws(() => locked.config.set('reportInterval', 12));
  assert.equal(files.get(primary), old);
  const restored = createRuntime({ files });
  assert.equal(restored.config.get('deviceKey'), 'legacy-device');
  assert.equal(restored.config.get('localTestAccounts')[0].password, 'legacy-password');
  assert.doesNotMatch([...files.values()].join(''), /legacy-device|legacy-password/);
});

test('credentials are not exposed by an in-memory logout failure or replayed during this run', async () => {
  const r = createRuntime();
  r.prepare();
  r.fs.writeFileSync = offline;
  const result = await r.invoke('auth:logout');
  assert.equal(result.ok, false);
  assert.equal(r.config.get('deviceKey'), '');
  assert.equal(r.config.get('authToken'), '');
  assert.equal((await r.lifecycle.recordUserExit('tray')).skipped, true);
});

test('lowering consent does not leave a polling timer running', async () => {
  const r = createRuntime();
  r.diagnostics.initialize();
  assert.equal(r.timers.size, 0);
  r.prepare();
  r.api.uploadDiagnosticReport = offline;
  await r.diagnostics.capture(trigger);
  await r.diagnostics.flush();
  assert.equal(r.timers.size, 1);
  await r.invoke('config:set', 'diagnosticsImprovementEnabled', false);
  assert.equal(r.timers.size, 0);
});

test('an inaccessible diagnostics directory cannot prevent application startup', () => {
  const r = createRuntime();
  r.fs.mkdirSync = offline;
  assert.doesNotThrow(() => r.diagnostics.initialize());
});

test('same-user token refresh cannot leak an old authentication token through a delayed probe', async () => {
  const r = createRuntime();
  r.prepare({ deviceKey: '', authRefreshToken: 'refresh-A' });
  const delayed = Promise.withResolvers();
  r.api.getDiagnosticsCapabilities = () => delayed.promise;
  await r.diagnostics.capture(trigger);
  const pending = r.diagnostics.flush();
  r.api.authGetMe = async () => { throw Object.assign(new Error('expired'), { trustedJson: true, code: 'AUTH_TOKEN_EXPIRED' }); };
  r.api.authRefresh = async () => ({ success: true, token: 'rotated', user: { id: 'A' } });
  await r.invoke('auth:me');
  delayed.resolve(supported);
  await pending;
  assert.equal(r.calls('upload').length, 0);
  await r.diagnostics.flush();
  assert.equal(r.calls('upload')[0][1], 'rotated');
});

test('diagnostic queue filenames are never derived from unchecked persisted paths', async () => {
  const file = path.join('/synthetic', 'neko-config.json');
  const files = new Map([[file, JSON.stringify({
    diagnosticsImprovementEnabled: true, diagnosticsConsentPolicyVersion: 1,
    _queueScopes: { diagnostics: '../other' },
  })]]);
  const r = createRuntime({ files });
  await r.diagnostics.capture(trigger);
  const packet = [...r.files.keys()].find(value => value.endsWith('.queued'));
  assert.equal(path.dirname(packet), path.join('/synthetic', 'diagnostics-queue'));
});

test('a remote success received after logout during Activity sync must not trigger automatic pairing', async () => {
  const r = createRuntime();
  r.prepare();
  const started = Promise.withResolvers(), ready = Promise.withResolvers();
  r.api.authLogin = async () => ({ success: true, token: 'rotated', user: { id: 'A' } });
  r.activityAgent.isEnabled = () => true;
  r.activityAgent.ensureRunning = () => { started.resolve(); return ready.promise; };
  r.activityAgent.getStatus = async () => { r.trace.push(['activity-status']); return {}; };
  r.activityAgent.provision = async () => r.trace.push(['provision']);
  const login = r.invoke('auth:login', { username: 'alice', password: 'synthetic' });
  await started.promise;
  assert.equal((await r.invoke('auth:logout')).ok, true);
  ready.resolve({ ok: true });
  assert.equal((await login).ok, false);
  assert.equal(r.calls('activity-status').length + r.calls('provision').length, 0);
  assert.equal(r.config.get('authToken'), '');
});

test('interrupted recovery never installs a stale session as the next primary', () => {
  const primary = path.join('/synthetic', 'neko-config.json');
  const original = '{"truncated":';
  const backup = JSON.stringify({ deviceKey: 'revoked-key', enableAutoServiceStart: true,
    enableScreenshot: true, localTestAccounts: [{ password: 'unmigrated' }] });
  const files = new Map([[primary, original], [primary + '.bak', backup]]);
  const locked = createRuntime({ files, secure: false });
  assert.equal(locked.config.get('deviceKey'), '');
  assert.equal(files.get(primary), original);
  assert.equal(files.get(primary + '.bak'), backup);
  const restored = createRuntime({ files });
  assert.equal(restored.config.get('deviceKey'), '');
  assert.equal(restored.config.get('enableAutoServiceStart'), false);
  assert.equal(restored.config.get('enableScreenshot'), false);
  assert.equal(createRuntime({ files }).config.get('deviceKey'), '');
});

test('profile reads coalesce in one generation without joining a previous login using the same token', async () => {
  const r = createRuntime();
  r.prepare({ authRefreshToken: 'one-use' });
  const inFlight = Promise.withResolvers(), started = Promise.withResolvers();
  let refreshes = 0;
  r.api.authGetMe = async () => {
    throw Object.assign(new Error('expired'), { trustedJson: true, code: 'AUTH_TOKEN_EXPIRED' });
  };
  r.api.authRefresh = async () => {
    if (++refreshes === 1) {
      started.resolve();
      return inFlight.promise;
    }
    return { success: true, accessToken: 'new-user', refreshToken: 'new-rotation', user: { id: 'B' } };
  };
  const old = Promise.all([r.invoke('auth:me'), r.invoke('auth:me')]);
  await started.promise;
  await r.invoke('auth:logout');
  r.prepare({ authRefreshToken: 'one-use', authUser: { id: 'B' } });
  const fresh = await r.invoke('auth:me');
  inFlight.resolve({ success: true, accessToken: 'stale', user: { id: 'A' } });
  assert.equal(refreshes, 2);
  assert.ok((await old).every(result => result.ok === false));
  assert.equal(fresh.data.user.id, 'B');
  assert.equal(r.config.get('authRefreshToken'), 'new-rotation');
});

test('only explicit logout can remove an unavailable device credential during a redacted preference write', async () => {
  const original = createRuntime();
  original.prepare({ authRefreshToken: 'refresh-A', updateSources: [{ id: 'private', token: 'source-key' }] });
  const locked = createRuntime({ files: original.files, secure: false });
  const saved = await locked.invoke('config:setMany', { deviceKey: '', updateSources: [], reportInterval: 17 });
  assert.equal(saved.ok, true);
  const intact = createRuntime(locked);
  assert.equal(intact.config.get('reportInterval'), 17);
  assert.equal(intact.config.get('deviceKey'), 'device-A');
  assert.equal(intact.config.get('updateSources')[0].token, 'source-key');
  assert.equal((await locked.invoke('config:set', 'serverUrlProd', destination)).ok, false);
  assert.notEqual(locked.config.getServerUrl(), destination);
  assert.equal((await locked.invoke('auth:logout')).ok, true);
  const afterLogout = createRuntime(locked);
  assert.equal(afterLogout.config.get('deviceKey'), '');
  assert.equal(afterLogout.config.get('authRefreshToken'), '');
  assert.equal(afterLogout.config.get('updateSources')[0].token, 'source-key');
});

test('an agent unable to save its installation identity cannot enroll or revoke another device', async () => {
  const { ActivityAgentController } = require('../../src/main/activity-agent-controller');
  const r = createRuntime();
  r.prepare({ authUser: { id: 42 }, enableExperimentalFeatures: true, enableActivityFeature: true, activityDeviceId: 77 });
  r.fs.writeFileSync = offline;
  const agent = new ActivityAgentController({
    app: { getAppPath: () => '/synthetic', isPackaged: true },
    configStore: r.config, logger: { warn() {} },
  });
  const requests = [];
  agent.getAgentPath = () => null;
  agent.activityRequest = async (...args) => requests.push(args);
  agent.command = async (...args) => requests.push(args);
  assert.equal(agent.isEnabled(), false);
  assert.equal(agent.provisionIdentity(), null);
  assert.equal((await agent.provision()).ok, false);
  assert.equal((await agent.revoke('logout')).ok, false);
  assert.equal((await agent.getStatus()).effectiveSettings.enabled, false);
  assert.deepEqual(requests, []);
  assert.equal(r.config.get('activityDeviceId'), 77);
});

test('an active snapshot publisher must stop if a stricter rule cannot be saved or synchronized', async () => {
  for (const failWrite of [true, false]) {
    const r = createRuntime();
    r.prepare({ enableActivityFeature: true, enableActivitySnapshots: true, enableActivityPublishing: true });
    if (failWrite) r.fs.writeFileSync = offline;
    r.activityAgent.isEnabled = () => true;
    r.activityAgent.syncProfile = offline;
    const result = await r.invoke('config:setMany', { enableIncognito: true, blurAllScreenshots: true });
    assert.equal(result.ok, false);
    assert.equal(r.calls('revoke').length, 1);
    if (!failWrite) assert.equal(r.config.get('enableActivitySnapshots'), false);
  }
});

test('agent construction waits for Electron readiness before reading or migrating credentials', async () => {
  const { ActivityAgentController } = require('../../src/main/activity-agent-controller');
  class NoExecutable extends ActivityAgentController {
    getAgentPath() { return null; }
  }
  const ready = Promise.withResolvers();
  const app = { isReady: () => false, whenReady: () => ready.promise };
  const primary = path.join('/synthetic', 'neko-config.json');
  const raw = JSON.stringify({ deviceKey: 'synthetic-legacy' });
  const files = new Map([[primary, raw]]);
  const { config } = createRuntime({ files });
  const agent = new NoExecutable({ app, configStore: config });
  assert.equal(agent.isEnabled(), false);
  assert.equal(agent.provisionIdentity(), null);
  assert.equal(files.get(primary), raw);
  ready.resolve();
  await new Promise(resolve => setImmediate(resolve));
  const reread = createRuntime({ files });
  assert.equal(reread.config.get('deviceKey'), 'synthetic-legacy');
  assert.match(agent.activityInstallationId, /^[a-f0-9-]{36}$/);
  assert.equal(reread.config.get('activityInstallationId'), agent.activityInstallationId);
  assert.doesNotMatch(files.get(primary), /synthetic-legacy/);
});

test('a disabled status without a confirmed native shutdown cannot suppress the privacy fallback', async () => {
  const r = createRuntime();
  r.prepare({ enableActivityFeature: true, enableActivitySnapshots: true });
  const calls = [];
  Object.assign(r.activityAgent, {
    isEnabled: () => true,
    syncProfile: async () => ({ ok: false }),
    revoke: async () => ({ state: 'disabled' }),
    releaseForAppExit: async ({ exitAll }) => { calls.push(exitAll); return { ok: true, skipped: true }; },
    shutdownForUpdateSync: () => { calls.push('offline'); return { ok: true }; },
  });
  const result = await r.invoke('config:set', 'privacyRules', ['Notes.exe']);
  assert.equal(result.ok, false);
  assert.deepEqual(calls, [true, 'offline']);
  assert.equal(r.config.get('enableActivitySnapshots'), false);
});
