const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const path = require('node:path');
const { createAppShell } = require('../../src/main/app-shell');

function setup(t, isAutoStart = false) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const state = { quitting: false, main: null, tick: (ms) => t.mock.timers.tick(ms) };
  class Window extends EventEmitter {
    webContents = new EventEmitter();
    calls = [];
    visible = false;
    setMenuBarVisibility() {}
    loadFile() {}
    isDestroyed() { return !!this.destroyed; }
    isMinimized() { return !!this.minimized; }
    restore() { this.calls.push('restore'); this.minimized = false; this.emit('restore'); }
    show() { this.calls.push('show'); this.visible = true; this.emit('show'); }
    focus() { this.calls.push('focus'); }
    hide() { this.visible = false; this.emit('hide'); }
    close() {
      let prevented = false;
      this.emit('close', { preventDefault() { prevented = true; } });
      assert.equal(prevented, true, 'close should stay resident in the tray');
    }
  }
  state.shell = createAppShell({
    app: { isPackaged: true, getAppPath: () => __dirname },
    BrowserWindow: Window,
    path,
    fs: { accessSync() { throw new Error('no fixture icon'); } },
    configStore: { get: (key) => key === 'closeAction' ? 'minimize' : undefined },
    isAutoStart,
    getMainWindow: () => state.main,
    setMainWindow: (win) => { state.main = win; },
    getIsQuitting: () => state.quitting,
  });
  return state;
}

test('closing to tray 400 ms after first paint is not undone by the startup timeout', (t) => {
  const s = setup(t);
  s.shell.createWindow();
  s.main.emit('ready-to-show');
  assert.deepEqual(s.main.calls, ['show', 'focus']);
  s.tick(400);
  s.main.close();
  assert.equal(s.main.visible, false);
  s.tick(5000);
  assert.equal(s.main.visible, false);
  assert.deepEqual(s.main.calls, ['show', 'focus']);
  s.shell.showWindow();
  assert.equal(s.main.visible, true);
  assert.deepEqual(s.main.calls, ['show', 'focus', 'show', 'focus']);
});

test('slow first paint reveals at 1800 ms and late readiness cannot steal focus', (t) => {
  const s = setup(t);
  s.shell.createWindow();
  s.tick(1799);
  assert.deepEqual(s.main.calls, []);
  s.tick(1);
  assert.deepEqual(s.main.calls, ['show', 'focus']);
  s.main.hide();
  s.main.emit('ready-to-show');
  assert.deepEqual(s.main.calls, ['show', 'focus']);
});

test('a second instance can show a loading window without arming another reveal', (t) => {
  const s = setup(t);
  s.shell.createWindow();
  s.shell.showWindow();
  s.main.close();
  s.main.emit('ready-to-show');
  s.tick(5000);
  assert.deepEqual(s.main.calls, ['show', 'focus']);
  assert.equal(s.main.visible, false);
});

test('auto-start stays hidden until an explicit request, including after minimization', (t) => {
  const s = setup(t, true);
  s.shell.createWindow();
  s.main.emit('ready-to-show');
  s.tick(5000);
  assert.deepEqual(s.main.calls, []);
  s.main.minimized = true;
  s.shell.showWindow();
  assert.deepEqual(s.main.calls, ['restore', 'show', 'focus']);
});

test('an early tray request creates one window even if startup subsequently resumes', (t) => {
  const s = setup(t);
  s.shell.showWindow();
  const first = s.main;
  s.shell.createWindow();
  assert.equal(s.main, first);
  first.emit('ready-to-show');
  first.close();
  s.tick(5000);
  assert.deepEqual(first.calls, ['show', 'focus']);
});

test('explicit recreation retains its 250 ms fallback and ignores a stale window', (t) => {
  const s = setup(t, true);
  s.shell.createWindow();
  const old = s.main;
  old.destroyed = true;
  s.shell.showWindow();
  const replacement = s.main;
  old.emit('closed');
  assert.equal(s.main, replacement);
  s.tick(249);
  assert.deepEqual(replacement.calls, []);
  s.tick(1);
  assert.deepEqual(replacement.calls, ['show', 'focus']);
  replacement.close();
  replacement.emit('ready-to-show');
  s.tick(5000);
  assert.deepEqual(replacement.calls, ['show', 'focus']);
});

for (const action of ['close', 'hide', 'minimize', 'quit']) {
  test(`early ${action} supersedes pending startup visibility`, (t) => {
    const s = setup(t);
    s.shell.createWindow();
    if (action === 'quit') s.quitting = true;
    else if (action === 'close') s.main.close();
    else s.main.emit(action);
    s.main.emit('ready-to-show');
    s.tick(5000);
    assert.deepEqual(s.main.calls, []);
  });
}
