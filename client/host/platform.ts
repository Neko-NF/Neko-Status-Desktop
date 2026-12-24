import { createHash, randomUUID } from 'node:crypto';
import { arch, cpus, freemem, hostname, platform, totalmem } from 'node:os';
import type { Sample } from '../shared/model';
import type { Identity } from './protocol';

type Times = ReturnType<typeof cpus>[number]['times'];
export interface Readings {
  times(): Times[];
  memory(): [number, number]; // total and available, bytes
  power(): Pick<Sample, 'ac' | 'battery'>;
}
const noPower = { ac: null, battery: null };

export function deviceIdentity(args = {
  name: hostname(), os: platform(), arch: arch(), cores: cpus().length, bytes: totalmem(),
}): Identity {
  const { name, os, arch, cores, bytes } = args;
  return {
    device: name, session: randomUUID(),
    fingerprint: createHash('sha256').update([name, os, arch, cores, bytes].join('-')).digest('hex'),
  };
}

export function system(power: Readings['power']): Readings {
  return { power, memory: () => [totalmem(), freemem()], times: () => cpus().map(item => item.times) };
}

function usage(last: Times[], now: Times[]): number | null {
  if (!last.length || last.length !== now.length) return null;
  let total = 0, idle = 0;
  for (let i = 0; i < last.length; ++i) {
    for (const k of ['user','nice','sys','idle','irq'] as const) {
      const delta = now[i]![k] - last[i]![k];
      if (delta < 0 || !Number.isFinite(delta)) return null;
      total += delta;
      if (k === 'idle') idle += delta;
    }
  }
  return total > 0 ? Math.round(1000 * (1 - idle / total)) / 10 : null;
}

// One read per tick, even when the UI is released. Never busy-wait to create
// the first percentage. Gaps across suspend are not averaged into a live point.
export class Sampler {
  private before: Times[] = [];
  private at = 0;
  constructor(private readonly source: Readings) {}
  sample(at: number): Sample {
    let cpu: number | null = null, total: number | null = null, used: number | null = null;
    let power: Pick<Sample, 'ac'|'battery'> = noPower;
    try {
      const times = this.source.times();
      if (at > this.at && at - this.at < 15_000) cpu = usage(this.before, times);
      this.before = times;
      this.at = at;
    } catch { this.before = []; }
    try {
      const [bytes, free] = this.source.memory();
      if (Number.isSafeInteger(bytes) && bytes > 0 && Number.isSafeInteger(free) && free >= 0 && free <= bytes) {
        total = bytes; used = bytes - free;
      }
    } catch { /* sensor unavailable */ }
    try { power = this.source.power(); } catch { /* no battery */ }
    return { at, cpu, total, used, ...power };
  }
}

interface Bounds { x: number; y: number; width: number; height: number }
export function viewport(area: Bounds, prior?: Bounds): Bounds {
  const width = Math.min(area.width, Math.max(360, prior?.width ?? 520));
  const height = Math.min(area.height, Math.max(440, prior?.height ?? 716));
  const fit = (origin: number, span: number, extent: number, saved?: number) =>
    Math.round(Math.min(origin + span - extent, Math.max(origin, saved ?? origin + (span - extent) / 2)));
  return { x: fit(area.x, area.width, width, prior?.x), y: fit(area.y, area.height, height, prior?.y), width, height };
}
