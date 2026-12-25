import { test, type TestContext } from 'node:test';
import { strict as assert } from 'node:assert';
import { collect } from '../../client/host/privacy';
import { windows } from '../../client/host/windows';

// Never inspect a developer's foreground window or current screen in a test.
if (process.platform === 'win32' && process.arch === 'x64') {
  test('Windows system adapters load in the actual x64 runtime without a PowerShell worker', { timeout: 5000 }, () => {
    const win = windows(require('koffi'));
    const power = win.power();
    assert.ok(power.ac === null || typeof power.ac === 'boolean');
    assert.ok(power.battery === null || (power.battery >= 0 && power.battery <= 100));
    assert.ok(['clear','running','configured','unknown'].includes(win.previous()));
    assert.equal(typeof win.locked(), 'boolean');
    win.release();
  });
} else {
  test('unavailable Win32 bindings fail closed before a system call', () => {
    assert.throws(() => windows(null as never), /unavailable/);
  });
}

// A synthetic binding, including the owner checks between the separate API
// calls. No native DLL, desktop, process or screen is inspected by these tests.
function desktop(t: TestContext) {
  t.mock.property(process, 'env', {});
  if (process.platform !== 'win32') t.mock.property(process, 'platform', 'win32');
  if (process.arch !== 'x64') t.mock.property(process, 'arch', 'x64');
  const input = {
    hwnd: 0x123456789abn, pid: process.pid + 1, tid: 21,
    path: 'C:\\目录\\Editor.exe', title: '本地测试', size: null as number | null,
    opened: 0, closed: 0, lengths: 0, captions: 0,
    afterPath: () => {}, afterLength: () => {}, afterText: () => {},
  };
  const calls = { load: () => ({ func(_: string, name: string) {
    return (...args: unknown[]) => {
      const output = (i: number) => {
        const value = args[i];
        assert.ok(Buffer.isBuffer(value));
        return value;
      };
      switch (name) {
        case 'GetForegroundWindow': return input.hwnd;
        case 'GetWindowThreadProcessId':
          assert.equal(args[0], input.hwnd);
          output(1).writeUInt32LE(input.pid);
          return input.tid;
        case 'OpenProcess':
          assert.deepEqual(args, [0x1000, 0, input.pid]);
          ++input.opened;
          return 0x77;
        case 'CloseHandle':
          assert.deepEqual(args, [0x77]);
          ++input.closed;
          return 1;
        case 'QueryFullProcessImageNameW':
          assert.equal(output(3).readUInt32LE(), output(2).length / 2);
          output(2).write(input.path + '\0', 'utf16le');
          output(3).writeUInt32LE(input.size ?? input.path.length);
          input.afterPath();
          return 1;
        case 'GetWindowTextLengthW':
          ++input.lengths;
          input.afterLength();
          return input.title.length;
        case 'GetWindowTextW':
          ++input.captions;
          assert.equal(args[2], input.title.length + 2);
          output(1).write(input.title + '\0', 'utf16le');
          input.afterText();
          return input.title.length;
        default: return assert.fail(name);
      }
    };
  } }) };
  return { input, host: windows(calls as unknown as Parameters<typeof windows>[0]) };
}

const grant = { screen:true, title:true, excluded:['Secret.exe'] };

test('foreground never reads an excluded, ungranted or invalid caption, including its length', t => {
  const { host, input } = desktop(t);
  for (const scope of [{...grant,title:false}, {...grant,excluded:['EDITOR.EXE']},
    {...grant,excluded:['*']}]) {
    assert.ok(!host.foreground(scope)?.title);
  }
  for (const path of ['C:\\Secret.exe', 'C:\\Editor\u200b.exe', 'C:\\foo\\', 'relative.exe',
    'C:\\foo|bar\\Editor.exe', 'C:\\..\\Editor.exe', 'C:\\Editor.exe\\.',
    'C:\\bad\0path\\Editor.exe', 'C:\\bad\ud800\\Editor.exe', 'C:\\bad\udc00.exe']) {
    input.path = path;
    assert.ok(!host.foreground(grant)?.title);
  }
  input.path = 'C:\\Editor.exe';
  for (input.size of [0, input.path.length - 1, input.path.length + 1, 5000]) {
    assert.equal(host.foreground(grant), null);
  }
  assert.equal(input.lengths + input.captions, 0);
  assert.equal(input.opened, input.closed);
});

test('foreground refuses this process and rechecks HWND, PID and TID before and after text reads', t => {
  const { host, input } = desktop(t);
  const initial = { hwnd:input.hwnd, pid:input.pid, tid:input.tid };
  input.pid = process.pid;
  assert.equal(host.foreground(grant), null);
  assert.equal(input.opened + input.lengths + input.captions, 0);
  for (const change of [{ hwnd:0x54321n }, { pid:initial.pid + 1 }, { tid:initial.tid + 1 }]) {
    for (const step of ['afterPath', 'afterLength', 'afterText'] as const) {
      Object.assign(input, initial, { lengths:0, captions:0 });
      input[step] = () => { Object.assign(input, change); };
      assert.equal(host.foreground(grant), null);
      assert.equal(input.lengths, step === 'afterPath' ? 0 : 1);
      assert.equal(input.captions, step === 'afterText' ? 1 : 0);
      input[step] = () => {};
    }
  }
  assert.equal(input.opened, input.closed);
});

test('foreground refuses incomplete UTF-16 and only rechecks the original window after capture', async t => {
  const { host, input } = desktop(t);
  for (input.title of ['bad\ud800', 'bad\0tail']) assert.equal(host.foreground(grant), null);
  input.title = '草稿 🐈';
  const first = host.foreground(grant);
  assert.equal(first?.name, 'Editor.exe');
  assert.equal(first?.title, input.title);
  assert.ok(first);
  const reads = input.lengths;
  input.path = 'C:\\Another.exe';
  assert.equal(host.foreground(grant, first), null);
  assert.equal(input.lengths, reads);
  input.path = 'C:\\目录\\Editor.exe';
  const item = await collect(grant, {
    locked: () => false, foreground: host.foreground,
    async thumbnail() {
      ++input.tid;
      return { width:24, height:20, pixels:Buffer.alloc(24*20*4, 200) };
    },
  }, false, new AbortController().signal);
  assert.deepEqual(item, {screen:'unavailable',title:'unavailable'});
  assert.equal(input.lengths, reads + 1);
  assert.equal(input.opened, input.closed);
});
