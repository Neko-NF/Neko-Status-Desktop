import { createHash, randomUUID } from 'node:crypto';
import { closeSync, createReadStream, fstatSync, lstatSync, openSync, promises as disk, readSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative } from 'node:path';
import { CHANNELS, electronAsset as filename, emptyUpdate, type Channel, type PackageRoute, type Update } from '../shared/model';
import { Fault, record } from '../shared/validate';
import type { PackageCheck } from '../shared/view';

const repository = 'Neko-NF/Neko-Status-Desktop';
const releases = 'https://api.github.com/repos/' + repository + '/releases?per_page=30';
const releasePage = 'https://github.com/' + repository + '/releases';
const downloads = releasePage + '/download/';
type Package = 'zip' | 'exe';
const maxPackage = 512 * 1024 * 1024;
type Action = 'checkUpdate' | 'download' | 'install' | 'rollback';
type Artifact = { version: string; url: string; size: number; digest: string };
type Plan = { channel: Channel; next?: Artifact; previous?: Artifact; verified: boolean };

export interface UpdatePlatform {
  version: string;
  readonly manualPackage?: Package;
  fetch(path: string, options: RequestInit): Promise<Response>;
  // Only an explicitly injected installer can use the installed-copy cache.
  readonly installer?: {
    verify(file: string, digest: string, launch: boolean, signal: AbortSignal, version: string): Promise<void>;
  };
}

// The marker only changes the kind of asset we look for. A marker (even an
// exact copy) can never confer signing, downloading or execution privileges.
export function packageRoute(executable: string, local: string | undefined): PackageRoute {
  if (!isAbsolute(executable)) return 'uncertain';
  const root = dirname(executable);
  const marker = join(root,'neko-electron.install');
  if (!local || !isAbsolute(local) ||
      relative(join(local,'Programs','Neko Next Electron','NekoNextElectron.exe'),executable) !== '') {
    // Treat copied installs, short paths and an unresolved LOCALAPPDATA
    // conservatively. Only an unmarked ordinary directory is a ZIP.
    if (basename(dirname(root)).toLowerCase() === 'programs' &&
        basename(root).toLowerCase() === 'neko next electron') return 'uncertain';
    try { lstatSync(marker); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'zip';
    }
    return 'uncertain';
  }
  const expected = Buffer.from('com.koirin.neko.next.electron/1');
  try {
    if (!lstatSync(root).isDirectory() || !lstatSync(marker).isFile()) return 'uncertain';
    const fd = openSync(marker,'r');
    try {
      const file = fstatSync(fd);
      if (!file.isFile() || file.nlink !== 1 || file.size !== expected.length) return 'uncertain';
      const data = Buffer.alloc(expected.length + 1);
      const bytes = readSync(fd,data,0,data.length,0);
      if (bytes === expected.length && data.subarray(0,bytes).equals(expected)) return 'setup';
    } finally { closeSync(fd); }
  } catch { /* the expected installation path cannot be verified */ }
  return 'uncertain';
}

export const electronCatalog = (route: PackageRoute): UpdatePlatform => ({
  version: NEKO_VERSION,
  manualPackage: route === 'setup' ? 'exe' : 'zip',
  fetch: (url, init) => fetch(url, init),
});

// User-selected files stay in the main process. Hash a bounded stream from
// one open handle. This comparison never creates a trusted install plan.
export async function comparePackage(file: string, format: Package, proof: NonNullable<Update['proof']>,
  signal: AbortSignal): Promise<PackageCheck> {
  if (signal.aborted) return 'cancelled';
  // Network drives can keep a single OS read pending beyond a deadline.
  // Detach the view immediately. The pending call will close its handle on
  // return and must never schedule a new read after cancellation.
  const stop = Promise.withResolvers<PackageCheck>();
  const cancel = () => stop.resolve('cancelled');
  signal.addEventListener('abort',cancel,{once:true});
  try { return await Promise.race([stop.promise, compareBytes(file,format,proof,signal)]); }
  finally { signal.removeEventListener('abort',cancel); }
}

