import {
  accessSync, closeSync, constants, fsyncSync, lstatSync, mkdirSync, openSync, readSync, realpathSync, renameSync,
  statSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { basename, dirname, join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  DEFAULT_ENDPOINT, DEFAULTS, INTERVALS, type Legacy, type MigrationReview, type MigrationSource,
  type Preferences, type Snapshot,
} from '../shared/model';
import { endpoint, Fault, record, validRule, validatePreferences, validateScope } from '../shared/validate';

export interface Profile {
  prefs: Preferences;
  endpoint: string;
  excluded: string[];
  migration: 'imported' | 'dismissed' | null;
  key: string | null;
}
export interface Readout {
  profile: Profile;
  legacy: Legacy;
  priorFeatures: Snapshot['priorFeatures'];
  warning: boolean;
  storageBlocked: boolean;
  locked: boolean;
}
export interface Vault {
  encrypt(secret: string): Buffer;
  decrypt(bytes: Buffer): string;
}

// A credential backend may be temporarily inaccessible. Never substitute a
// plaintext store. Existing ciphertext remains locked until access returns.
export function availableVault(storage: Pick<Electron.SafeStorage, 'isEncryptionAvailable' | 'encryptString' | 'decryptString'>): Vault | null {
  try {
    if (storage.isEncryptionAvailable()) return {
      encrypt: secret => storage.encryptString(secret),
      decrypt: bytes => storage.decryptString(bytes),
    };
  } catch { /* permit local use without saving credentials */ }
  return null;
}

type Settings = Omit<Profile, 'key'>;
type Stored = Settings & { version: 1; protectedKey: string | null };
type LegacySource = Pick<Readout, 'legacy' | 'priorFeatures'> & {
  source: MigrationSource;
  inspected: [string, string][];
  prefs?: Partial<Preferences>;
  excluded?: string[];
};
type FileData = ({ state: 'missing' | 'damaged' | 'ambiguous' | 'unreadable' } | { state: 'ok'; value: unknown })
  & { revision?: string };

function revision(bytes: Buffer) {
  return createHash('sha256').update(bytes).digest('hex');
}

const MAX_PROFILE = 128 * 1024;
const MAX_LEGACY = 4 * 1024 * 1024;
const MAX_DEPTH = 128;
const MAX_ENTRIES = 65_536;
const DEFAULT_PROFILE = (): Profile => ({
  prefs: { ...DEFAULTS }, endpoint: DEFAULT_ENDPOINT, excluded: [], migration: null, key: null,
});
const fields: (keyof Settings)[] = ['prefs', 'endpoint', 'excluded', 'migration'];
const oldFields = [
  'themeMode', 'reportInterval', 'privacyRules', 'serverMode', 'serverUrlLocal', 'serverUrlProd',
  'enableActivityFeature', 'enableActivityPublishing', 'enableActivitySnapshots', 'enableActivityBackground',
  'enableScreenshot', 'enableExperimentalStreamEntry', 'streamConfig', 'diagnosticsImprovementEnabled',
  'enableExperimentalUiLabEntry', 'enableExperimentalCurveLoaders', 'uiAppearanceProfile',
  'enableAutoStart', 'enableAutoServiceStart', 'deviceKey', '_secure',
];

// JSON.parse drops earlier members before a reviver can inspect them. Scan
// delimiters first, with a separate name set per object. Only JSON.parse
// decodes escapes and validates the document. No recursion or value copies.
function unambiguous(text: string): boolean {
  const scopes: (Set<string> | null)[] = [];
  let entries = 0;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (char === '{' || char === '[' || char === ',') {
      // One opening delimiter plus each comma bounds every container's size.
      if (++entries > MAX_ENTRIES) return false;
      if (char === ',') continue;
      if (scopes.length >= MAX_DEPTH) return false;
      scopes.push(char === '{' ? new Set() : null);
    } else if (char === '}' || char === ']') {
      scopes.pop();
    } else if (char === '"') {
      const start = i;
      while (++i < text.length) {
        if (text[i] === '\\') i++;
        else if (text[i] === '"') break;
      }
      const names = scopes.at(-1);
      if (!names) continue;
      let next = i + 1;
      while (text[next] === ' ' || text[next] === '\t' || text[next] === '\r' || text[next] === '\n') next++;
      if (text[next] !== ':') continue;
      const name: string = JSON.parse(text.slice(start, i + 1));
      if (names.has(name)) return false;
      names.add(name);
    }
  }
  return true;
}

