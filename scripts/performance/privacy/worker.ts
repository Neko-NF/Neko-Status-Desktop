// Offline worker. Never import windows, the engine or a transport here.
import { createInterface } from 'node:readline';
import { choose, collect, example, protect, type Foreground, type Thumbnail } from '../../../client/host/privacy';

function pixels(width: number, height: number, seed: number): Thumbnail {
  const bytes = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; ++y) {
    for (let x = 0; x < width; ++x) {
      const i = (y * width + x) * 4;
      const a = width === 96 ? Math.floor(x / 6) : x, b = width === 96 ? Math.floor(y / 6) : y;
      bytes[i] = ((a * 73 + b * 17 + seed * 37) & 224) | ((x * 7 + y * 3 + seed * 17) & 31);
      bytes[i + 1] = ((a * 13 + b * 127 + seed * 23) & 224) | ((y * 11 + (x ^ y) + seed * 37) & 31);
      bytes[i + 2] = ((a * 137 + b * 53 + seed * 73) & 224) | ((x * 5 + y * 3 + seed * 29) & 31);
      bytes[i + 3] = 255;
    }
  }
  return { width, height, pixels: bytes };
}

function focus(excluded: boolean): Foreground {
  return { id: 'fixture', name: excluded ? 'ITEM-63.EXE' : 'Editor.exe', title: '示例笔记' };
}

const job = process.argv[2];
const scope = {
  title: job !== 'off', screen: job !== 'off' && job !== 'title',
  excluded: Array.from({ length: job === 'empty' ? 0 : 64 }, (_, i) => 'item-' + String(i).padStart(2, '0') + '.exe'),
};
const item = focus(true);
const frames = [0, 1].map(seed => job === 'limit' ? pixels(512, 512, seed)
  : job === 'cells' ? pixels(16, 10, seed) : pixels(96, 60, seed));
const signal = new AbortController().signal;
let locks = 0, reads = 0, copies = 0;
const source = {
  locked() { ++locks; return false; },
  foreground({ title }: typeof scope) {
    if (!title) throw new Error('unexpected source request');
    ++reads;
    return focus(job === 'blocked');
  },
  async thumbnail() {
    const frame = frames[copies++ % 2]!;
    return { width: frame.width, height: frame.height, pixels: Buffer.from(frame.pixels) };
  },
};

async function batch(n: number) {
  let bytes = 0, valid = 0;
  const start = process.hrtime.bigint();
  for (let i = 0; i < n; ++i) {
    switch (job) {
      case 'empty':
      case 'preview': {
        const s = example(scope, 'regular');
        valid += Number(s.title === 'shared' && s.screen === 'mosaic');
        break;
      }
      case 'rule': {
        const s = choose(scope, item);
        valid += Number(s.title === 'excluded' && s.screen === 'excluded');
        break;
      }
      case 'wipe': {
        const raw = await source.thumbnail();
        raw.pixels.fill(0);
        valid += Number(raw.pixels.length === 96 * 60 * 4 && raw.pixels[raw.pixels.length - 1] === 0);
        break;
      }
      case 'cells':
      case 'protect':
      case 'limit': {
        const size = protect(frames[i % 2]!).length;
        bytes += size;
        valid += Number(size > 0);
        break;
      }
      default: {
        const s = await collect(scope, source, false, signal);
        const size = s.png?.length ?? 0;
        bytes += size;
        switch (job) {
          case 'off': valid += Number(s.title === 'off' && s.screen === 'off' && !s.app && !size); break;
          case 'blocked': valid += Number(s.title === 'excluded' && s.screen === 'excluded' && !s.app && !size); break;
          case 'title': valid += Number(s.title === 'shared' && s.screen === 'off' && !!s.app && !size); break;
          case 'frame': valid += Number(s.title === 'shared' && s.screen === 'mosaic' && !!s.app && size > 0); break;
          default: throw new Error('expected synthetic workload');
        }
      }
    }
  }
  const elapsed = Number(process.hrtime.bigint() - start);
  console.log(JSON.stringify([elapsed, valid, bytes, [locks, reads, copies]]));
  locks = reads = copies = 0;
}

async function proof() {
  for (const [seed, raw] of frames.entries()) {
    const direct = protect(raw);
    const full = await collect(scope, source, false, signal);
    if (!full.png?.equals(direct)) throw new Error('collection changed image');
    if (!direct.equals(protect(pixels(16, 10, seed)))) throw new Error('different encoded cells');
    console.log(direct.toString('base64'));
  }
  for (const seed of [0, 1]) console.log(protect(pixels(512, 512, seed)).toString('base64'));
  const transparent = pixels(96, 60, 0);
  transparent.pixels[transparent.pixels.length - 1] = 127;
  for (const invalid of [transparent, pixels(513, 10, 0)]) {
    let rejected = false;
    try { protect(invalid); } catch { rejected = true; }
    if (!rejected) throw new Error('accepted invalid input');
  }
}

async function main() {
  if (job === 'proof') return proof();
  console.log('ready');
  for await (const line of createInterface({ input: process.stdin })) {
    const count = Number(line);
    if (!Number.isInteger(count) || count < 2 || count > 16384 || count % 2) throw new Error('invalid batch size');
    await batch(count);
  }
}
main().catch(() => { process.exitCode = 1; });
