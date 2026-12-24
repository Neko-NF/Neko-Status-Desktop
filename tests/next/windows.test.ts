import { test } from 'node:test';
import { strict as assert } from 'node:assert';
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