// Reads never restore, rewrite or quarantine a file. In particular, opening the
// new client does not mutate a legacy profile needed by a rollback installation.
function readFile(file: string, limit: number, stampOnly = false): FileData {
  try {
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (!stat) return { state: 'missing' };
    if (!stat.isFile() || stat.size > limit) return { state: 'unreadable' };
    // Bound the read even if the legacy writer replaces the file after stat.
    const bytes = Buffer.alloc(stat.size + 1);
    const fd = openSync(file, 'r');
    try {
      let used = 0;
      while (used < bytes.length) {
        const count = readSync(fd, bytes, used, bytes.length - used, null);
        if (count === 0) break;
        used += count;
      }
      if (used !== stat.size) return { state: 'unreadable' };
      const body = bytes.subarray(0, used);
      const stamp = revision(body);
      if (stampOnly) return { state:'ok', value:null, revision:stamp };
      let text: string;
      try { text = new TextDecoder('utf-8', { fatal: true }).decode(body); }
      catch { return { state:'unreadable', revision:stamp }; }
      try {
        if (!unambiguous(text)) return { state: 'ambiguous', revision: stamp };
        return { state: 'ok', value: JSON.parse(text), revision: stamp };
      } catch { return { state: 'damaged', revision: stamp }; }
    } finally {
      bytes.fill(0);
      closeSync(fd);
    }
  } catch {
    return { state: 'unreadable' };
  }
}

function exact(input: unknown, keys: string[]): asserts input is Record<string, unknown> {
  if (!record(input) || Object.keys(input).length !== keys.length || !keys.every(k => Object.hasOwn(input, k))) {
    throw new Fault('storage');
  }
}

function settings(input: Record<string, unknown>, unpaired: boolean): Settings {
  validatePreferences(input.prefs);
  const scope = { title: false, screen: false, excluded: input.excluded };
  validateScope(scope);
  if (input.migration !== 'imported' && input.migration !== 'dismissed' && input.migration !== null) {
    throw new Fault('storage');
  }
  return {
    prefs: { ...input.prefs },
    // Empty is the only destination-free representation. It is confined to
    // local profiles with no key. IPC and network origins remain mandatory.
    endpoint: unpaired && input.endpoint === '' ? '' : endpoint(input.endpoint),
    excluded: [...scope.excluded], migration: input.migration,
  };
}

interface Copy {
  present: boolean;
  revision?: string;
  blocked: boolean;
  locked: boolean;
  stored?: Stored;
  rules?: string[];
  needsBackup?: boolean;
}

function load(file: string): Copy {
  const input = readFile(file, MAX_PROFILE);
  const copy: Copy = {
    present: input.state !== 'missing', revision: input.revision, locked: false,
    blocked: input.state === 'unreadable' || input.state === 'ambiguous',
  };
  if (input.state !== 'ok') return copy;
  // Valid JSON with a different root type is an unknown format, not a
  // truncated v1 record. It could still contain a user's exclusions.
  if (!record(input.value)) return { ...copy, blocked: true };
  const data = input.value;
  copy.locked = data.protectedKey != null;
  try {
    exact(data, [...fields, 'version', 'protectedKey']);
    if (data.prefs !== null) exact(data.prefs, Object.keys(DEFAULTS));
    if (data.version !== 1 || (data.protectedKey !== null && typeof data.protectedKey !== 'string')) {
      throw new Fault('storage');
    }
    try {
      copy.stored = { version: 1, ...settings(data, data.protectedKey === null), protectedKey: data.protectedKey };
      copy.locked = false;
    } catch {
      // An invalid preference or endpoint cannot authorize a credential.
      // Only an independently valid exclusion list crosses this boundary.
      if (!Array.isArray(data.excluded)) copy.needsBackup = true;
      else {
        const scope = { title: false, screen: false, excluded: data.excluded };
        validateScope(scope);
        copy.rules = scope.excluded;
      }
    }
  } catch {
    copy.blocked = true;
  }
  return copy;
}

function defaults(): Stored {
  return { version: 1, prefs: { ...DEFAULTS }, endpoint: DEFAULT_ENDPOINT, migration: null, excluded: [], protectedKey: null };
}

