'use strict';

// Copied into the temporary Windows comparison build only. Nothing below
// reads the desktop, the host profile, a credential store or a public URL.
const fs = require('node:fs');
const path = require('node:path');
const { fileURLToPath } = require('node:url');
const { createHash } = require('node:crypto');

const KEY = 'neko-test-only';
const FINGERPRINT = 'f'.repeat(64);
const PING = '/api/v1/auth/ping';
const REPORT = '/api/v2/status/report';
const META = '/api/device/meta';
const EXIT = '/api/v2/status/lifecycle';

function check(ok) {
  if (!ok) throw new Error('Baseline isolation check failed');
}

function workload(origin, mode) {
  // Compare the original bytes. A URL parser would accept aliases,
  // credentials, alternative IPv4 notation and normalized paths.
  check(typeof origin === 'string' && /^http:\/\/127\.0\.0\.1:[1-9]\d{3,4}$/.test(origin));
  const port = Number(origin.slice(origin.lastIndexOf(':') + 1));
  check(port >= 1024 && port <= 65535 && (mode === 'default' || mode === 'common'));
  return { origin, common: mode === 'common' };
}

function config({ origin, common }) {
  return {
    serverMode: 'local', serverConfigured: true, serverUrlLocal: origin, serverUrlProd: origin,
    authPromptDismissed: true, closeAction: 'minimize', enableAutoStart: false,
    enableAutoServiceStart: common, deviceKey: common ? KEY : '', reportInterval: 10,
    autoCheckUpdate: false, autoDownload: false, pendingInstall: null,
    enableExperimentalFeatures: false, enableActivityFeature: false, enableActivityAutoStart: false,
    enableActivityBackground: false, enableActivityPublishing: false, enableActivitySnapshots: false,
    enableScreenshot: false, diagnosticsImprovementEnabled: false, enableNotification: false,
    doNotDisturb: true,
  };
}