async function compareBytes(file: string, format: Package, proof: NonNullable<Update['proof']>,
  signal: AbortSignal): Promise<PackageCheck> {
  if (!Number.isSafeInteger(proof.bytes) || proof.bytes <= 0 || proof.bytes > maxPackage ||
      !/^[0-9a-f]{64}$/.test(proof.digest)) return 'stale';
  if (!file.toLowerCase().endsWith('.' + format)) return 'different';
  try {
    if (signal.aborted) return 'cancelled';
    if (!(await disk.lstat(file)).isFile()) return 'unreadable';
    signal.throwIfAborted();
    const input = await disk.open(file,'r');
    try {
      signal.throwIfAborted();
      const before = await input.stat();
      if (!before.isFile()) return 'unreadable';
      if (before.size !== proof.bytes) return 'different';
      const hash = createHash('sha256');
      const buffer = Buffer.allocUnsafe(128 * 1024);
      let total = 0;
      while (total < proof.bytes) {
        signal.throwIfAborted();
        const { bytesRead } = await input.read(buffer,0,Math.min(buffer.length,proof.bytes-total),total);
        if (!bytesRead) return 'different';
        hash.update(buffer.subarray(0,bytesRead));
        total += bytesRead;
      }
      signal.throwIfAborted();
      const after = await input.stat();
      signal.throwIfAborted();
      const path = await disk.lstat(file);
      if (signal.aborted) return 'cancelled';
      return after.size === before.size && after.mtimeMs === before.mtimeMs && path.isFile() &&
        path.dev === after.dev && path.ino === after.ino && path.size === after.size && path.mtimeMs === after.mtimeMs &&
        hash.digest('hex') === proof.digest ? 'match' : 'different';
    } finally { await input.close(); }
  } catch { return signal.aborted ? 'cancelled' : 'unreadable'; }
}

function integrity(condition: unknown): asserts condition {
  if (!condition) throw new Fault('integrity');
}

// A local development alpha can move onto a published channel. Never consume an alpha tag.
function rank(version: string, local = false): number[] | null {
  const parts = /^(0|[1-9]\d{0,4})\.(0|[1-9]\d{0,4})\.(0|[1-9]\d{0,4})(?:-(alpha|nightly|beta)\.([1-9]\d{0,7}))?$/u.exec(version);
  if (!parts || (!local && parts[4] === 'alpha')) return null;
  const core = parts.slice(1, 4).map(Number);
  if (core.some(n => n > 65535)) return null;
  if (parts[4] === 'nightly') {
    const ymd = parts[5]!;
    if (ymd.length !== 8 || new Date(Date.UTC(+ymd.slice(0, 4), +ymd.slice(4, 6) - 1, +ymd.slice(6)))
      .toISOString().slice(0, 10).replaceAll('-', '') !== ymd) return null;
  }
  return [...core, ['alpha','nightly','beta','stable'].indexOf(parts[4] ?? 'stable'), Number(parts[5] ?? 0)];
}

function compare(a: number[], b: number[]) {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i]! - b[i]!;
  return 0;
}

export function releaseDestination(update: Update): string | undefined {
  if (update.phase !== 'manual' || !update.proof || !update.version || !rank(update.version)) return;
  return releasePage + '/tag/v' + update.version;
}

function catalog(input: unknown, channel: Channel, format: Package) {
  integrity(Array.isArray(input) && input.length <= 30);
  const found = new Map<string, { order: number[]; assets: Record<string, unknown>[] }>();
  for (const release of input) {
    if (!record(release) || release.draft !== false || typeof release.tag_name !== 'string' ||
        !release.tag_name.startsWith('v') || !Array.isArray(release.assets)) continue;
    const version = release.tag_name.slice(1);
    const order = rank(version);
    if (!order || release.prerelease !== version.includes('-') ||
        order[3]! < ({ stable: 3, beta: 2, nightly: 1 })[channel]) continue;
    const assets = release.assets.filter(record).filter(a => a.name === filename(version, format));
    if (assets.length) {
      integrity(!found.has(version));
      found.set(version, { order, assets });
    }
  }
  function artifact(version: string): Artifact | undefined {
    const match = found.get(version);
    if (!match) return;
    const asset = match.assets[0]!;
    const url = downloads + 'v' + version + '/' + filename(version, format);
    integrity(match.assets.length === 1 && asset.state === 'uploaded' && asset.browser_download_url === url &&
      typeof asset.size === 'number' && Number.isSafeInteger(asset.size) && asset.size > 0 && asset.size <= maxPackage &&
      typeof asset.digest === 'string' && /^sha256:[a-f0-9]{64}$/u.test(asset.digest));
    return { version, size: asset.size, url, digest: asset.digest.slice(7) };
  }
  const sorted = [...found.entries()].sort((a, b) => compare(b[1].order, a[1].order));
  function pick(current: number[], direction: 'latest' | 'previous') {
    const match = sorted.find(([, item]) => direction === 'latest'
      ? compare(item.order, current) > 0 : compare(item.order, current) < 0);
    return match && artifact(match[0]);
  }
  return { artifact, pick };
}