// A complete primary is authoritative. Merging an older backup into it
// would resurrect exclusions the user intentionally removed.
function resolveCopies(primary: Copy, backup: Copy) {
  const result = {
    source: primary.stored, blocked: primary.blocked || backup.blocked,
    revision: primary.revision ?? '',
  };
  if (primary.stored) return result;
  result.revision += '/' + (backup.revision ?? '');
  result.blocked ||= !!backup.needsBackup || (!!primary.needsBackup && !backup.stored);
  if (backup.stored) result.source = { ...backup.stored, protectedKey: null };
  if (!result.blocked && (primary.rules || backup.rules)) {
    const safe = result.source ?? defaults();
    try {
      const excluded = combineRules(primary.rules ?? [], backup.rules ?? safe.excluded);
      result.source = { ...safe, excluded };
    } catch { result.blocked = true; }
  }
  // A recovered destination is not a user choice. Even a default origin
  // would become a trusted prefill after an unrelated preferences write.
  // A genuine first launch is the only empty store that gets the default.
  if (!result.blocked && (primary.present || backup.present)) {
    result.source = { ...(result.source ?? defaults()), endpoint:'', protectedKey:null };
  }
  return result;
}

function validKey(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 2048 && /^[!-~]+$/u.test(value);
}

function protect(vault: Vault | null, origin: string, key: string | null): string | null {
  if (key === null) return null;
  if (!vault || !validKey(key)) throw new Fault('secret');
  // A ciphertext copied alongside a different public origin must not authorize
  // the old credential at that destination. Only a device key is remembered.
  const payload = JSON.stringify([1, origin, key]);
  try {
    const bytes = vault.encrypt(payload);
    if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.equals(Buffer.from(payload))
      || vault.decrypt(bytes) !== payload) throw new Fault('secret');
    return bytes.toString('base64');
  } catch {
    throw new Fault('secret');
  }
}

function reveal(vault: Vault | null, origin: string, encoded: string): string {
  if (!vault) throw new Fault('secret');
  const bytes = Buffer.from(encoded, 'base64');
  if (!bytes.length || bytes.toString('base64') !== encoded) throw new Fault('secret');
  const plaintext = vault.decrypt(bytes);
  if (bytes.equals(Buffer.from(plaintext))) throw new Fault('secret');
  const payload: unknown = JSON.parse(plaintext);
  if (!Array.isArray(payload) || payload.length !== 3 || payload[0] !== 1
    || payload[1] !== origin || !validKey(payload[2])) throw new Fault('secret');
  return payload[2];
}

interface Staged { revision: string; commit(): void; discard(): void }

function stage(file: string, value: Stored): Staged {
  const body = Buffer.from(JSON.stringify(value) + '\n');
  if (body.length > MAX_PROFILE) throw new Fault('storage');
  const temp = join(dirname(file), '.' + randomUUID() + '.tmp');
  const fd = openSync(temp, 'wx+', 0o600);
  let pending = true;
  function discard() {
    if (!pending) return;
    try { unlinkSync(temp); } catch { /* never mask the failed commit */ }
  }
  try {
    try {
      writeFileSync(fd, body);
      fsyncSync(fd);
      const check = Buffer.alloc(body.length + 1);
      let used = 0;
      while (used < check.length) {
        const count = readSync(fd, check, used, check.length - used, used);
        if (!count) break;
        used += count;
      }
      if (!body.equals(check.subarray(0, used))) throw new Fault('storage');
    } finally { closeSync(fd); }
    return {
      revision: revision(body),
      commit() { renameSync(temp, file); pending = false; },
      discard,
    };
  } catch (error) {
    discard();
    throw error;
  }
}

function unchanged(file: string, expected: string | undefined) {
  const current = readFile(file, MAX_PROFILE);
  if ((current.state !== 'missing' && !current.revision) || current.revision !== expected) throw new Fault('storage');
}

