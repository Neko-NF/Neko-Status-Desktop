const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { createRequire } = require('node:module');

test('local samples coalesce across consumers and make no network probes', async () => {
  const filename = require.resolve('../../src/main/system-utils');
  const module = { exports: {} };
  const timers = [];
  let probes = 0, cpuReads = 0;
  const fakeOs = {
    platform: () => 'linux', hostname: () => 'synthetic', uptime: () => 60, arch: () => 'x64', totalmem: () => 1000, freemem: () => 790, release: () => '',
    cpus: () => [{ times: { user: ++cpuReads, nice: 0, idle: cpuReads, irq: 0, sys: 0 } }],
  };
  const mocks = {
    os: fakeOs,
    './api-service': { testConnection() { ++probes; } },
    child_process: { execFile: (...args) => args.at(-1)(new Error('not available')) },
  };
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
    require: name => mocks[name] ?? createRequire(filename)(name), module,
    Buffer, process, console, setTimeout(cb) { timers.push(cb); },
  }, { filename });
  const first = module.exports.getSystemMetrics();
  const other = module.exports.getSystemMetrics();
  assert.equal(first, other);
  assert.equal(timers.length, 1);
  timers.shift()();
  const sample = await first;
  assert.equal(sample.memUsed, 210);
  assert.equal(sample.cpuPct, 50);
  assert.equal(probes, 0);
  const next = module.exports.getSystemMetrics();
  assert.notEqual(first, next);
  timers.shift()();
  await next;
  assert.equal(cpuReads, 8);
});
