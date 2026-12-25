'use strict';

// Only the two startup branches from the pinned Git object. No Electron,
// actual timers, sample data files, system settings or network clients.
const { execFileSync } = require('node:child_process');
const { runInNewContext } = require('node:vm');
const assert = require('node:assert/strict');
const revision = '83349259253ccdaaab290e7cbca887b918c30f71';
const source = execFileSync('git', ['--no-replace-objects', 'show', revision + ':src/main/main.js'], {
  encoding: 'utf8', env: { ...process.env, GIT_NO_LAZY_FETCH: '1' },
});
const start = source.indexOf('  // 开机自启动逻辑（含网络等待）');
const end = source.indexOf('  // 首屏完成后再补一次后台检查', start);
assert.ok(start > 0 && end > start);
const startup = source.slice(start, end);
assert.ok(startup.includes('30000'));

function trial(login, enabled, hasKey = true) {
  const config = { enableAutoServiceStart: enabled, deviceKey: hasKey ? 'synthetic-only' : '', startupDelayMs: 5000 };
  const tasks = [], attempts = [];
  let time = 0;
  const service = { isRunning: false, start() { this.isRunning = true; attempts.push(time); } };
  runInNewContext(startup, {
    isAutoStart: login, configStore: { get: key => config[key] }, mainWindow: null,
    showWindow() {}, statusService: service, console: { log() {} },
    setTimeout: (fn, delay) => tasks.push({fn, delay}),
  }, { timeout: 100, codeGeneration: { strings: false, wasm: false } });
  for (const {fn, delay} of tasks.sort((a,b) => a.delay - b.delay)) {
    time = delay;
    config.enableAutoServiceStart = false;
    service.isRunning = false;
    fn();
  }
  console.log(JSON.stringify({login, initiallyEnabled: enabled, hasKey, startMsAfterOffAndStop: attempts}));
  return attempts;
}

assert.deepEqual(trial(true,false),[5000]);
assert.deepEqual(trial(false,true),[1500,30000]);
assert.deepEqual(trial(true,true),[5000,30000]);
assert.deepEqual(trial(false,false),[]);
assert.deepEqual(trial(true,true,false),[]);