function atomicWrite(file: string, next: Stored, previous: Stored | undefined,
  primary: Copy, saved: Copy, beforeCommit?: () => void) {
  const replacement = stage(file, next);
  let recovery: Staged | undefined, fallback: Staged | undefined;
  try {
    if (previous) {
      // Never copy raw bytes or a credential. If the primary is locked,
      // restore its previous rules even when we loaded them from the backup.
      const backup = file + '.bak';
      const safe = { ...previous, endpoint: '', protectedKey: null };
      if (JSON.stringify(previous.excluded) !== JSON.stringify(next.excluded)) recovery = stage(backup, safe);
      fallback = stage(backup, { ...safe, excluded: next.excluded });
    }
    // Vault access and flushing the staged files can take long enough
    // for the credential or sharing form to lose its owner.
    unchanged(file, primary.revision);
    unchanged(file + '.bak', saved.revision);
    beforeCommit?.();
    fallback?.commit();
    try {
      if (fallback) {
        unchanged(file, primary.revision);
        unchanged(file + '.bak', fallback.revision);
        beforeCommit?.();
      }
      replacement.commit();
    }
    catch (error) {
      if (recovery && fallback) {
        unchanged(file + '.bak', fallback.revision);
        recovery.commit();
      }
      throw error;
    }
    return replacement.revision;
  } finally {
    replacement.discard();
    fallback?.discard();
    recovery?.discard();
  }
}

function formerFeatures(value: Record<string, unknown>): Readout['priorFeatures'] {
  const result: Readout['priorFeatures'] = [];
  const enabled = (...keys: string[]) => keys.some(k => value[k] === true);
  if (enabled('enableActivityFeature', 'enableActivityPublishing', 'enableActivityBackground', 'enableActivitySnapshots')) {
    result.push('activity');
  }
  if (enabled('enableScreenshot')) result.push('screen');
  const nested = record(value.streamConfig) && value.streamConfig.streamKey;
  const secure = record(value._secure) && record(value._secure.values) && value._secure.values.streamKey;
  if (enabled('enableExperimentalStreamEntry') || [nested, secure].some(v => typeof v === 'string' && v.length)) {
    result.push('stream');
  }
  if (enabled('diagnosticsImprovementEnabled')) result.push('diagnostics');
  if (enabled('enableExperimentalUiLabEntry', 'enableExperimentalCurveLoaders') || value.uiAppearanceProfile === 'quiet') {
    result.push('lab');
  }
  if (enabled('enableAutoStart', 'enableAutoServiceStart')) result.push('automatic');
  return result;
}

function combineRules(existing: string[], incoming: unknown): string[] {
  if (!Array.isArray(incoming)) throw new Fault('legacy');
  const result = [...existing];
  const seen = new Set(existing.map(rule => rule.toLowerCase()));
  for (const rule of incoming) {
    if (!validRule(rule)) throw new Fault('legacy');
    const folded = rule.toLowerCase();
    if (seen.has(folded)) continue;
    if (result.length >= 64) throw new Fault('legacy');
    seen.add(folded);
    result.push(rule);
  }
  return result;
}

function legacySource(files: string[]): LegacySource {
  const inspected: LegacySource['inspected'] = [];
  let damaged = false;
  for (const [index, primary] of files.entries()) {
    for (const file of [primary, primary + '.bak']) {
      const data = readFile(file, MAX_LEGACY);
      // Include missing and damaged *higher priority* files. A repaired
      // primary would supersede a backup even if the backup did not change.
      inspected.push([file, data.revision ?? data.state]);
      if (data.state === 'missing') continue;
      // Unlike a readable truncation, an unreadable or ambiguous file may
      // contain current exclusions absent from backups and other accounts.
      if (data.state === 'unreadable' || data.state === 'ambiguous') {
        return { legacy: 'damaged', source:'damaged', inspected, priorFeatures: [] };
      }
      const value = data.state === 'ok' ? data.value : null;
      if (!record(value) || !oldFields.some(key => Object.hasOwn(value, key))) {
        damaged = true;
        continue;
      }
      const prefs: Partial<Preferences> = {};
      const theme = value.themeMode;
      if (theme === 'dark' || theme === 'light' || theme === 'system') prefs.theme = theme;
      if (theme === 'auto') prefs.theme = 'system';
      const interval = INTERVALS.find(seconds => seconds === value.reportInterval);
      if (interval !== undefined) prefs.interval = interval;
      const priorFeatures = formerFeatures(value);
      try {
        const excluded = combineRules([], Object.hasOwn(value, 'privacyRules') ? value.privacyRules : []);
        const source = index === 0 ? (file === primary ? 'primary' : 'backup')
          : (file === primary ? 'other' : 'otherBackup');
        return { legacy: 'available', source, inspected, priorFeatures, prefs, excluded };
      } catch {
        // An older backup may omit a newly added exclusion. Never silently
        // import a partial list or move on to another account in this case.
        return { legacy: 'damaged', source:'damaged', inspected, priorFeatures };
      }
    }
  }
  return { legacy: damaged ? 'damaged' : 'none', source:damaged ? 'damaged' : 'missing', inspected, priorFeatures: [] };
}