async function receive(platform: UpdatePlatform, path: string, signal: AbortSignal,
  size: number | null, consume: (value: Uint8Array) => Promise<void>) {
  const limit = size ?? 2 * 1024 * 1024;
  let response: Response | undefined;
  try {
    for (let hop = 0; ; hop++) {
      signal.throwIfAborted();
      response = await platform.fetch(path, {
        redirect: 'manual', credentials: 'omit', cache: 'no-store', signal,
        headers: { Accept: size ? 'application/octet-stream' : 'application/vnd.github+json' },
      });
      integrity(response.url === path && !response.redirected);
      if (![301,302,303,307,308].includes(response.status)) break;
      const location = response.headers.get('location');
      integrity(size && hop === 0 && location &&
        /^https:\/\/(?:release-assets|objects)\.githubusercontent\.com\/github-production-release-asset(?:-[\da-f]+)?\/\d+\/[\w-]+(?:\?[^#\s]*)?$/u.test(location));
      await response.body?.cancel();
      path = location;
    }
    if (response.status === 429 || response.status === 403) throw new Fault('limited');
    if (response.status >= 500) throw new Fault('offline');
    integrity(response.status === 200 && response.body && Number(response.headers.get('content-length')) <= limit);
    if (!size) integrity(/^application\/(?:json|vnd\.github\+json)(?:;|$)/iu.test(response.headers.get('content-type') ?? ''));
    const reader = response.body.getReader();
    let bytes = 0;
    try {
      while (true) {
        const { value, done } = await reader.read();
        signal.throwIfAborted();
        if (done) break;
        integrity((bytes += value.byteLength) <= limit);
        await consume(value);
      }
      integrity(bytes > 0 && (size === null || bytes === size));
    } finally { reader.releaseLock(); }
  } catch (error) {
    await response?.body?.cancel().catch(() => {});
    throw error instanceof Fault ? error : new Fault('offline');
  }
}

export class Updater {
  private readonly root: string;
  private readonly installer: UpdatePlatform['installer'];
  private operation?: AbortController;
  private plan?: Plan;
  private stopped = false;
  constructor(folder: string, private readonly windows: boolean, private readonly notify: (state: Update) => void,
    private readonly platform: UpdatePlatform = electronCatalog('zip')) {
    this.root = join(folder, 'electron-updates');
    this.installer = Object.hasOwn(platform, 'installer') && typeof platform.installer?.verify === 'function'
      ? platform.installer : undefined;
  }

  clear() {
    this.operation?.abort();
    this.operation = undefined;
    this.plan = undefined;
    if (!this.stopped) this.notify(emptyUpdate());
  }
  stop() { this.stopped = true; this.clear(); }

  private file(asset: Artifact) { return join(this.root, filename(asset.version, 'exe')); }
  private receipt(version: string) { return join(this.root, 'installed-' + version + '.json'); }

  private async verify(asset: Artifact, signal: AbortSignal, launch = false, file = this.file(asset)) {
    if (!this.installer) throw new Fault('unavailable');
    integrity(!launch || file === this.file(asset));
    const meta = await disk.lstat(file).catch(() => null);
    integrity(meta?.isFile() && meta.nlink === 1 && meta.size === asset.size && (await disk.lstat(this.root)).isDirectory());
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(file, { signal })) hash.update(chunk);
    integrity(hash.digest('hex') === asset.digest);
    signal.throwIfAborted();
    await this.installer.verify(file, asset.digest, launch, signal, asset.version);
  }

  private async check(channel: Channel, signal: AbortSignal): Promise<Plan | { manual: Artifact | undefined }> {
    const version = this.platform.version;
    const current = rank(version, true);
    integrity(current);
    const chunks: Uint8Array[] = [];
    await receive(this.platform, releases, signal, null, async bytes => { chunks.push(bytes); });
    let data: unknown;
    try { data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))); }
    catch { throw new Fault('integrity'); }
    const list = catalog(data, channel, this.installer ? 'exe' : this.platform.manualPackage ?? 'zip');
    const next = list.pick(current, 'latest');
    // A version lookup must not open a receipt or even stat cached files.
    if (!this.installer) return { manual: next };
    let previous: Artifact | undefined;
    // A receipt names the prior local version, never an executable path or a trusted digest.
    // Require both versions in the authoritative catalog and revalidate the old installer.
    try {
      const receipt = this.receipt(version);
      const stat = await disk.lstat(receipt);
      integrity(stat.isFile() && stat.size < 1024 && (await disk.lstat(this.root)).isDirectory());
      const item: unknown = JSON.parse(await disk.readFile(receipt, 'utf8'));
      integrity(record(item) && item.to === version && typeof item.from === 'string' &&
        item.digest === list.artifact(version)?.digest && typeof item.digest === 'string');
      const prior = list.pick(current, 'previous');
      integrity(prior && prior.version === item.from);
      await this.verify(prior, signal);
      previous = prior;
    } catch { signal.throwIfAborted(); }
    let verified = false;
    if (next) {
      try { await this.verify(next, signal); verified = true; }
      catch { signal.throwIfAborted(); } // No acceptable cache. Offer a fresh download.
    }
    return { channel, next, previous, verified };
  }

  private async download(asset: Artifact, signal: AbortSignal) {
    await disk.mkdir(this.root, { recursive: true, mode: 0o700 });
    integrity((await disk.lstat(this.root)).isDirectory());
    const temporary = join(this.root, '.partial-' + randomUUID() + '.exe');
    const file = await disk.open(temporary, 'wx', 0o600);
    try {
      try {
        await receive(this.platform, asset.url, signal, asset.size, async chunk => {
          try { await file.writeFile(chunk); } catch { throw new Fault('storage'); }
        });
        await file.sync();
      } finally { await file.close(); }
      await this.verify(asset, signal, false, temporary);
      signal.throwIfAborted();
      await disk.rename(temporary, this.file(asset));
    } finally { await disk.unlink(temporary).catch(() => {}); }
  }

  private async install(asset: Artifact, signal: AbortSignal) {
    // The marker only becomes usable on a subsequent launch of the exact target release.
    // A failed upgrade leaves the current version's rollback receipt untouched.
    const receipt = this.receipt(asset.version);
    const temp = receipt + '.' + randomUUID();
    try {
      integrity((await disk.lstat(this.root)).isDirectory());
      const transition = { from: this.platform.version, to: asset.version, digest: asset.digest };
      await disk.writeFile(temp, JSON.stringify(transition), { flag: 'wx', mode: 0o600, flush: true });
      signal.throwIfAborted();
      await this.verify(asset, signal, true);
      // Windows now owns the installer. A missing receipt disables rollback, but
      // must not prevent the host from exiting or cause a second launch.
      await disk.rename(temp, receipt).catch(() => {});
    } finally { await disk.unlink(temp).catch(() => {}); }
  }

  async run(action: Action, channel: Channel): Promise<void> {
    if (this.stopped) throw new Fault('cancelled');
    if (this.operation) throw new Fault('busy');
    if (action !== 'checkUpdate' && !this.installer) throw new Fault('unavailable');
    const controller = this.operation = new AbortController();
    const deadline = AbortSignal.timeout(action === 'download' ? 300_000 : 60_000);
    const signal = AbortSignal.any([controller.signal, deadline]);
    const publish = (phase: Update['phase'], issue: Update['issue'] = null) =>
      this.notify({ phase, version: this.plan?.next?.version ?? null, issue, rollback: !!this.plan?.previous });
    try {
      if (!this.windows) throw new Fault('unavailable');
      if (!CHANNELS.includes(channel)) throw new Fault('invalid');
      if (action === 'checkUpdate') {
        this.plan = undefined;
        publish('checking');
        const plan = await this.check(channel, signal);
        signal.throwIfAborted();
        if ('manual' in plan) {
          const asset = plan.manual;
          this.notify({ ...emptyUpdate(), phase: 'manual', version: asset?.version ?? null,
            ...(asset ? { proof: { digest: asset.digest, bytes: asset.size } } : {}) });
          return;
        }
        this.plan = plan;
        publish(plan.verified ? 'verified' : plan.next ? 'available' : 'current');
        return;
      }
      const plan = this.plan;
      if (plan && plan.channel !== channel) throw new Fault('stale');
      if (action === 'download' && plan?.next && !plan.verified) {
        publish('downloading');
        await this.download(plan.next, signal);
        signal.throwIfAborted();
        plan.verified = true;
        publish('verified');
      } else if (action === 'install' && plan?.verified && plan.next) {
        await this.install(plan.next, signal);
        this.stop(); // Host performs its normal coordinated shutdown after successful handoff.
      } else if (action === 'rollback' && plan?.previous) {
        await this.verify(plan.previous, signal, true);
        this.stop();
      } else throw new Fault('unavailable');
    } catch (error) {
      if (controller.signal.aborted) throw new Fault('cancelled');
      const fault = deadline.aborted ? new Fault('timeout') : error instanceof Fault ? error : new Fault('storage');
      this.plan = undefined;
      publish('failed', fault.issue);
      throw fault;
    } finally {
      if (this.operation === controller) this.operation = undefined;
    }
  }
}
