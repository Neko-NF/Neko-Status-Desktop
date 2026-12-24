'use strict';

// This is the entry point of the disposable comparison ASAR. All guards
// precede the original main module, including its destructured imports.
const { app, desktopCapturer, Notification, shell } = require('electron');
const { check, workload, folder, prepareProfile, isolateInputs, localFetch, allowAsset, allowedSampler } = require('./policy.cjs');

function start() {
  const env = process.env;
  check(process.platform === 'win32' && process.arch === 'x64' && app.isPackaged && env.NEKO_BASELINE_HOSTED === '1');
  check(!env.NEKO_USER_DATA_DIR && !env.NEKO_DEV_RUNTIME_EXE && !env.NODE_OPTIONS &&
    !process.argv.some(arg => /^--(?:autostart|page|inspect|remote-debugging)/i.test(arg)));
  const settings = workload(env.NEKO_BASELINE_ORIGIN, env.NEKO_BASELINE_MODE);
  const root = folder(env, process.cwd(), process.argv, app.commandLine);
  app.setName('Neko Status');
  app.setAppUserModelId('com.koirin.neko-status');
  const profile = prepareProfile(root, settings, app);
  if (!profile) return;
  env.NEKO_USER_DATA_DIR = profile;
  globalThis.fetch = localFetch(settings, globalThis.fetch);

  // The original renderer loads GitHub metadata even with updates off.
  // Keep it local, deny new windows and reject screen/permission requests.
  const guarded = new WeakSet();
  function protect(session) {
    if (guarded.has(session)) return;
    try {
      const base = app.getAppPath();
      session.webRequest.onBeforeRequest((request, callback) => {
        callback({ cancel: !allowAsset(request.url, base) });
      });
      session.setPermissionRequestHandler((_contents, _permission, reply) => reply(false));
      session.setPermissionCheckHandler(() => false);
      guarded.add(session);
    } catch { app.exit(78); }
  }
  app.on('session-created', protect);
  app.on('web-contents-created', (_event, contents) => {
    protect(contents.session);
    contents.setWindowOpenHandler(() => ({ action: 'deny' }));
    contents.on('will-navigate', event => event.preventDefault());
  });
  // Startup permission diagnostics query the desktop even without a key.
  desktopCapturer.getSources = async () => [];
  Notification.isSupported = () => false;
  const forbidden = () => { throw new Error('Unavailable during comparison'); };
  shell.openExternal = shell.openPath = shell.writeShortcutLink = app.setLoginItemSettings = forbidden;
  app.getLoginItemSettings = () => ({ openAtLogin: false });
  // The original uses execSync for registry access, and invokes net
  // session to detect administrators. Leave the hardware samplers intact.
  const children = require('node:child_process');
  const run = children.execFileSync;
  const sample = children.execFile;
  children.exec = children.execSync = children.spawn = children.spawnSync = forbidden;
  children.execFile = (exe, args, options, done) => {
    if (!allowedSampler(exe, args, options)) return forbidden();
    return sample(exe, args, options, done);
  };
  children.execFileSync = (exe, args, options) => {
    if (exe !== 'powershell' || args?.length !== 4 || options?.shell ||
        args.join(' ') !== '-NoProfile -NonInteractive -Command Get-Process -Id $PID | Out-Null') {
      return forbidden();
    }
    return run(exe, args, options);
  };
  const os = require('node:os');
  os.homedir = () => root;
  os.hostname = () => 'Fixture';
  isolateInputs({ root, store: require('./config-store'), api: require('./api-service'),
    system: require('./system-utils'), identity: require('./windows-app-identity') });
  // These use WebSocket or a named pipe rather than fetch. Keep the
  // original disabled modules loaded, including their startup cost.
  const stream = require('./stream-service');
  stream.testObsWebSocket = stream.applyStreamConfigToObs = stream.exportObsServiceConfig = forbidden;
  const agent = require('./activity-agent-controller').ActivityAgentController.prototype;
  agent.isEnabled = () => false;
  agent.connect = forbidden;
  require('./main.js');
}

try { start(); } catch { app.exit(78); }
