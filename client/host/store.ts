import {
  accessSync, closeSync, constants, fsyncSync, lstatSync, mkdirSync, openSync, readSync, renameSync,
  statSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { DEFAULT_ENDPOINT, DEFAULTS, INTERVALS, type Legacy, type Preferences, type Snapshot } from '../shared/model';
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

type Settings = Omit<Profile, 'key'>;
type Stored = Settings & { version: 1; protectedKey: string | null };
type LegacySource = Pick<Readout, 'legacy' | 'priorFeatures' | 'warning'> & {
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
function readFile(file: string, limit: number): FileData {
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
      const text = new TextDecoder('utf-8', { fatal: true }).decode(body);
      const stamp = limit === MAX_PROFILE ? revision(body) : undefined;
      try {
        if (!unambiguous(text)) return { state: 'ambiguous' };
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

function settings(input: Record<string, unknown>): Settings {
  validatePreferences(input.prefs);
  const scope = { title: false, screen: false, excluded: input.excluded };
  validateScope(scope);
  if (input.migration !== 'imported' && input.migration !== 'dismissed' && input.migration !== null) {
    throw new Fault('storage');
  }
  return {
    prefs: { ...input.prefs }, endpoint: endpoint(input.endpoint),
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
      copy.stored = { version: 1, ...settings(data), protectedKey: data.protectedKey };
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
      const safe = { ...previous, protectedKey: null };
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
  let warning = false;
  for (const primary of files) {
    for (const file of [primary, primary + '.bak']) {
      const data = readFile(file, MAX_LEGACY);
      if (data.state === 'missing') continue;
      // Unlike a readable truncation, an unreadable or ambiguous file may
      // contain current exclusions absent from backups and other accounts.
      if (data.state === 'unreadable' || data.state === 'ambiguous') {
        return { legacy: 'damaged', priorFeatures: [], warning: true };
      }
      const value = data.state === 'ok' ? data.value : null;
      if (!record(value) || !oldFields.some(key => Object.hasOwn(value, key))) {
        warning = true;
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
        return { legacy: 'available', priorFeatures, warning: warning || file !== primary, prefs, excluded };
      } catch {
        // An older backup may omit a newly added exclusion. Never silently
        // import a partial list or move on to another account in this case.
        return { legacy: 'damaged', priorFeatures, warning: true };
      }
    }
  }
  return { legacy: warning ? 'damaged' : 'none', priorFeatures: [], warning };
}

export class Store {
  private readonly file: string;
  private incomplete = false;
  private observed?: string;
  constructor(folder: string, private readonly legacyFiles: string[], private readonly vault: Vault | null) {
    this.file = join(folder, 'profile.v1.json');
  }

  private current(refresh: boolean): Pick<Readout, 'profile' | 'warning' | 'locked'> {
    const main = load(this.file);
    const backup = load(this.file + '.bak');
    const { source, blocked, revision } = resolveCopies(main, backup);
    // A failed migration must not adopt a newer file on behalf of an
    // earlier session snapshot that may still issue a forget command.
    if (!refresh && this.observed !== undefined && this.observed !== revision) {
      this.incomplete = true;
      throw new Fault('storage');
    }
    this.observed = revision;
    this.incomplete ||= blocked;
    const locked = main.locked;
    if (!source) return {
      profile: DEFAULT_PROFILE(), warning: this.incomplete || main.present || backup.present, locked,
    };
    const { prefs, endpoint: origin, excluded, migration, protectedKey } = source;
    const profile: Profile = { prefs, endpoint: origin, excluded, migration, key: null };
    if (main.stored && protectedKey !== null) {
      try { profile.key = reveal(this.vault, origin, protectedKey); }
      catch { return { profile, warning: true, locked: true }; }
    }
    return { profile, warning: !main.stored || this.incomplete, locked };
  }

  read(): Readout {
    const { profile, warning, locked } = this.current(true);
    const storageBlocked = this.storageBlocked;
    if (profile.migration) return { profile, warning, storageBlocked, locked, legacy: profile.migration, priorFeatures: [] };
    const old = legacySource(this.legacyFiles);
    return { profile, locked, storageBlocked, warning: warning || old.warning, legacy: old.legacy, priorFeatures: old.priorFeatures };
  }

  get storageBlocked() { return this.incomplete; }

  private checkTargets() {
    const files = [this.file, this.file + '.bak'].map(file => resolve(file).toLowerCase());
    if (this.legacyFiles.some(file => [file, file + '.bak'].some(f => files.includes(resolve(f).toLowerCase())))) {
      throw new Fault('storage');
    }
  }

  private writeSources() {
    const primary = load(this.file);
    const backup = load(this.file + '.bak');
    const { source, blocked, revision } = resolveCopies(primary, backup);
    if (blocked || (this.observed !== undefined && this.observed !== revision)) throw new Fault('storage');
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
    try {
      if (this.incomplete) throw new Fault('storage');
      exact(profile, [...fields, 'key']);
      const clean = settings(profile);
      const protectedKey = protect(this.vault, clean.endpoint, profile.key);
      const next: Stored = { version: 1, ...clean, protectedKey };
      this.checkTargets();
      mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
      const { primary, backup, source } = this.writeSources();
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

  migration(apply: boolean): Profile {
    if (typeof apply !== 'boolean') throw new Fault('legacy');
    const { profile, locked } = this.current(false);
    if (this.incomplete) throw new Fault('storage');
    if (locked) throw new Fault('secret');
    if (profile.migration) return profile;
    if (apply) {
      const old = legacySource(this.legacyFiles);
      if (old.legacy !== 'available') throw new Fault('legacy');
      profile.excluded = combineRules(profile.excluded, old.excluded);
      profile.prefs = { ...profile.prefs, ...old.prefs };
    }
    profile.migration = apply ? 'imported' : 'dismissed';
    this.write(profile);
    return profile;
  }
}
