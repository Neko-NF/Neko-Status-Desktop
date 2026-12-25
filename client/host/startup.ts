// Windows x64, packaged builds only. Never change StartupApproved, which
// belongs to Windows Settings. Only an exact command in our own Run slot
// is editable. No path or registry contents cross the window boundary.
import { win32 } from 'node:path';
import type { StartupProblem } from '../shared/model';
import { Fault } from '../shared/validate';

const USER = 0xffffffff80000001n;
const KEY = ['Software', 'Microsoft', 'Windows', 'CurrentVersion', 'Run'];
const NAME = 'NekoNextElectron';
const LIMIT = 260 * 2;
const missing = (code: number) => code === 2 || code === 3;
type Reading = boolean | StartupProblem;

export function loginItem(ffi: typeof import('koffi')) {
  const path = process.execPath;
  if (process.platform !== 'win32' || process.arch !== 'x64' || process.env.NEKO_NEXT_HOME !== undefined ||
      !win32.isAbsolute(path) || /["\u0000-\u001f]/u.test(path)) throw new Fault('unavailable');
  const expected = Buffer.from('"' + path + '" --background\0', 'utf16le');
  if (expected.length > LIMIT) throw new Fault('unavailable');
  // A previous Electron command line can omit quotes around a single token.
  const legacy = /\s/u.test(path) ? null : Buffer.from(path + ' --background\0', 'utf16le');
  const dll = ffi.load('advapi32.dll');
  const bind = (name: string, ...args: string[]) => dll.func('__stdcall', name, 'uint32', args);
  const k = 'uintptr_t', p = 'void *', u = 'uint32', w = 'str16';
  const open = bind('RegOpenKeyExW', k,w,u,u,p);
  const create = bind('RegCreateKeyExW', k,w,u,p,u,u,p,p,p);
  const close = bind('RegCloseKey', k);
  const query = bind('RegQueryValueExW', k,w,p,p,p,p);
  const write = bind('RegSetValueExW', k,w,u,u,p,u);
  const remove = bind('RegDeleteValueW', k,w);

  function value(key: bigint): Reading {
    const data = Buffer.alloc(LIMIT), size = Buffer.alloc(4), kind = Buffer.alloc(4);
    size.writeUInt32LE(data.length);
    const status = query(key, NAME, null, kind, data, size);
    if (missing(status)) return false;
    if (status === 234) return 'other'; // ERROR_MORE_DATA
    if (status !== 0) return 'unavailable';
    if (kind.readUInt32LE() !== 1 || size.readUInt32LE() > LIMIT) return 'other';
    const raw = data.subarray(0, size.readUInt32LE());
    return raw.equals(expected) || legacy?.equals(raw) ? true : 'other';
  }

  function visit(edit?: boolean): Reading {
    let key = USER;
    const handle = Buffer.alloc(8), kind = Buffer.alloc(4);
    try {
      for (const part of KEY) {
        // REG_OPTION_OPEN_LINK, KEY_WOW64_64KEY, KEY_QUERY_VALUE. Ask for
        // KEY_SET_VALUE only at the leaf of an explicit change.
        const flags = part === 'Run' && edit !== undefined ? 0x103 : 0x101;
        let status = open(key, part, 8, flags, handle);
        let disposition: Buffer | undefined;
        if (missing(status)) {
          if (edit !== true) return false;
          disposition = Buffer.alloc(4);
          status = create(key, part, 0, null, 0, flags, null, handle, disposition);
        }
        if (status !== 0) return 'unavailable';
        const parent = key;
        key = handle.readBigUInt64LE();
        if (parent !== USER && close(parent) !== 0) return 'unavailable';
        if (!key || (disposition && disposition.readUInt32LE() !== 1)) return 'unavailable';
        const link = query(key, 'SymbolicLinkValue', null, kind, null, null);
        if (!missing(link) && (link !== 0 || kind.readUInt32LE() === 6)) return 'unavailable';
      }
      const current = value(key);
      if (edit === undefined || typeof current !== 'boolean' || current === edit) return current;
      // Inspect and mutate the same open key. Verify the exact result.
      const status = edit ? write(key, NAME, 0, 1, expected, expected.length) : remove(key, NAME);
      if (status !== 0) throw new Fault('storage');
      return value(key);
    } finally {
      if (key && key !== USER && close(key) !== 0) throw new Fault('storage');
    }
  }

  return {
    read(): Reading {
      try { return visit(); } catch { return 'unavailable'; }
    },
    set(enabled: boolean): boolean {
      try {
        if (visit(enabled) === enabled) return enabled;
      } catch { /* omit native error details */ }
      throw new Fault('storage');
    },
  };
}