function targetStamp(main: Copy, backup: Copy) {
  return (main.revision ?? '') + '/' + (backup.revision ?? '');
}

export class Store {
  private readonly file: string;
  private incomplete = false;
  private observed?: string;
  private pending?: { reviewId: string; context: number; target: string; inspected: LegacySource['inspected'] };
  constructor(folder: string, private readonly legacyFiles: string[], private readonly vault: Vault | null) {
    this.file = join(folder, 'profile.v1.json');
  }

  private current(refresh: boolean, expected?: string): Pick<Readout, 'profile' | 'warning' | 'locked'> & {target:string} {
    const main = load(this.file);
    const backup = load(this.file + '.bak');
    const { source, blocked, revision } = resolveCopies(main, backup);
    const target = targetStamp(main, backup);
    // A failed migration must not adopt a newer file on behalf of an
    // earlier session snapshot that may still issue a forget command.
    if (!refresh && this.observed !== undefined && this.observed !== revision) {
      this.incomplete = true;
      throw new Fault('storage');
    }
    this.incomplete ||= blocked;
    if (expected !== undefined && this.incomplete) throw new Fault('storage');
    if (expected !== undefined && expected !== target) throw new Fault('stale');
    this.observed = revision;
    const locked = main.locked;
    if (!source) return {
      profile: DEFAULT_PROFILE(), warning: this.incomplete || main.present || backup.present, locked, target,
    };
    const { prefs, endpoint: origin, excluded, migration, protectedKey } = source;
    const profile: Profile = { prefs, endpoint: origin, excluded, migration, key: null };
    if (main.stored && protectedKey !== null) {
      try { profile.key = reveal(this.vault, origin, protectedKey); }
      catch { return { profile, warning: true, locked: true, target }; }
    }
    return { profile, warning: !main.stored || this.incomplete, locked, target };
  }

  read(): Readout {
    const { profile, warning, locked } = this.current(true);
    const storageBlocked = this.storageBlocked;
    if (profile.migration) return { profile, warning, storageBlocked, locked, legacy: profile.migration, priorFeatures: [] };
    const old = legacySource(this.legacyFiles);
    return { profile, locked, storageBlocked, warning, legacy: old.legacy, priorFeatures: old.priorFeatures };
  }

  get storageBlocked() { return this.incomplete; }

  // Pairing always commits an authoritative primary, even for a session-only
  // key. Verify only its bytes, never decrypt again or adopt a replacement
  // while a window still has the old identity and exclusion list.
  grantCurrent(): boolean {
    if (this.incomplete) return false;
    const file = readFile(this.file, MAX_PROFILE, true);
    if (file.state === 'ok' && file.revision && file.revision === this.observed) return true;
    this.incomplete = true;
    return false;
  }

  private checkTargets() {
    // Resolve parent aliases too, even before the target file exists.
    const identity = (file: string) => {
      try { return realpathSync.native(file).toLowerCase(); }
      catch {
        try { return join(realpathSync.native(dirname(file)), basename(file)).toLowerCase(); }
        catch { return resolve(file).toLowerCase(); }
      }
    };
    const files = [this.file, this.file + '.bak'].map(identity);
    if (this.legacyFiles.some(file => [file, file + '.bak'].some(f => files.includes(identity(f))))) {
      throw new Fault('storage');
    }
  }

  private writeSources(expected?: string) {
    const primary = load(this.file);
    const backup = load(this.file + '.bak');
    const { source, blocked, revision } = resolveCopies(primary, backup);
    if (blocked || (this.observed !== undefined && this.observed !== revision)) {
      if (expected !== undefined) this.incomplete = true;
      throw new Fault('storage');
    }
    if (expected !== undefined && expected !== targetStamp(primary,backup)) throw new Fault('stale');
    return { primary, backup, source };
  }

