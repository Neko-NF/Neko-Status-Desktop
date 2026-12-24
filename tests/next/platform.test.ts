import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { Sampler, deviceIdentity, viewport, type Readings } from '../../client/host/platform';

const core = (i: number) => ({ user: i, sys: i, irq: 0, nice: 0, idle: i * 2 });
const source = (): Readings => ({
  times: () => [core(4)], memory: () => [400, 100], power: () => ({ ac: true, battery: 81 }),
});

test('local CPU is a delta. Warmup, counter reset, hotplug, stale and missing readings are gaps', () => {
  const raw = source(), meter = new Sampler(raw);
  assert.deepEqual(meter.sample(1), { at: 1, used: 300, total: 400, ac: true, battery: 81, cpu: null });
  assert.equal(meter.sample(5_001).cpu, null);
  raw.times = () => [core(8)];
  assert.equal(meter.sample(10_001).cpu, 50);
  raw.times = () => [core(1)];
  assert.equal(meter.sample(15_001).cpu, null);
  raw.times = () => [core(4),core(4)];
  assert.equal(meter.sample(20_001).cpu, null);
  raw.times = () => [core(5),core(5)];
  assert.equal(meter.sample(125_001).cpu, null);
  raw.times = () => [core(6),core(6)];
  assert.equal(meter.sample(130_001).cpu, 50);
  raw.times = () => { throw new Error('not available'); };
  raw.power = () => { throw new Error('no sensor'); };
  raw.memory = () => [20, 22];
  assert.deepEqual(meter.sample(135_001), { at: 135_001, used: null, total: null, ac: null, battery: null, cpu: null });
});

test('sampling does not disclose identity, and legacy fingerprint inputs are stable', () => {
  const args = { name: 'Fixture', cores: 8, bytes: 17179869184, os: 'win32', arch: 'x64' } as const;
  const one = deviceIdentity(args), two = deviceIdentity(args);
  assert.equal(one.fingerprint, two.fingerprint);
  assert.ok(/^[a-f0-9]{64}$/u.test(one.fingerprint));
  assert.notEqual(one.session, two.session);
  assert.notEqual(one.fingerprint, deviceIdentity({ ...args, cores: 4 }).fingerprint);
  assert.ok(!JSON.stringify(new Sampler(source()).sample(1)).includes('Fixture'));
});

test('window restoration fits the current work area, including a display left of the primary', () => {
  const work = { x: -1600, y: 16, width: 1600, height: 818 };
  const wanted = { x: -755, y: 20, width: 620, height: 680 };
  assert.deepEqual(viewport(work, wanted), wanted);
  for (const old of [undefined, { x: 5000, y: 0, width: 1800, height: 1200 }]) {
    const r = viewport(work, old);
    assert.ok(r.x >= work.x && r.y >= work.y && r.x + r.width <= 0 && r.y + r.height <= work.y + work.height);
  }
});
