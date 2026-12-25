// Windows x64 only. Bind a fixed list of Win32 functions in the main process.
// No FFI handle, file path, window text or pixels cross into the renderer.
import { win32 } from 'node:path';
import type { LibraryHandle } from 'koffi';
import type { Snapshot } from '../shared/model';
import { Fault } from '../shared/validate';
import { observe, type CaptureSource, type Thumbnail } from './privacy';

type API = typeof import('koffi');
type Raw = number | bigint;
const bad = (handle: Raw) => !handle || BigInt.asIntN(64, BigInt(handle)) === -1n;
const wide = (buffer: Buffer) => buffer.toString('utf16le').split('\0', 1)[0] ?? '';
function exactText(buffer: Buffer, units: number) {
  if (units < 1 || units >= buffer.length / 2 || buffer.readUInt16LE(units * 2) !== 0) return null;
  const text = buffer.toString('utf16le', 0, units * 2);
  return /[\0\p{Cs}]/u.test(text) ? null : text;
}
function executable(path: Buffer, units: number) {
  const full = exactText(path, units);
  if (!full || !win32.isAbsolute(full) || /[\p{Cc}]/u.test(full) || /[\\/]$/.test(full)) return null;
  const { root, base } = win32.parse(full);
  if (root.length < 3 || /[<>:"|?*]/u.test(full.slice(root.length)) || /[\\/]\.{1,2}(?:[\\/]|$)/u.test(full)) return null;
  return base;
}
const K = 'uintptr_t';
const ERROR_NO_MORE_FILES = 18;
const legacyImage = /^(?:NekoPresenceAgent|NekoStatus|NekoStatusDev)\.exe$/i;
function binding(dll: LibraryHandle, name: string, result: string, ...args: string[]) {
  return dll.func('__stdcall', name, result, args);
}

export interface Win {
  previous(): Snapshot['previous'];
  power(): { ac: boolean | null; battery: number | null };
  locked(): boolean;
  foreground: CaptureSource['foreground'];
  thumbnail(): Thumbnail;
  claim(): boolean;
  release(): void;
}

export function windows(ffi: API): Win {
  if (process.platform !== 'win32' || process.arch !== 'x64') throw new Fault('unavailable');
  const core = ffi.load('kernel32.dll'), user = ffi.load('user32.dll');
  const powerStatus = binding(core, 'GetSystemPowerStatus', 'int', 'void *');
  const close = binding(core, 'CloseHandle', 'int', K);
  const create = binding(core, 'CreateMutexW', K, 'void *', 'int', 'str16');
  const wait = binding(core, 'WaitForSingleObject', 'uint32', K, 'uint32');
  const release = binding(core, 'ReleaseMutex', 'int', K);
  const list = binding(core, 'CreateToolhelp32Snapshot', K, 'uint32', 'uint32');
  const first = binding(core, 'Process32FirstW', 'int', K, 'void *');
  const next = binding(core, 'Process32NextW', 'int', K, 'void *');
  const setLastError = binding(core, 'SetLastError', 'void', 'uint32');
  const lastError = binding(core, 'GetLastError', 'uint32');
  const reg = binding(ffi.load('advapi32.dll'), 'RegGetValueW', 'int',
    K, 'str16', 'str16', 'uint32', 'void *', 'void *', 'void *');
  const input = binding(user, 'OpenInputDesktop', K, 'uint32', 'int', 'uint32');
  const desktopInfo = binding(user, 'GetUserObjectInformationW', 'int', K, 'int', 'void *', 'uint32', 'void *');
  const closeDesktop = binding(user, 'CloseDesktop', 'int', K);
  const front = binding(user, 'GetForegroundWindow', K);
  const owner = binding(user, 'GetWindowThreadProcessId', 'uint32', K, 'void *');
  const length = binding(user, 'GetWindowTextLengthW', 'int', K);
  const caption = binding(user, 'GetWindowTextW', 'int', K, 'void *', 'int');
  const open = binding(core, 'OpenProcess', K, 'uint32', 'int', 'uint32');
  const nameOf = binding(core, 'QueryFullProcessImageNameW', 'int', K, 'uint32', 'void *', 'void *');
  function focus() {
    const hwnd = front();
    if (bad(hwnd)) return null;
    const ownerId = Buffer.alloc(4);
    const tid = owner(hwnd, ownerId), pid = ownerId.readUInt32LE();
    if (!tid || !pid || pid === process.pid) return null;
    return { hwnd, pid, tid };
  }
  let mutex: Raw = 0;
  let takeThumbnail: ReturnType<typeof makeCapture> | null = null;

  return {
    claim() {
      if (mutex) return true;
      const lock = create(null, 0, 'Local\\NekoDesktopNext-v2');
      if (bad(lock)) return false;
      // WAIT_OBJECT_0 or abandoned. Keep ownership until normal process exit.
      if (![0, 0x80].includes(wait(lock, 0))) { close(lock); return false; }
      mutex = lock;
      return true;
    },
    release() {
      if (mutex) { release(mutex); close(mutex); mutex = 0; }
    },
    power() {
      const bytes = Buffer.alloc(12); // SYSTEM_POWER_STATUS
      if (!powerStatus(bytes)) return { ac: null, battery: null };
      const ac = bytes[0] === 1 ? true : bytes[0] === 0 ? false : null;
      return { ac, battery: bytes[2]! <= 100 && !(bytes[1]! & 128) ? bytes[2]! : null };
    },
    previous() {
      // Keep no process inventory. Compare fixed legacy binary names only.
      const handle = list(2, 0); // TH32CS_SNAPPROCESS
      if (bad(handle)) return 'unknown';
      let closed: number;
      try {
        const row = Buffer.alloc(568); // PROCESSENTRY32W on x64
        const image = row.subarray(44, 564); // szExeFile[260], excluding trailing padding
        row.writeUInt32LE(row.length);
        if (!first(handle, row)) return 'unknown';
        do {
          const end = image.indexOf('\0', 0, 'utf16le');
          if (end < 0) return 'unknown';
          if (legacyImage.test(image.toString('utf16le', 0, end))) return 'running';
          // A stale end-of-list from an earlier scan must never prove absence.
          setLastError(0);
        } while (next(handle, row));
        // Koffi preserves Win32 LastError between synchronous calls. Read it
        // before CloseHandle or any other FFI call can overwrite it.
        if (lastError() !== ERROR_NO_MORE_FILES) return 'unknown';
      } finally { closed = close(handle); }
      if (!closed) return 'unknown';
      for (const name of ['NekoStatusPresenceAgent', 'NekoStatusPresenceAgentDev',
        'com.koirin.neko-status', 'com.koirin.neko-status.dev']) {
        // HKEY_CURRENT_USER is a sign-extended predefined handle. Ask only for existence.
        const code = reg(0xffffffff80000001n, 'Software\\Microsoft\\Windows\\CurrentVersion\\Run',
          name, 0xffff, null, null, null);
        if (code === 0) return 'configured';
        if (code !== 2 && code !== 3) return 'unknown';
      }
      return 'clear';
    },
    locked() {
      const desktop = input(0, 0, 1); // DESKTOP_READOBJECTS
      if (bad(desktop)) return true;
      const bytes = Buffer.alloc(512);
      try {
        return !desktopInfo(desktop, 2, bytes, bytes.length, Buffer.alloc(4)) || wide(bytes).toLowerCase() !== 'default';
      } finally { closeDesktop(desktop); }
    },
    foreground(scope, first) {
      if (process.env.NEKO_NEXT_HOME !== undefined || (!scope.title && !scope.screen)) return null;
      const before = focus();
      if (!before) return null;
      const { hwnd, pid, tid } = before;
      const id = [hwnd, pid, tid].join(':');
      if (first && first.id !== id) return null;
      const unchanged = () => {
        const current = focus();
        return current && current.hwnd === hwnd && current.pid === pid && current.tid === tid;
      };
      const handle = open(0x1000, 0, pid); // PROCESS_QUERY_LIMITED_INFORMATION
      if (bad(handle)) return null;
      const path = Buffer.alloc(4096, 0xff), size = Buffer.alloc(4);
      try {
        size.writeUInt32LE(path.length / 2);
        if (!nameOf(handle, 0, path, size)) return null;
        const name = executable(path, size.readUInt32LE());
        if (!name) return null;
        const item = observe(scope, { id, name }, first, () => {
          if (!unchanged()) return null;
          const len = length(hwnd);
          if (len < 1 || len > 191) return '';
          if (!unchanged()) return null;
          const text = Buffer.alloc((len + 2) * 2, 0xff);
          try {
            return caption(hwnd, text, len + 2) === len ? exactText(text, len) : null;
          } finally { text.fill(0); }
        });
        return item && unchanged() ? item : null;
      } finally {
        path.fill(0);
        close(handle);
      }
    },
    thumbnail() {
      takeThumbnail ??= makeCapture(ffi, user);
      return takeThumbnail();
    },
  };
}

// Transfer the primary monitor directly into a small DIB. The original never
// becomes a JS object or a file. Release GDI objects on every partial failure.
function makeCapture(ffi: API, user: LibraryHandle) {
  const gdi = ffi.load('gdi32.dll');
  const metric = binding(user, 'GetSystemMetrics', 'int', 'int');
  const get = binding(user, 'GetDC', K, K);
  const put = binding(user, 'ReleaseDC', 'int', K, K);
  const make = binding(gdi, 'CreateCompatibleDC', K, K);
  const drop = binding(gdi, 'DeleteDC', 'int', K);
  const bitmap = binding(gdi, 'CreateCompatibleBitmap', K, K, 'int', 'int');
  const destroy = binding(gdi, 'DeleteObject', 'int', K);
  const select = binding(gdi, 'SelectObject', K, K, K);
  const mode = binding(gdi, 'SetStretchBltMode', 'int', K, 'int');
  const brush = binding(gdi, 'SetBrushOrgEx', 'int', K, 'int', 'int', 'void *');
  const copy = binding(gdi, 'StretchBlt', 'int', K,'int','int','int','int',K,'int','int','int','int','uint32');
  const read = binding(gdi, 'GetDIBits', 'int', K, K, 'uint32', 'uint32', 'void *', 'void *', 'uint32');
  return (): Thumbnail => {
    const width = 96, height = 60;
    const w = metric(0), h = metric(1);
    if (w < width || h < height) throw new Fault('unavailable');
    const desk = get(0);
    if (bad(desk)) throw new Fault('unavailable');
    let dc: Raw = 0, bmp: Raw = 0, original: Raw = 0;
    try {
      dc = make(desk); bmp = bitmap(desk, width, height);
      if (bad(dc) || bad(bmp)) throw new Fault('unavailable');
      original = select(dc, bmp);
      if (bad(original) || !mode(dc, 4) || !brush(dc, 0, 0, null) ||
          !copy(dc,0,0,width,height,desk,0,0,w,h,0xcc0020)) throw new Fault('unavailable');
      if (bad(select(dc, original))) throw new Fault('unavailable');
      original = 0;
      const pixels = Buffer.alloc(width * height * 4);
      const info = Buffer.alloc(44); // BITMAPINFO, 32-bit top-down BI_RGB
      info.writeUInt32LE(40);
      info.writeInt32LE(width, 4); info.writeInt32LE(-height, 8);
      info.writeUInt16LE(1, 12); info.writeUInt16LE(32, 14);
      if (read(dc,bmp,0,height,pixels,info,0) !== height) throw new Fault('unavailable');
      // The fourth byte of BI_RGB is reserved, not an alpha channel.
      for (let i = 3; i < pixels.length; i += 4) pixels[i] = 255;
      return { width, height, pixels };
    } finally {
      if (!bad(original)) select(dc, original);
      if (!bad(dc)) drop(dc);
      if (!bad(bmp)) destroy(bmp);
      put(0, desk);
    }
  };
}