  // Even a session-only key needs a writable destination. A preflight
  // cannot reserve a future rename. Repeat it at confirmation, without
  // creating files, reading the vault or latching a temporary failure.
  checkPairing(expected: Profile): void {
    if (this.incomplete) throw new Fault('storage');
    this.checkTargets();
    const { primary, backup, source } = this.writeSources();
    if (primary.locked || primary.stored?.protectedKey != null) {
      throw new Fault('storage');
    }
    const current = source ?? DEFAULT_PROFILE();
    if (fields.some(k => !isDeepStrictEqual(current[k], expected[k]))) {
      throw new Fault('storage');
    }
    try {
      let path = dirname(resolve(this.file));
      let entry = statSync(path, { throwIfNoEntry: false });
      while (!entry) {
        if (dirname(path) === path) throw new Fault('storage');
        path = dirname(path);
        entry = statSync(path, { throwIfNoEntry: false });
      }
      if (!entry.isDirectory()) throw new Fault('storage');
      accessSync(path, constants.W_OK | constants.X_OK);
      // On Unix replacement requires write access to the directory.
      // Windows additionally rejects a read-only destination.
      if (process.platform === 'win32') {
        if (primary.present) accessSync(this.file, constants.W_OK);
        if (backup.present) accessSync(this.file + '.bak', constants.W_OK);
      }
    } catch { throw new Fault('storage'); }
  }

  write(profile: Profile, beforeCommit?: () => void): void {
    this.writeChecked(profile, beforeCommit);
  }

  private writeChecked(profile: Profile, beforeCommit?: () => void, expected?: string): void {
    try {
      if (this.incomplete) throw new Fault('storage');
      exact(profile, [...fields, 'key']);
      const clean = settings(profile, profile.key === null);
      const protectedKey = protect(this.vault, clean.endpoint, profile.key);
      const next: Stored = { version: 1, ...clean, protectedKey };
      this.checkTargets();
      mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
      const { primary, backup, source } = this.writeSources(expected);
      if (primary.locked && primary.rules && !isDeepStrictEqual(next.excluded, source?.excluded)) {
        throw new Fault('storage');
      }
      const previous = source ?? (backup.present ? defaults() : undefined);
      const committed = atomicWrite(this.file, next, previous, primary, backup, beforeCommit);
      if (this.observed !== undefined) this.observed = committed;
    } catch (error) {
      if (error instanceof Fault && ['secret','cancelled','stale'].includes(error.issue)) throw error;
      throw new Fault('storage');
    }
  }

  private migrationInput(expected?: string) {
    const { profile, locked, target } = this.current(false, expected);
    if (this.incomplete) throw new Fault('storage');
    if (locked) throw new Fault('secret');
    const old = legacySource(profile.migration === 'imported' ? [] : this.legacyFiles);
    return { profile, target, old };
  }

  reviewMigration(context: number): MigrationReview {
    this.pending = undefined;
    const { profile, target, old } = this.migrationInput();
    const reviewId = randomUUID();
    const present = new Set(profile.excluded.map(name => name.toLowerCase()));
    this.pending = { reviewId, context, target, inspected:old.inspected };
    return {
      reviewId, source:profile.migration === 'imported' ? 'imported' : old.source,
      theme:old.prefs?.theme ?? profile.prefs.theme, interval:old.prefs?.interval ?? profile.prefs.interval,
      added:(old.excluded ?? []).filter(name => !present.has(name.toLowerCase())),
      priorFeatures:old.priorFeatures,
    };
  }

  migration(apply: boolean, reviewId: string, context: number, beforeCommit: () => void): Profile {
    const pending = this.pending;
    if (!pending || reviewId !== pending.reviewId) throw new Fault('stale');
    this.pending = undefined;
    if (context !== pending.context) throw new Fault('stale');
    if (typeof apply !== 'boolean') throw new Fault('legacy');
    const { profile, old } = this.migrationInput(pending.target);
    if (!isDeepStrictEqual(old.inspected,pending.inspected)) throw new Fault('stale');
    if (profile.migration === 'imported' || (profile.migration === 'dismissed' && !apply)) return profile;
    if (apply) {
      if (old.legacy !== 'available') throw new Fault('legacy');
      profile.excluded = combineRules(profile.excluded, old.excluded);
      profile.prefs = { ...profile.prefs, ...old.prefs };
    }
    profile.migration = apply ? 'imported' : 'dismissed';
    this.writeChecked(profile, () => {
      for (const [file, stamp] of pending.inspected) {
        const current = readFile(file, MAX_LEGACY, true);
        if ((current.revision ?? current.state) !== stamp) throw new Fault('stale');
      }
      beforeCommit();
    }, pending.target);
    return profile;
  }
}
