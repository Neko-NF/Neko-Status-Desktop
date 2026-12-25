// Run after installation.ps1 on the same disposable hosted runner. The
// packaged client intentionally disables login integration in NEKO_NEXT_HOME.
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, rm, rmdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { _electron } from 'playwright-core';

const env = { ...process.env };
if (process.platform !== 'win32' || process.arch !== 'x64' || env.GITHUB_ACTIONS !== 'true' ||
    env.RUNNER_ENVIRONMENT !== 'github-hosted' || env.RUNNER_OS !== 'Windows' || env.RUNNER_ARCH !== 'X64' ||
    !env.RUNNER_TEMP || !env.APPDATA || !env.LOCALAPPDATA || !env.GITHUB_WORKSPACE ||
    resolve(env.GITHUB_WORKSPACE) !== process.cwd() || env.NEKO_NEXT_HOME !== undefined) {
  throw new Error('Requires a fresh GitHub-hosted Windows x64 job after installation.ps1.');
}
delete env.ELECTRON_RUN_AS_NODE;
const executablePath = resolve('dist/electron-next/win-unpacked/NekoNextElectron.exe');
const profile = join(env.APPDATA, 'Neko Next Electron');
const installed = join(env.LOCALAPPDATA, 'Programs', 'Neko Next Electron');
const token = randomUUID();

// Independent .NET observation of the exact REG_SZ. Never execute a command
// read from the registry or return an unknown value to the test log.
function login(action = 'read') {
  return execFileSync('pwsh.exe', ['-NoProfile', '-NonInteractive', '-Command', String.raw`
    $ErrorActionPreference = 'Stop'
    if ([Environment]::GetFolderPath('ApplicationData') -ne $env:APPDATA) { throw 'Unexpected account.' }
    $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Software\Microsoft\Windows\CurrentVersion\Run', $env:OP -ne 'read')
    if (!$key) { throw 'Expected the Run key used by the installer check.' }
    $name = 'NekoNextElectron'
    $owned = '"' + $env:EXE + '" --background'
    $foreign = $owned + ' --fixture-' + $env:FIXTURE
    $raw = $key.GetValue($name, $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
    $status = 'occupied'
    if ($null -eq $raw) { $status = 'empty' }
    elseif ($key.GetValueKind($name) -eq [Microsoft.Win32.RegistryValueKind]::String) {
      if ($raw -ceq $owned) { $status = 'owned' }
      if ($raw -ceq $foreign) { $status = 'fixture' }
    }
    if ($env:OP -eq 'seed' -and $status -eq 'empty') { $key.SetValue($name, $foreign) }
    if ($env:OP -eq 'clear' -and $status -in 'owned','fixture') { $key.DeleteValue($name) }
    $key.Dispose()
    $status
  `], { encoding:'utf8', timeout:10000, env:{ ...env, OP:action, EXE:executablePath, FIXTURE:token } }).trim();
}

async function preferences(background, run) {
  const args = background ? ['--background'] : ['--force-device-scale-factor=1.5'];
  const client = await _electron.launch({ executablePath, args, env, timeout:20000 });
  try {
    assert.equal(await client.evaluate(({app}) => app.getPath('userData')), join(profile, 'runtime'));
    if (background) {
      // Wait for the app's ready handlers. A second real invocation should
      // surface the existing process, without a synthetic Electron event.
      const count = await client.evaluate(async ({ app, BrowserWindow }) => {
        await app.whenReady();
        return BrowserWindow.getAllWindows().length;
      });
      assert.equal(count, 0, 'Login launch unexpectedly opened a window.');
      await promisify(execFile)(executablePath, [], { env, timeout:12000 });
    }
    const page = await client.firstWindow({timeout:12000});
    page.setDefaultTimeout(8000);
    await page.waitForSelector('[data-page="home"]');
    await page.waitForFunction(() => document.readyState === 'complete' && document.visibilityState === 'visible');
    await page.keyboard.press('Control+,');
    await page.waitForSelector('[data-page="preferences"]');
    const { state } = await page.evaluate(() => window.neko.request({kind:'read'}));
    assert.ok(state.windows && !state.isolated && !state.paired && state.stage === 'local');
    assert.equal(state.startupProblem, undefined);
    assert.equal(state.startup, background);
    if (!background) {
      assert.equal(await page.evaluate(() => window.devicePixelRatio), 1.5);
      assert.ok(await page.evaluate(() => {
        const content = document.getElementById('content');
        return content.scrollWidth <= content.clientWidth + 1;
      }), 'Settings overflow at 150% scaling.');
    }
    await run(page);
  } finally { await client.close(); }
}

async function toggle(page, enabled) {
  await page.locator('label[for="startup"]').click();
  await page.waitForFunction(async expected => {
    const {state} = await window.neko.request({kind:'read'});
    return !state.startupProblem && state.startup === expected;
  }, enabled);
  assert.equal(await page.locator('#startup').isChecked(), enabled);
  assert.equal(login(), enabled ? 'owned' : 'empty');
}

const older = ['neko-status-desktop', 'NekoStatus', 'Neko Status', 'neko_status'];
for (const path of [installed, installed + '.setup', ...older.map(name => join(env.APPDATA, name))]) {
  await assert.rejects(lstat(path), {code:'ENOENT'}, 'A previous installation or legacy profile exists.');
}
assert.equal(login(), 'empty', 'A login item already exists.');
await mkdir(profile); // Exclusive. Never run against an existing profile.
const created = await lstat(profile, {bigint:true});
try {
  await preferences(false, page => toggle(page, true));
  assert.equal(login(), 'owned');
  await preferences(true, async page => {
    await toggle(page, false);
    // Simulate another client claiming the slot while Settings is open.
    assert.equal(login('seed'), 'empty');
    for (const enabled of [true, false]) {
      const reply = await page.evaluate(enabled => window.neko.request({kind:'startup',enabled}), enabled);
      assert.equal(reply.issue, 'storage');
      assert.equal(reply.state.startupProblem, 'other');
      assert.equal(login(), 'fixture');
    }
    await page.waitForSelector('#recheck-startup');
    assert.ok(await page.locator('#startup').isDisabled());
    assert.equal(login('clear'), 'fixture');
    await page.locator('#recheck-startup').click();
    await page.waitForSelector('#startup:enabled');
    assert.equal(await page.locator('#startup').isChecked(), false);
  });
  assert.equal(login(), 'empty');
} finally {
  login('clear');
  // Only the disposable Chromium cache should have been written.
  const current = await lstat(profile, {bigint:true});
  assert.ok(current.isDirectory() && current.ino === created.ino, 'The test profile was replaced.');
  await rm(join(profile, 'runtime'), {recursive:true, force:true, maxRetries:8, retryDelay:300});
  await rmdir(profile);
}
console.log('Windows startup, silent restart, second-instance activation, Run conflicts and 150% settings passed.');
