import { crc32, deflateSync } from 'node:zlib';
import type { Example, Scope, Selection } from '../shared/model';
import { HEIGHT, mosaicRows, ROW_BYTES, WIDTH } from '../shared/mosaic';
import { subject } from '../shared/trial';
import { exclusionKey, Fault, validRule, validRules } from '../shared/validate';

export interface Foreground { name: string; id: string; title: string }
type Identity = Pick<Foreground, 'id' | 'name'>;
export interface Thumbnail { width: number; height: number; pixels: Buffer } // BGRA
export interface CaptureSource {
  locked(): boolean;
  foreground(scope: Scope, first?: Identity): Foreground | null;
  thumbnail(signal: AbortSignal): Promise<Thumbnail>;
}
export interface Collection extends Selection {
  app?: Pick<Foreground, 'name' | 'title'>;
  png?: Protected;
}

function block(scope: Scope, reason: 'excluded' | 'unavailable' | 'locked' | 'retry'): Selection {
  return { title: scope.title ? reason : 'off', screen: scope.screen ? reason : 'off' };
}

function restriction(scope: Scope, focus: Identity) {
  if (!focus.id || !validRule(focus.name) || !validRules(scope.excluded)) return 'unavailable';
  const name = exclusionKey(focus.name);
  return scope.excluded.some(rule => exclusionKey(rule) === name) ? 'excluded' : null;
}

// Both caption APIs are observations. Authorize even the length query only
// after we know the process and (after capture) recognize the same window.
export function observe(scope: Scope, focus: Identity, first: Identity | undefined,
    caption: () => string | null): Foreground | null {
  if (first && (first.id !== focus.id || first.name !== focus.name)) return null;
  const blocked = restriction(scope, focus);
  if (blocked === 'unavailable') return null;
  const title = scope.title === true && !blocked ? caption() : '';
  return title === null ? null : { ...focus, title };
}

// server-import stores metadata as a special application and groups consecutive
// updates by title. Do not alias a real caption to metadata or to private mode.
function shareableTitle(title: string) {
  if (!title || title.length > 191 || /[\p{Cc}\p{Cs}]/u.test(title)) return false;
  const key = title.normalize('NFKD').replace(/[\p{M}\p{Default_Ignorable_Code_Point}]/gu, '').trim().toLowerCase();
  return key !== '' && key !== '__neko_meta__' && key !== '隐身模式';
}

export function choose(scope: Scope, focus: Foreground | null): Selection {
  if (!focus) return block(scope, 'unavailable');
  const blocked = restriction(scope, focus);
  if (blocked) return block(scope, blocked);
  return { title: scope.title ? (shareableTitle(focus.title) ? 'shared' : 'unavailable') : 'off',
    screen: scope.screen ? 'mosaic' : 'off' };
}

export function example(scope: Scope, kind: Example): Selection {
  return choose(scope, subject(scope, kind));
}

declare const protectedPng: unique symbol;
type Protected = Buffer & { readonly [protectedPng]: true };
// Runtime provenance as well as a type. Even a forged Buffer cannot bypass the transform.
const produced = new WeakSet<Buffer>();
export function checkedImage(value: Protected | undefined): Blob {
  if (!value || !produced.has(value)) throw new Fault('invalid');
  return new Blob([new Uint8Array(value)], { type: 'image/png' });
}
function chunk(name: string, payload: Buffer) {
  const out = Buffer.alloc(12 + payload.length);
  out.writeUInt32BE(payload.length);
  out.write(name, 4);
  payload.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, -4)), out.length - 4);
  return out;
}

// Encode RGB cells only, never copy thumbnail bytes, alpha, names or metadata.
// The input is already a downscaled preview. Each output channel has eight levels.
export function protect(input: Thumbnail): Protected {
  const data = Buffer.alloc(ROW_BYTES);
  mosaicRows(input, data);
  const header = Buffer.alloc(13);
  header.writeUInt32BE(WIDTH);
  header.writeUInt32BE(HEIGHT, 4);
  header[8] = 8; header[9] = 2;
  const result = Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]), chunk('IHDR', header),
    chunk('IDAT', deflateSync(data)), chunk('IEND', Buffer.alloc(0))]);
  produced.add(result);
  return result as Protected;
}

export async function collect(scope: Scope, source: CaptureSource, retry: boolean, signal: AbortSignal): Promise<Collection> {
  signal.throwIfAborted();
  if (!scope.title && !scope.screen) return { title: 'off', screen: 'off' };
  if (retry) return block(scope, 'retry');
  try {
    if (source.locked()) return block(scope, 'locked');
    const first = source.foreground(scope);
    const choice = choose(scope, first);
    if (!first || (choice.screen !== 'mosaic' && choice.title !== 'shared')) return choice;
    let png: Protected | undefined;
    if (choice.screen === 'mosaic') {
      try {
        const input = await source.thumbnail(signal);
        try {
          signal.throwIfAborted();
          png = protect(input);
        } finally { input.pixels.fill(0); }
      } catch {
        signal.throwIfAborted();
        choice.screen = 'unavailable';
      }
      if (source.locked()) return block(scope, 'locked');
      const after = source.foreground(scope, { id:first.id, name:first.name });
      if (!after || after.id !== first.id || first.name !== after.name || (scope.title && after.title !== first.title)) {
        return block(scope, 'unavailable');
      }
    }
    // A user can lock the desktop during either caption read, including
    // the title-only case. Nothing from the previous desktop may escape.
    signal.throwIfAborted();
    if (source.locked()) return block(scope, 'locked');
    const result: Collection = choice;
    if (png) result.png = png;
    if (choice.title === 'shared') result.app = { name: first.name, title: first.title };
    return result;
  } catch {
    signal.throwIfAborted();
    return block(scope, 'unavailable');
  }
}
