// No desktop, original main process, public endpoint or user directory.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EventEmitter, once } from 'node:events';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runInNewContext } from 'node:vm';
import { startFixture } from './fixture.mjs';
import { buildConfig, verifySource } from './prepare.mjs';
import policy from './policy.cjs';

const here = fileURLToPath(new URL('.', import.meta.url));
const { KEY, PING, REPORT, META, EXIT, FINGERPRINT, workload, localFetch } = policy;
const origin = 'http://127.0.0.1:40731';
const clientVersion = '1.5.0-beta.3';
const runtimeSessionId = randomUUID();
const auth = { Authorization: 'Bearer ' + KEY };
const sample = { deviceKey: KEY, deviceFingerprint: FINGERPRINT, appName: '', packageName: '',
  runtimeSessionId, status: 'online', screenStatus: 'on', batteryLevel: 100, isCharging: true,
  clientVersion, appVersion: clientVersion };
const meta = { deviceKey: KEY, reportEnabled: true, captureEnabled: false, clientVersion, appVersion: clientVersion };
const event = { clientVersion, runtimeSessionId, eventId: randomUUID(), source: 'window_close',
  eventType: 'client_exit', reason: 'user_requested', occurredAt: new Date().toISOString() };
function report(changes = {}) {
  const form = new FormData();
  form.append('data', JSON.stringify({ ...sample, ...changes }));
  return { method: 'POST', headers: auth, body: form };
}
function post(value) { return { method: 'POST', headers: auth, body: JSON.stringify(value) }; }