function folder(env, cwd, argv, commandLine) {
  const root = env.NEKO_NEXT_HOME;
  check(root && path.isAbsolute(root) && /^neko-hosted-[\w.-]+$/.test(path.basename(root)));
  check(path.sep !== '\\' || /^[a-z]:\\/i.test(root));
  const runtime = path.join(root, 'runtime');
  // Chromium may consume a switch before process.argv is exposed. Its
  // effective value must match even when there is no raw spelling left.
  const args = argv.filter(arg => /^(?:--?|\/)user-data-dir(?:=|$)/i.test(arg));
  check(commandLine.getSwitchValue('user-data-dir') === runtime && args.length <= 1 &&
    args.every(arg => arg === '--user-data-dir=' + runtime));
  // A Windows runner's TEMP may use an 8.3 alias for an ancestor.
  // Compare real children against the canonical root, rejecting redirected
  // roots and children while accepting that ancestor spelling.
  check(fs.lstatSync(root).isDirectory());
  const canonicalRoot = fs.realpathSync.native(root);
  function localDirectory(dir, expected) {
    const canonical = path.join(canonicalRoot, path.relative(root, expected));
    check(dir && path.isAbsolute(dir) && path.relative(expected, dir) === '' &&
      fs.lstatSync(dir).isDirectory() && path.relative(canonical, fs.realpathSync.native(dir)) === '');
  }
  localDirectory(cwd, root);
  localDirectory(env.TEMP, path.join(root, 'TEMP'));
  localDirectory(env.TMP, env.TEMP);
  // Electron 40 needs the hosted account's native shell mapping during
  // bootstrap. Do not stat those paths or expose them to legacy imports.
  for (const name of ['USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'HOMEDRIVE', 'HOMEPATH']) check(env[name]);
  if (!fs.existsSync(runtime)) fs.mkdirSync(runtime);
  localDirectory(runtime, runtime);
  for (const name of ['APPDATA', 'LOCALAPPDATA']) {
    const dir = path.join(root, name);
    localDirectory(dir, dir);
    env[name] = dir;
  }
  env.HOME = env.USERPROFILE = root;
  env.HOMEDRIVE = path.parse(root).root.slice(0, -1);
  env.HOMEPATH = root.slice(env.HOMEDRIVE.length);
  return root;
}

// Never initialize an old profile on the second launch. Only Electron's
// instance signal may reach the owner. Reject even a stale test profile.
function prepareProfile(root, settings, app) {
  const profile = path.join(root, 'baseline-profile');
  const other = fs.existsSync(profile);
  if (!other) fs.mkdirSync(profile);
  check(fs.lstatSync(profile).isDirectory());
  app.setPath('appData', path.join(root, 'APPDATA'));
  app.setPath('userData', profile);
  app.setPath('sessionData', path.join(root, 'runtime'));
  if (other) {
    if (app.requestSingleInstanceLock()) {
      app.releaseSingleInstanceLock();
      check(false);
    }
    app.quit();
    return null;
  }
  check(!fs.existsSync(path.join(root, 'baseline.exit')));
  fs.writeFileSync(path.join(profile, 'neko-config.json'), JSON.stringify(config(settings)), { flag: 'wx' });
  return profile;
}

function isolateInputs({ root, store, api, system, identity }) {
  const get = store.get.bind(store);
  store.get = key => key === 'closeAction' && fs.existsSync(path.join(root, 'baseline.exit'))
    ? 'exit' : get(key);
  identity.ensureWindowsAppIdentityShortcuts = () => ({ ok: true, skipped: true });
  // 8334925 clears enableIncognito in mergeDefaults and asks for these
  // values *before* masking. Substitute the readers before status-service
  // imports them. An empty process also prevents icon extraction.
  system.getActiveWindow = async () => ({ title: '', processName: '' });
  system.getMediaInfo = async () => null;
  system.getIdleTimeMs = async () => 0;
  system.captureScreen = async () => null;
  system.listVisibleWindows = system.getWindowsByHandles = async () => [];
  const send = api.reportStatusV2;
  api.reportStatusV2 = payload => send({ ...payload, deviceFingerprint: FINGERPRINT });
}

// SHA-256 of the two literal scripts in 8334925 system-utils.js. Never
// admit the foreground-window, idle-time, media or process-path scripts.
const samplers = new Set([
  '10c10344d65c8a3bc99d34786241322468d0c5d55b69b0985f4405fc231ba00a', // battery
  '458ad21d84844ddbb5f81638beb053ab3f90479147c12deadd4034747372aa68', // adapter
]);
function allowedSampler(exe, args, options) {
  return exe === 'powershell' && Array.isArray(args) && args.length === 6 && !options?.shell &&
    args.slice(0, 5).join(' ') === '-NoProfile -NonInteractive -OutputFormat Text -Command' &&
    typeof args[5] === 'string' && samplers.has(createHash('sha256').update(args[5]).digest('hex'));
}

function allowAsset(url, root) {
  try {
    const parsed = new URL(url);
    if (parsed.protocol === 'data:' || parsed.protocol === 'blob:') return true;
    if (parsed.protocol !== 'file:' || parsed.hostname) return false;
    const relative = path.relative(root, fileURLToPath(parsed));
    return !!relative && !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep);
  } catch { return false; }
}

const uuid = value => typeof value === 'string' && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(value);
const fields = (data, names) => Object.keys(data).sort().join(' ') === names;
function allowedReport(data) {
  return fields(data, 'appName appVersion batteryLevel clientVersion deviceFingerprint deviceKey isCharging packageName runtimeSessionId screenStatus status')
    && data.deviceKey === KEY && data.packageName === '' && ['', '隐身模式'].includes(data.appName)
    && data.appVersion === data.clientVersion && uuid(data.runtimeSessionId)
    && ['online', 'away'].includes(data.status) && data.screenStatus === 'on'
    && Number.isFinite(data.batteryLevel) && typeof data.isCharging === 'boolean';
}

function allowedMeta(data) {
  return fields(data, 'appVersion captureEnabled clientVersion deviceKey reportEnabled')
    && data.appVersion === data.clientVersion && data.deviceKey === KEY
    && data.captureEnabled === false && typeof data.reportEnabled === 'boolean';
}

function allowedExit(data) {
  return fields(data, 'clientVersion eventId eventType occurredAt reason runtimeSessionId source')
    && data.eventType === 'client_exit' && data.reason === 'user_requested'
    && uuid(data.runtimeSessionId) && uuid(data.eventId) && ['tray', 'window_close'].includes(data.source)
    && typeof data.occurredAt === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(data.occurredAt);
}

function localFetch({ origin, common }, dispatch) {
  return async (url, options = {}) => {
    // Rebuild the request. Do not forward arbitrary headers, proxy
    // dispatchers or the old client's default redirect-following policy.
    const method = options.method ?? 'GET';
    const init = { method, signal: options.signal, redirect: 'error' };
    if (method === 'GET' && url === origin + PING && options.body == null) return dispatch(url, init);
    check(common && method === 'POST' && [REPORT, META, EXIT].some(route => url === origin + route));
    const headers = {};
    let body;
    if (url !== origin + META) {
      check(options.headers?.Authorization === 'Bearer ' + KEY);
      headers.Authorization = 'Bearer ' + KEY;
    }
    if (url === origin + REPORT) {
      const form = options.body;
      check(form instanceof FormData && typeof form.get('data') === 'string' && [...form].length === 1);
      const data = JSON.parse(form.get('data'));
      check(allowedReport(data) && data.clientVersion === '1.5.0-beta.3' && data.deviceFingerprint === FINGERPRINT);
      body = new FormData();
      body.append('data', JSON.stringify(data));
    } else {
      headers['Content-Type'] = 'application/json';
      const data = JSON.parse(options.body);
      check(data.clientVersion === '1.5.0-beta.3');
      if (url === origin + META) check(allowedMeta(data));
      else check(allowedExit(data) && data.source === 'window_close');
      body = JSON.stringify(data);
    }
    return dispatch(url, { ...init, headers, body });
  };
}

module.exports = { KEY, FINGERPRINT, PING, REPORT, META, EXIT, check, workload, config, folder,
  prepareProfile, isolateInputs, allowAsset, allowedSampler, allowedReport, allowedMeta, allowedExit, localFetch };
