import {
  app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, nativeTheme, powerMonitor,
  safeStorage, screen, session, shell, Tray, type IpcMainEvent, type IpcMainInvokeEvent, type Rectangle,
} from 'electron';
import { mkdirSync, writeSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { place, type PackageCheck, type Place } from '../shared/view';
import { Fault } from '../shared/validate';
import { Engine, type TrayStatus } from './engine';
import { deviceIdentity, Sampler, system, viewport } from './platform';
import { Protocol } from './protocol';
import { Store, availableVault } from './store';
import { loginItem } from './startup';
import { comparePackage, electronCatalog, packageRoute, releaseDestination, Updater } from './update';
import { windows, type Win } from './windows';
import silhouettes from '../assets/tray.json';

const isolated = process.env.NEKO_NEXT_HOME;
if (isolated !== undefined && !isAbsolute(isolated)) throw new Error('NEKO_NEXT_HOME requires an absolute directory');
const base = app.getPath('appData');
// Development windows have developer tools and can run unreviewed code. Never
// open the installed application's profile or Chromium session from a checkout.
const folder = isolated ?? join(base, app.isPackaged ? 'Neko Next Electron' : 'Neko Next Electron Dev');
const cache = join(folder, 'runtime');
mkdirSync(cache, { recursive: true, mode: 0o700 });
app.setPath('userData', cache);
app.setPath('sessionData', cache);
app.setName('Neko Next');
app.setAppUserModelId('com.koirin.neko.next.electron');
app.commandLine.appendSwitch('disable-background-networking');
app.commandLine.appendSwitch('disable-component-update');
const index = pathToFileURL(join(__dirname, 'web', 'index.html')).href;
const partition = 'neko-memory'; // never persist browser inputs
const icon = join(__dirname, process.platform === 'win32' ? 'icon.ico' : 'icon.png');
const background = '--background';

let main: BrowserWindow | undefined, tray: Tray | undefined;
let engine: Engine, win: Win | undefined;
let task: NodeJS.Timeout | undefined, grace: NodeJS.Timeout | undefined;
let lastBounds: Rectangle | undefined, restore: Place | undefined;
let closing = false, asleep = false, ready = false, requested = false, visible = false;
let pairWindow = false, locked = false;
let trayText = '';
let traySharing = false;
// Only finite, localized status labels from trayLine. Never include
// timestamps, user text or addresses. Menu callbacks read the live engine.
const trayMenus = new Map<string,Menu>();
let checkingPackage: AbortController | undefined;
function cancelPackage() {
  const pending = checkingPackage;
  checkingPackage = undefined;
  pending?.abort();
}

// The eyes and the amber disc mean that a grant exists. Waiting for a
// server still counts. A successful report is a separate, textual signal.
function trayPicture(sharing: boolean) {
  const frames = sharing ? silhouettes.awake : silhouettes.resting;
  const image = nativeImage.createEmpty();
  for (const [width, png] of Object.entries(frames)) {
    image.addRepresentation({ scaleFactor: Number(width) / 16, buffer: Buffer.from(png,'base64') });
  }
  if (image.isEmpty()) throw new Fault('unavailable');
  return image;
}
let pictures: { resting: Electron.NativeImage; awake: Electron.NativeImage } | undefined;

// A research-only build uses a parent-owned pipe. There are no paths, device
// names or sample values in this instrumentation. Omitted from normal builds.
function mark(tag: 'S' | 's' | 'V' | 'H' | 'Q') {
  if (NEKO_BENCH) {
    const fd = Number(process.env.NEKO_BENCH_FD);
    if (Number.isInteger(fd) && fd >= 3 && fd <= 1024) {
      try { writeSync(fd, tag); } catch { /* missing observer */ }
    }
  }
}

function discardTray() {
  const lost = tray;
  tray = undefined;
  trayText = '';
  trayMenus.clear();
  pictures = undefined;
  traySharing = false;
  try { lost?.destroy(); } catch { /* the shell can already be gone */ }
}

function quit() {
  cancelPackage();
  closing = true;
  clearTimeout(grace);
  clearTimeout(task);
  discardTray();
  try { win?.release(); } catch { /* process exit releases the native handle */ }
  mark('Q');
  app.quit();
}

function hide() {
  const window = main;
  if (!window || closing) return;
  // The hide command has already revoked this generation. Reject late IPC
  // immediately, including the interval before the native visibility event.
  pairWindow = false;
  if (!tray) {
    // An unmapped or headless desktop can ignore a minimize request. Do
    // not pretend that a still-visible view has become non-interactive.
    publishVisibility();
    try { window.minimize(); } finally {
      if (!window.isDestroyed() && window.isVisible() && !window.isMinimized()) {
        pairWindow = true;
        publishVisibility();
      }
    }
    return;
  }
  if (!window.isVisible()) return;
  window.hide();
  visible = false;
  mark('H');
  clearTimeout(grace);
  if (!NEKO_KEEP_WINDOW) {
    grace = setTimeout(() => {
      if (main === window && !window.isVisible() && !window.isDestroyed()) window.destroy();
    }, 20000);
  }
}

function canPair() {
  return pairWindow && !closing && !asleep && !locked && !!main && !main.isDestroyed() &&
    main.isVisible() && !main.isMinimized() && !main.webContents.isDestroyed() &&
    !main.webContents.isCrashed() && !main.webContents.isLoadingMainFrame() &&
    !win?.locked() && powerMonitor.getSystemIdleState(300) !== 'locked';
}

function publishVisibility() {
  if (!pairWindow || asleep || locked) cancelPackage();
  if (!closing && main && !main.isDestroyed() && !main.webContents.isDestroyed() && !main.webContents.isCrashed()) {
    main.webContents.send('neko:visibility', pairWindow && !asleep && !locked);
  }
}

function fit() {
  const display = lastBounds ? screen.getDisplayMatching(lastBounds) : screen.getPrimaryDisplay();
  return viewport(display.workArea, lastBounds);
}

function show() {
  requested = true;
  if (!ready || closing) return;
  clearTimeout(grace);
  if (main) {
    if (main.isMinimized()) main.restore();
    if (!main.isVisible()) {
      main.setBounds(fit());
      main.show();
      if (!main.webContents.isLoadingMainFrame()) main.webContents.send('neko:state', engine.snapshot());
    }
    main.focus();
    return;
  }

  const bounds = fit();
  const window = new BrowserWindow({
    title: 'Neko Next', icon, show: false, ...bounds,
    minWidth: Math.min(360, bounds.width), minHeight: Math.min(440, bounds.height),
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#191d26' : '#fbfbfd', autoHideMenuBar: true,
    webPreferences: {
      preload: join(__dirname, 'preload.cjs'), partition,
      sandbox: true, contextIsolation: true, nodeIntegration: false,
      webSecurity: true, devTools: !app.isPackaged, spellcheck: false,
      navigateOnDragDrop: false, backgroundThrottling: true,
    },
  });
  main = window;
  window.removeMenu();
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', event => event.preventDefault());
  window.webContents.on('will-attach-webview', event => event.preventDefault());
  window.webContents.on('did-start-navigation', details => {
    if (main === window && pairWindow && details.isMainFrame && !details.isSameDocument) {
      engine.dismissWindow();
    }
  });
  window.webContents.on('render-process-gone', () => {
    if (closing || main !== window) return;
    pairWindow = false;
    void engine.request({ kind: 'pause' });
    window.destroy();
    if (!tray) quit();
  });
  const rememberBounds = () => {
    if (!window.isMinimized() && !window.isMaximized() && !window.isFullScreen()) lastBounds = window.getNormalBounds();
  };
  // Page Visibility alone may continue to say visible for an unmapped
  // window. Never keep a credential draft just because the compositor did.
  function availability(open: boolean) {
    if (closing || main !== window || window.isDestroyed()) return;
    const revoke = !open && pairWindow;
    pairWindow = open;
    if (revoke) engine.dismissWindow();
    publishVisibility();
  }
  window.on('hide', () => availability(false));
  window.on('minimize', () => availability(false));
  window.on('show', () => availability(true));
  window.on('restore', () => availability(true));
  window.on('move', rememberBounds);
  window.on('resize', rememberBounds);
  // Windows has committed the session end. Do not veto logoff, hide to the
  // tray or send a user-initiated lifecycle request during system shutdown.
  window.on('session-end', () => {
    if (main === window && !closing) {
      pairWindow = false;
      void engine.shutdown();
    }
  });
  window.on('close', event => {
    if (!closing) {
      event.preventDefault();
      if (!tray) void engine.shutdown('window_close');
      else void engine.request({ kind: 'hide' });
    }
  });
  window.on('closed', () => {
    if (main !== window) return;
    main = undefined;
    visible = false;
    if (pairWindow && !closing) engine.dismissWindow();
    pairWindow = false;
  });
  window.once('ready-to-show', () => { if (main === window && !closing) window.show(); });
  void window.loadURL(index).catch(() => {
    if (window.isDestroyed() || closing) return;
    void engine.request({ kind: 'pause' });
    window.destroy();
    dialog.showErrorBox('无法打开 Neko', '本次分享已停止。请完整解压程序后再试。');
    if (!tray) quit();
  });
}

function reflect({line,sharing}: TrayStatus) {
  if (!tray) return true;
  try {
    if (tray.isDestroyed() || !pictures) return false;
    if (trayText === line && traySharing === sharing) return true;
  } catch { return false; }
  let complete = true;
  if (traySharing !== sharing) {
    try {
      tray.setImage(sharing ? pictures.awake : pictures.resting);
      traySharing = sharing;
    } catch { complete = false; }
  }
  try { tray.setToolTip('Neko · ' + line); } catch { complete = false; }
  try {
    const key = (sharing ? '1' : '0') + line;
    let menu = trayMenus.get(key);
    if (!menu) {
      menu = Menu.buildFromTemplate([
        { label: line, enabled: false },
        { label: '打开 Neko', click: show },
        ...(sharing ? [{ label: '暂停分享', click: () => { void engine.request({ kind: 'pause' }); } }] : []),
        { type: 'separator' },
        { label: '退出 Neko', click: () => { void engine.shutdown('tray'); } },
      ]);
      trayMenus.set(key,menu);
    }
    tray.setContextMenu(menu);
  } catch { complete = false; }
  trayText = complete ? line : '';
  return complete;
}

function schedule() {
  clearTimeout(task);
  if (closing || asleep) return;
  const delay = engine.delay();
  if (Number.isFinite(delay)) task = setTimeout(() => { engine.tick(); schedule(); }, delay);
}

function notify(state: TrayStatus) {
  try {
    if (!reflect(state)) {
      discardTray();
      if (!main || main.isDestroyed() || (!main.isVisible() && !main.isMinimized())) {
        // With no reachable stop control, pause before another dispatch.
        if (state.sharing) void engine.request({ kind: 'pause' });
        queueMicrotask(() => {
          try { show(); } catch { void engine.shutdown(); }
        });
        return;
      }
    }
    if (main && !main.isDestroyed() && main.isVisible() && !main.isMinimized() &&
        !main.webContents.isDestroyed() && !main.webContents.isCrashed() && !main.webContents.isLoadingMainFrame()) {
      try { main.webContents.send('neko:state', engine.snapshot()); } catch { /* renderer teardown has its own pause handler */ }
    }
  } finally { schedule(); }
}

function trusted(event: IpcMainEvent | IpcMainInvokeEvent) {
  const frame = event.senderFrame;
  return !!main && !!frame && event.sender === main.webContents &&
    frame === main.webContents.mainFrame && frame.url === index;
}

function bind() {
  const browser = session.fromPartition(partition, { cache: false });
  browser.setPermissionRequestHandler((_source, _name, accept) => accept(false));
  browser.setPermissionCheckHandler(() => false);
  browser.on('will-download', event => event.preventDefault());
  browser.webRequest.onBeforeRequest((request, reply) => {
    const assets = ['index.html', 'app.js', 'app.css'];
    reply({ cancel: !assets.some(file => request.url === new URL(file, index).href) });
  });
  ipcMain.handle('neko:request', (event, value: unknown) => {
    if (!trusted(event)) throw new Fault('denied');
    return engine.request(value);
  });
  ipcMain.handle('neko:resume', event => trusted(event) ? restore : undefined);
  // No URL, file name, executable arguments or digest are accepted from a
  // renderer. The user chooses a local file in the system dialog.
  const interactive = (event: IpcMainInvokeEvent) => !isolated && !!win && trusted(event) &&
    !!main?.isFocused() && canPair();
  ipcMain.handle('neko:releases', async event => {
    try {
      if (!interactive(event)) return false;
      const { update, packageRoute } = engine.snapshot();
      if (packageRoute === 'uncertain') return false;
      const target = releaseDestination(update);
      if (!target) return false;
      await shell.openExternal(target);
      return true;
    } catch { return false; }
  });
  ipcMain.on('neko:cancel-package', event => { if (trusted(event)) cancelPackage(); });
  ipcMain.handle('neko:check-package', async (event): Promise<PackageCheck> => {
    if (checkingPackage) return 'busy';
    const operation = checkingPackage = new AbortController();
    try {
      if (!interactive(event) || !main) return 'cancelled';
      const { update, packageRoute: route } = engine.snapshot();
      if (route === 'uncertain' || update.phase !== 'manual' || !update.version || !update.proof) return 'stale';
      const format = route === 'setup' ? 'exe' : 'zip';
      const selected = await dialog.showOpenDialog(main, {
        title:'选择已下载的 Neko 文件核对 SHA-256', buttonLabel:'核对文件',
        properties:['openFile','dontAddToRecent'], filters:[{name:format === 'exe' ? '安装程序' : '便携包',extensions:[format]}],
      });
      if (selected.canceled || !selected.filePaths[0] || operation.signal.aborted) return 'cancelled';
      if (!trusted(event) || engine.snapshot().update.proof?.digest !== update.proof.digest) return 'stale';
      const signal = AbortSignal.any([operation.signal,AbortSignal.timeout(60_000)]);
      const result = await comparePackage(selected.filePaths[0],format,update.proof,signal);
      if (operation.signal.aborted) return 'cancelled';
      const next = engine.snapshot().update;
      if (!trusted(event) || next.phase !== 'manual' || next.version !== update.version ||
          next.proof?.digest !== update.proof.digest) return 'stale';
      return signal.aborted ? 'unreadable' : result;
    } catch { return 'unreadable'; }
    finally { if (checkingPackage === operation) checkingPackage = undefined; }
  });
  ipcMain.on('neko:place', (event, value: unknown) => { if (trusted(event)) restore = place(value); });
  ipcMain.on('neko:visible', event => {
    if (trusted(event) && !visible) { visible = true; mark('V'); }
  });
}

function start() {
  let startup: ReturnType<typeof loginItem> | undefined;
  if (process.platform === 'win32') {
    try {
      const ffi = app.isPackaged ? require(join(process.resourcesPath, 'koffi', 'index.cjs')) : require('koffi');
      win = windows(ffi);
      if (!win.claim()) {
        dialog.showErrorBox('Neko 已在运行', '请从系统托盘打开已运行的版本，或先彻底退出它。');
        app.quit();
        return;
      }
      if (app.isPackaged && !isolated) {
        try { startup = loginItem(ffi); } catch { /* login settings remain unavailable */ }
      }
    } catch {
      // Local readings still work. Never silently skip the old-agent check.
      win = undefined;
    }
  }
  bind();
  const vault = win ? availableVault(safeStorage) : null;
  const previous = () => win ? win.previous() : process.platform === 'win32' ? 'unknown' as const : 'clear' as const;
  const power = () => win?.power() ?? { ac: null, battery: null };
  const identity = isolated ? deviceIdentity({
    name: 'Fixture', os: process.platform, arch: process.arch, cores: 8, bytes: 17179869184,
  }) : deviceIdentity();
  const legacy = isolated || !app.isPackaged ? [join(folder, 'legacy', 'neko-config.json')]
    : ['neko-status-desktop', 'NekoStatus', 'Neko Status', 'neko_status'].map(name => join(base, name, 'neko-config.json'));
  const sampler = new Sampler(system(power));
  const route = app.isPackaged ? packageRoute(process.execPath,process.env.LOCALAPPDATA) : 'development';
  const updater = new Updater(folder, !!win && !isolated && route !== 'uncertain', state => engine.update(state),
    electronCatalog(route));
  engine = new Engine({
    now: Date.now, elapsed: () => performance.now(), random: Math.random,
    windows: !!win, canSave: !!vault, canPair, device: identity.device, packageRoute:route,
    sessionMonitorUnavailable: process.platform === 'win32' && !win,
    isolated: !!isolated,
    trayUnavailable: () => !tray,
    sample(at) {
      const point = sampler.sample(at);
      mark(point.cpu != null && point.used != null ? 'S' : 's');
      return point;
    },
    power: () => ({ ...power(), away: asleep || locked ||
      powerMonitor.getSystemIdleState(300) === 'locked' || powerMonitor.getSystemIdleTime() >= 300 }),
    previous, getStartup: () => startup?.read() ?? 'unavailable',
    setStartup(enabled) {
      if (!startup) throw new Fault('unavailable');
      return startup.set(enabled);
    },
    source: {
      locked: () => !!isolated || !win || asleep || locked || win.locked() || powerMonitor.getSystemIdleState(300) === 'locked',
      foreground: (scope, first) => win?.foreground(scope, first) ?? null,
      async thumbnail(signal) {
        signal.throwIfAborted();
        if (!win) throw new Fault('unavailable');
        return win.thumbnail();
      },
    },
    store: new Store(folder, legacy, vault), api: new Protocol(identity, 8000, !!isolated), updater,
    notify, hide, quit,
  });
  try {
    pictures = { resting: trayPicture(false), awake: trayPicture(true) };
    tray = new Tray(pictures.resting);
    tray.on('click', show);
    tray.on('double-click', show);
    if (!reflect(engine.trayStatus())) discardTray();
  } catch { discardTray(); }

  powerMonitor.on('lock-screen', () => { locked = true; engine.interruptCapture(); publishVisibility(); });
  powerMonitor.on('unlock-screen', () => { locked = false; publishVisibility(); });
  powerMonitor.on('suspend', () => {
    asleep = true;
    clearTimeout(task);
    engine.interruptCapture();
    publishVisibility();
  });
  powerMonitor.on('resume', () => { asleep = false; engine.tick(); schedule(); publishVisibility(); });
  powerMonitor.on('shutdown', () => { void engine.shutdown(); });
  app.on('before-quit', event => {
    if (!closing) { event.preventDefault(); void engine.shutdown(); }
  });
  app.on('window-all-closed', () => { /* Tray owns the process. */ });
  app.on('activate', show);
  ready = true;
  engine.tick();
  schedule();
  if (requested || !process.argv.includes(background) || !tray) show();
}

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', show);
  void app.whenReady().then(start).catch(() => {
    dialog.showErrorBox('启动失败', '请检查程序文件和本机设置目录的权限。');
    quit();
  });
}