function directory(t, mode = 'default') {
  const root = mkdtempSync(join(here, 'neko-hosted-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = { NEKO_NEXT_HOME: root, NEKO_BASELINE_HOSTED: '1', NEKO_BASELINE_ORIGIN: origin, NEKO_BASELINE_MODE: mode,
    USERPROFILE: 'C:\\synthetic-host', APPDATA: 'C:\\synthetic-host\\Roaming', LOCALAPPDATA: 'C:\\synthetic-host\\Local',
    HOMEDRIVE: 'C:', HOMEPATH: '\\synthetic-host', TEMP: join(root, 'TEMP') };
  for (const key of ['TEMP', 'APPDATA', 'LOCALAPPDATA']) mkdirSync(join(root, key));
  env.TMP = env.TEMP;
  return env;
}

function simulate(env, ownsLock = false, options = {}) {
  const root = env.NEKO_NEXT_HOME;
  const runtime = join(root, 'runtime');
  const app = Object.assign(new EventEmitter(), {
    isPackaged: true, setName() {}, setAppUserModelId() {},
    paths: {}, setPath(name, value) { this.paths[name] = value; },
    commandLine: { getSwitchValue(name) { assert.equal(name, 'user-data-dir'); return options.effective ?? runtime; } },
    getAppPath: () => join(root, 'APPDATA'), requestSingleInstanceLock: () => ownsLock,
    releaseSingleInstanceLock() {}, quit() { this.forwarded = true; }, exit(code) { this.failure = code; },
  });
  const electron = { app, Notification: {}, desktopCapturer: {}, shell: {} };
  const dispatched = [];
  const modules = {
    electron, './policy.cjs': policy, './api-service': { reportStatusV2: data => data },
    './config-store': { get: () => 'minimize' }, './system-utils': {}, './windows-app-identity': {},
    './stream-service': {}, './activity-agent-controller': { ActivityAgentController: class {} },
    'node:child_process': { execFileSync: () => true }, 'node:os': {},
  };
  const context = { process: { platform: 'win32', arch: 'x64', argv: options.argv ?? ['--user-data-dir=' + runtime],
    env: { ...env }, cwd: () => options.cwd ?? root },
    fetch: (...args) => dispatched.push(args),
    require(name) {
      if (name.startsWith('./') && name !== './policy.cjs' && !app.beforeLegacy) {
        app.beforeLegacy = { env: { ...context.process.env }, paths: { ...app.paths } };
      }
      if (name === './main.js') { app.mainLoaded = true; return {}; }
      assert.ok(Object.hasOwn(modules, name));
      return modules[name];
    } };
  runInNewContext(readFileSync(join(here, 'entry.cjs'), 'utf8'), context);
  return { app, electron, dispatched, modules, context };
}

test('the packaging plan keeps only the original icons and rejects an unpinned checkout', t => {
  const { NEKO_NEXT_HOME: root } = directory(t);
  for (const dir of ['src', 'assets']) mkdirSync(join(root, dir));
  for (const file of ['package.json', 'package-lock.json', 'src/main.js']) writeFileSync(join(root, file), '{}');
  assert.throws(() => verifySource(root), /isolation check/);
  const input = { directories: { output: 'dist' }, extraResources:
    ['app_icon.ico', 'app_icon.png', 'NekoPresenceAgent.exe'].map(to => ({ to })) };
  const plan = buildConfig(input, root, '40.8.0');
  assert.deepEqual(plan.extraResources.map(f => f.to), ['app_icon.ico', 'app_icon.png']);
  assert.equal(input.extraResources.length, 3);
  assert.equal(plan.extraMetadata.main, 'src/main/entry.cjs');
  assert.equal(plan.npmRebuild, false);
  assert.equal(plan.electronDist, root);
});

test('only a fresh dedicated hosted directory, explicit mode and canonical loopback origin can start', t => {
  for (const url of ['', 'http://127.0.0.1:80', 'http://127.0.0.1:65536', 'http://localhost:8080',
    'http://127.1:8080', 'http://127.0.0.1:3030/', 'http://user@127.0.0.1:3000', 'https://fixture.invalid']) {
    assert.throws(() => workload(url, 'common'));
  }
  assert.throws(() => workload(origin, 'active'));
  const env = directory(t);
  for (const bad of [{ NEKO_BASELINE_HOSTED: '' }, { NEKO_BASELINE_HOSTED: 'true' }, { HOMEPATH: '' },
    { TEMP: here }, { TMP: here }, { NEKO_USER_DATA_DIR: env.TEMP }, { USERPROFILE: '' },
    { NEKO_NEXT_HOME: '' }, { NODE_OPTIONS: 'test' }]) {
    const { app } = simulate({ ...env, ...bad });
    assert.equal(app.failure, 78);
    assert.ok(!app.mainLoaded);
  }
});

test('require the one effective runtime switch before touching any profile or loading old modules', t => {
  const env = directory(t);
  const root = env.NEKO_NEXT_HOME;
  const flag = '--user-data-dir=' + join(root, 'runtime');
  for (const bad of [{ cwd: here }, { effective: '' }, { effective: here }, { effective: env.TEMP },
    { argv: [flag, flag] }, { argv: ['/user-data-dir=' + here, flag] }, { argv: ['--user-data-dir=' + here] },
    { argv: [flag, '--inspect'] }]) {
    const { app } = simulate(env, false, bad);
    assert.equal(app.failure, 78);
    assert.equal(app.beforeLegacy, undefined);
    assert.equal(existsSync(join(root, 'baseline-profile')), false);
  }
  assert.equal(simulate(env, false, { argv: [] }).app.mainLoaded, true);
});

test('native bootstrap shell mapping is replaced before the first legacy import', t => {
  const env = directory(t);
  const root = env.NEKO_NEXT_HOME;
  mkdirSync(join(root, 'runtime'));
  const { app, modules } = simulate(env);
  const scoped = app.beforeLegacy.env;
  assert.equal(scoped.USERPROFILE, root);
  assert.equal(scoped.HOME, root);
  assert.equal(scoped.HOMEDRIVE + scoped.HOMEPATH, root);
  assert.equal(scoped.NEKO_USER_DATA_DIR, join(root, 'baseline-profile'));
  for (const name of ['APPDATA', 'LOCALAPPDATA', 'TEMP']) assert.equal(scoped[name], join(root, name));
  assert.deepEqual(app.beforeLegacy.paths, {
    appData: join(root, 'APPDATA'), userData: join(root, 'baseline-profile'), sessionData: join(root, 'runtime'),
  });
  assert.equal(modules['node:os'].homedir(), root);
  assert.ok(!JSON.stringify(app.beforeLegacy).includes('synthetic-host'));
});

test('first launch owns a new isolated profile, duplicate forwards only and stale data never becomes a new run', t => {
  for (const mode of ['default', 'common']) {
    const env = directory(t, mode);
    const { app, modules, context } = simulate(env);
    assert.equal(app.mainLoaded, true);
    const profile = context.process.env.NEKO_USER_DATA_DIR;
    const file = join(profile, 'neko-config.json');
    const cfg = JSON.parse(readFileSync(file));
    assert.equal(cfg.serverUrlLocal, origin);
    assert.equal(cfg.serverUrlProd, origin);
    assert.equal(cfg.deviceKey, mode === 'common' ? KEY : '');
    assert.equal(cfg.enableAutoServiceStart, mode === 'common');
    assert.equal(cfg.reportInterval, 10);
    for (const key of ['enableScreenshot', 'autoCheckUpdate', 'autoDownload', 'enableNotification', 'enableAutoStart',
      'enableActivityAutoStart', 'enableActivityFeature', 'diagnosticsImprovementEnabled']) assert.equal(cfg[key], false);
    const store = modules['./config-store'];
    assert.equal(store.get('closeAction'), 'minimize');
    writeFileSync(file, 'unreadable-stale-fixture');
    const forward = simulate(env);
    assert.equal(forward.app.forwarded, true);
    assert.ok(!forward.app.mainLoaded);
    const stale = simulate(env, true);
    assert.equal(stale.app.failure, 78);
    assert.ok(!stale.app.mainLoaded);
    assert.equal(readFileSync(file, 'utf8'), 'unreadable-stale-fixture');
    writeFileSync(join(env.NEKO_NEXT_HOME, 'baseline.exit'), '');
    assert.equal(store.get('closeAction'), 'exit');
  }
});

test('before legacy imports, replace private readers and deny desktop, login, shortcut, registry and renderer actions', async t => {
  const env = directory(t);
  const { app, electron, modules } = simulate(env);
  assert.equal(app.mainLoaded, true);
  assert.equal((await electron.desktopCapturer.getSources()).length, 0);
  assert.equal(electron.Notification.isSupported(), false);
  assert.throws(() => app.setLoginItemSettings({}));
  assert.throws(() => electron.shell.openExternal('https://fixture.invalid'));
  assert.throws(() => electron.shell.writeShortcutLink('blocked'));
  assert.throws(() => modules['node:child_process'].execSync('blocked'));
  assert.throws(() => modules['node:child_process'].execFileSync('net', ['session']));
  assert.throws(() => modules['node:child_process'].execFile('powershell',
    ['-NoProfile', '-NonInteractive', '-OutputFormat', 'Text', '-Command', 'Get-Process']), /Unavailable/);
  assert.throws(() => modules['./stream-service'].testObsWebSocket());
  assert.throws(() => modules['./stream-service'].exportObsServiceConfig());
  const agent = new modules['./activity-agent-controller'].ActivityAgentController();
  assert.equal(agent.isEnabled(), false);
  assert.throws(() => agent.connect());
  assert.ok(modules['./windows-app-identity'].ensureWindowsAppIdentityShortcuts().skipped);
  assert.equal(modules['node:os'].hostname(), 'Fixture');
  const system = modules['./system-utils'];
  assert.deepEqual(await system.getActiveWindow(), { title: '', processName: '' });
  assert.equal(await system.getMediaInfo(), null);
  assert.equal(await system.captureScreen(), null);
  assert.equal(modules['./api-service'].reportStatusV2({ deviceFingerprint: 'ignored' }).deviceFingerprint, FINGERPRINT);
  let request;
  app.emit('session-created', {
    webRequest: { onBeforeRequest(callback) { request = callback; } },
    setPermissionRequestHandler() {}, setPermissionCheckHandler() {},
  });
  const asset = pathToFileURL(join(app.getAppPath(), 'asset')).href;
  for (const url of ['https://fixture.invalid', 'ws://fixture.invalid', origin, 'file://fixture.invalid/asset',
    pathToFileURL(join(env.TEMP, 'unrelated')).href, asset]) {
    let cancelled;
    request({ url }, result => { cancelled = result.cancel; });
    assert.equal(cancelled, url !== asset);
  }
});

test('no transport for unapproved origins, methods, keys, personal fields, attachments or redirects', async () => {
  const seen = [];
  const send = localFetch(workload(origin, 'common'), (...args) => seen.push(args));
  const idle = localFetch(workload(origin, 'default'), (...args) => seen.push(args));
  const extra = report();
  extra.body.append('file', 'fixture');
  for (const [url, options] of [
    ['https://api.github.com/repos/fixture', {}], [origin + '/api/auth/login', post({})],
    [origin + '/api/device/validate', {}], [origin + PING + '?extra', {}], [origin + PING, post({})],
    [origin + REPORT, { ...report(), headers: {} }], [origin + REPORT, report({ packageName: 'Fixture.exe' })],
    [origin + REPORT, report({ music: {} })], [origin + REPORT, extra], [origin + REPORT, report({ stray: 'blocked' })],
    [origin + REPORT, report({ deviceFingerprint: 'unknown' })], [origin + META, post({ ...meta, captureEnabled: true })],
    [origin + EXIT, post({ ...event, source: 'other' })],
  ]) await assert.rejects(send(url, options));
  await assert.rejects(idle(origin + REPORT, report()));
  assert.equal(seen.length, 0);
  await idle(origin + PING, { headers: { unknown: 'blocked' }, dispatcher: {}, redirect: 'follow' });
  assert.deepEqual(seen[0], [origin + PING, { method: 'GET', signal: undefined, redirect: 'error' }]);
});

test('the loopback service counts real multipart sends, outage, recovery and one exit without retaining payloads', async t => {
  const service = await startFixture();
  t.after(() => service.close());
  const base = service.origin;
  const send = localFetch(workload(base, 'common'), fetch);
  for (const [route, body] of [[PING, {}], [META, post(meta)], [REPORT, report()]]) {
    assert.equal((await send(base + route, body)).status, 200);
  }
  service.setOffline(true);
  await assert.rejects(send(base + REPORT, report()));
  service.setOffline(false);
  assert.equal((await send(base + REPORT, report())).status, 200);
  const exit = await (await send(base + EXIT, post(event))).json();
  assert.equal(exit.eventId, event.eventId);
  const counts = await (await fetch(base + '/counts')).json();
  assert.deepEqual(counts, { reports: 3, confirmed: 2, images: 0, exits: 1, metricProbes: 1,
    authorizations: 0, metadata: 1, unexpected: 0 });
  const image = report();
  image.body.append('screenshot', 'synthetic');
  assert.equal((await fetch(base + REPORT, image)).status, 400);
  assert.equal(service.counts.unexpected, 1);
  assert.equal(service.counts.images, 1);
});

test('external driver can use one line per command and quit without closing stdin', { timeout: 8000 }, async t => {
  const child = spawn(process.execPath, [join(here, 'fixture.mjs')], { stdio: ['pipe', 'pipe', 'pipe'] });
  t.after(() => { if (child.exitCode === null) child.kill(); });
  const stopped = once(child, 'exit');
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  workload((await lines.next()).value, 'default');
  for (const command of ['counts', 'offline', 'online']) {
    child.stdin.write(command + '\n');
    assert.equal(JSON.parse((await lines.next()).value).unexpected, 0);
  }
  child.stdin.write('quit\n');
  assert.deepEqual(await stopped, [0, null]);
});
