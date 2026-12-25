// Only this vocabulary crosses the window boundary. All timestamps are Unix milliseconds.
export type Theme = 'system' | 'light' | 'dark';
export type Channel = 'stable' | 'beta' | 'nightly';
export type Stage = 'local' | 'ready' | 'queued' | 'sending' | 'confirmed' | 'waiting' | 'limited' | 'denied' | 'paused' | 'expired';
export type Legacy = 'none' | 'available' | 'damaged' | 'imported' | 'dismissed';
export type MigrationSource = 'primary' | 'backup' | 'other' | 'otherBackup' | 'damaged' | 'missing' | 'imported';
// Only a direct, on-demand reply may contain the newly discovered program names.
export interface MigrationReview {
  reviewId: string;
  source: MigrationSource;
  theme: Theme;
  interval: Interval;
  added: string[];
  priorFeatures: Snapshot['priorFeatures'];
}
export type StartupProblem = 'other' | 'unavailable';
export type Issue = 'offline' | 'timeout' | 'unconfirmed' | 'denied' | 'limited' | 'invalid'
  | 'storage' | 'secret' | 'legacy' | 'unavailable' | 'busy' | 'stale' | 'integrity' | 'cancelled' | 'sessionMonitor' | 'internal';
export type Frame = 'off' | 'mosaic' | 'excluded' | 'unavailable' | 'retry' | 'locked';
export type Title = 'off' | 'shared' | 'excluded' | 'unavailable' | 'retry' | 'locked';
export type ImageResult = 'none' | 'stored' | 'failed' | 'unknown';
export type Outcome = 'pending' | 'confirmed' | 'unknown' | 'rejected';
export type Interval = 5 | 10 | 15 | 30 | 60 | 120 | 300;
export type Limit = 0 | 15 | 30 | 60;
export interface Preferences {
  theme: Theme;
  reduced: boolean;
  interval: Interval;
  channel: Channel;
}
export interface Scope {
  title: boolean;
  screen: boolean;
  excluded: string[];
}
export interface Sample {
  at: number;
  cpu: number | null;
  used: number | null; // Bytes
  total: number | null;
  ac: boolean | null;
  battery: number | null;
}
export interface Selection { title: Title; screen: Frame }
export interface Receipt extends Selection {
  id: number;
  at: number;
  outcome: Outcome;
  imageResult: ImageResult;
  acknowledgedAt: number | null;
}
export interface Update {
  phase: 'idle' | 'checking' | 'current' | 'manual' | 'available' | 'downloading' | 'verified' | 'failed';
  version: string | null;
  issue: Issue | null;
  rollback: boolean;
  proof?: { bytes: number; digest: string };
}
export type PackageRoute = 'setup' | 'zip' | 'uncertain' | 'development';
export const electronAsset = (version: string, format: 'zip' | 'exe') =>
  'NekoNext-Electron-' + version + '-win-x64.' + format;
export interface Snapshot {
  protocol: 1;
  revision: number;
  context: number; // Invalidates edits if the destination or active consent changes.
  now: number;
  version: string;
  runtime: 'electron' | 'tauri' | 'native';
  packageRoute?: PackageRoute;
  windows: boolean;
  sessionMonitorUnavailable?: boolean;
  /** Local shell information only, never used in status requests. */
  trayUnavailable?: boolean;
  /** Synthetic identity, numeric loopback origins only. */
  isolated?: boolean;
  device: string;
  prefs: Preferences;
  startup: boolean;
  /** Present when false cannot be treated as an empty login item. */
  startupProblem?: StartupProblem;
  legacy: Legacy;
  previous: 'clear' | 'running' | 'configured' | 'unknown';
  priorFeatures: ('activity' | 'screen' | 'stream' | 'diagnostics' | 'lab' | 'automatic')[];
  storageWarning: boolean;
  /** Session-only. No names from a failed edit enter a snapshot. */
  ruleSaveFailed?: true;
  /** Profile unreadable at startup. Retry only in a new process after repair. */
  storageBlocked?: boolean;
  lockedCredential: boolean;
  paired: boolean;
  saved: boolean;
  canSave: boolean;
  connecting: boolean;
  endpoint: string;
  stage: Stage;
  scope: Scope;
  until: number | null;
  nextAt: number | null;
  lastAck: number | null;
  /** Retain the time, but distinguish responses from a previous grant. */
  priorAck?: boolean;
  /** No status body has been handed off for this attempt. Validation is separate. */
  beforeReport?: boolean;
  issue: Issue | null;
  receipts: Receipt[]; // Newest first, never a title, app name, path, identifier or image.
  samples: Sample[]; // Oldest first.
  update: Update;
}

export type Example = 'regular' | 'notes' | 'untitled' | 'unavailable' | 'private';
export type Command =
  | { kind: 'read' | 'recheck' | 'pause' | 'retry' | 'cancel' | 'hide' | 'exit' | 'checkUpdate' | 'download' | 'install' | 'rollback' }
  | { kind: 'pair'; endpoint: string; method: 'key' | 'login'; user: string; secret: string; remember: boolean; context: number }
  | { kind: 'start'; scope: Scope; minutes: Limit; context: number; reviewedRules?: true }
  | { kind: 'preview'; scope: Scope; example: Example }
  | { kind: 'rules'; excluded: string[]; context: number }
  | { kind: 'withdraw'; item: 'title' | 'screen' | 'all'; context: number }
  | { kind: 'forget'; context: number }
  | { kind: 'acceptPair'; context: number }
  | { kind: 'cancelPair'; context: number }
  | { kind: 'settings'; prefs: Preferences; context: number }
  | { kind: 'startup'; enabled: boolean }
  | { kind: 'reviewMigration'; context: number }
  | { kind: 'migrate'; apply: boolean; reviewId: string; context: number };
export type PairCommand = Extract<Command, { kind: 'pair' }>;
export interface Reply {
  state: Snapshot;
  issue?: Issue | null;
  preview?: Selection | null;
  migration?: MigrationReview;
}
export interface Bridge {
  request(command: Command): Promise<Reply>;
  subscribe(listener: (snapshot: Snapshot) => void): () => void;
}

export const DEFAULTS: Preferences = { theme: 'system', reduced: false, interval: 10, channel: 'stable' };
export const INTERVALS: Interval[] = [5, 10, 15, 30, 60, 120, 300];
export const LIMITS: Limit[] = [0, 15, 30, 60];
export const THEMES: Theme[] = ['system', 'light', 'dark'];
export const CHANNELS: Channel[] = ['stable', 'beta', 'nightly'];
export const SAMPLE_MS = 5_000;
export const HISTORY = 60;
export const RECEIPTS = 12;
export const DEFAULT_ENDPOINT = 'https://nekostatus.koirin.com';
export function emptyScope(): Scope { return { title: false, screen: false, excluded: [] }; }
export function active(stage: Stage): boolean {
  return ['queued', 'sending', 'confirmed', 'waiting', 'limited'].includes(stage);
}
export function emptyUpdate(): Update { return { phase: 'idle', version: null, issue: null, rollback: false }; }
