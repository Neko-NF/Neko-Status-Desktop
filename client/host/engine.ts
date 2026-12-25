import {
  active, emptyUpdate, HISTORY, RECEIPTS, SAMPLE_MS, type Command, type PairCommand, type Receipt, type Reply,
  type Sample, type Snapshot, type StartupProblem, type Update,
} from '../shared/model';
import { endpoint, Fault, issueOf, parse } from '../shared/validate';
import { collect, example, type CaptureSource } from './privacy';
import { ReportTakeover, type Auth, type ExitSource, type Power, type Protocol } from './protocol';
import type { Profile, Store } from './store';
import type { Updater } from './update';

export interface TrayStatus { line: string; sharing: boolean }

export interface Environment {
  now(): number;
  elapsed(): number;
  random(): number;
  windows: boolean;
  packageRoute?: Snapshot['packageRoute'];
  sessionMonitorUnavailable?: boolean;
  isolated?: boolean;
  device: string;
  canSave: boolean;
  canPair(): boolean;
  trayUnavailable?(): boolean;
  source: CaptureSource;
  sample(at: number): Sample;
  power(): Power;
  previous(): Snapshot['previous'];
  getStartup(): boolean | StartupProblem;
  setStartup(value: boolean): boolean;
  notify(status: TrayStatus): void;
  hide(): void;
  quit(): void;
  store: Pick<Store, 'read' | 'write' | 'reviewMigration' | 'migration' | 'storageBlocked' | 'checkPairing' | 'grantCurrent'>;
  api: Pick<Protocol, 'pair' | 'authorize' | 'send' | 'exit'>;
  updater: Pick<Updater, 'run' | 'clear' | 'stop'>;
}

function requireIdle(check: boolean) {
  if (!check) throw new Fault('busy');
}
interface Attempt { controller: AbortController; receipt?: Receipt }
const CONFIRM_MS = 20_000;
interface Pairing {
  controller: AbortController;
  // A login password, username and the original command never enter this slot.
  verified?: { auth: Auth; remember: boolean; deadline: number; until: number };
}

export function trayLine(state: Pick<Snapshot, 'stage' | 'previous' | 'scope' | 'until' | 'nextAt' | 'sessionMonitorUnavailable'>) {
  const legacy = state.previous !== 'clear';
  if (state.sessionMonitorUnavailable) {
    return '无法监听锁屏，本版本已停发 · 请退出重开' + (legacy ? '并检查旧版' : '');
  }
  if ((state.stage === 'local' || state.stage === 'ready') && legacy) {
    return '本版本未分享 · 请检查旧版';
  }
  const sharing = active(state.stage);
  const plan = state.until != null && state.nextAt != null && state.until <= state.nextAt ? '到时停止' : '将重试';
  const label = state.stage === 'waiting' ? '连接中断，' + plan
    : state.stage === 'limited' ? '服务要求等待，' + plan
    : state.stage === 'denied' ? '设备验证异常，已停发'
    : state.stage === 'paused' ? '分享已暂停'
    : state.stage === 'expired' ? '分享已到期'
    : sharing ? (state.stage === 'confirmed' ? '分享中' : '正在确认') : '只在本机';
  if (!sharing) return legacy ? '本版本' + label + ' · 请检查旧版' : label;
  const { title, screen } = state.scope;
  const permission = title
    ? (screen ? '允许标题和保护图' : '允许标题，截图关闭')
    : (screen ? '允许保护图，标题关闭' : '仅设备状态');
  return label + ' · ' + permission;
}

// All user commands and clock ticks enter this single owner. Each operation
// holds exactly one abortable lease. No report is ever enqueued for replay.
export class Engine {
  private readonly s: Snapshot;
  private profile: Profile;
  private auth: Auth | null;
  private pairing?: Pairing;
  private flight?: Attempt;
  private serial = 0;
  private sampleAt = 0;
  private deadline = Infinity;
  private grantedAt?: number;
  private dismissed?: { first: number; last: number };
  private formVisible = false;
  private due = Infinity;
  private readonly retryByOrigin = new Map<string, number>();
  private get limitedUntil() { return this.retryByOrigin.get(this.s.endpoint) ?? 0; }

  private limit(seconds: number) {
    const now = this.host.elapsed();
    for (const [origin, until] of this.retryByOrigin) {
      if (until <= now || origin === this.s.endpoint) this.retryByOrigin.delete(origin);
    }
    if (this.retryByOrigin.size >= 16) this.retryByOrigin.delete(this.retryByOrigin.keys().next().value!);
    this.retryByOrigin.set(this.s.endpoint, now + seconds * 1000);
  }

  private failures = 0;
  private quitting?: Promise<void>;
  private stopped = false;
  private handedOff = false;

  constructor(private readonly host: Environment) {
    const { profile, legacy, priorFeatures, warning, storageBlocked, locked } = host.store.read();
    this.profile = profile;
    this.auth = profile.key ? { key: profile.key, endpoint: profile.endpoint } : null;
    this.s = {
      protocol: 1, version: NEKO_VERSION, runtime: 'electron', revision: 0, context: 0, now: host.now(),
      windows: host.windows, device: host.device, previous: this.previous(),
      ...(host.packageRoute ? { packageRoute:host.packageRoute } : {}),
      ...(host.sessionMonitorUnavailable ? { sessionMonitorUnavailable:true } : {}),
      ...(host.isolated ? {isolated:true} : {}),
      prefs: profile.prefs, startup: false, legacy, priorFeatures, storageWarning: warning, storageBlocked,
      paired: !!this.auth, saved: !!this.auth || locked, canSave: host.canSave, connecting: false,
      lockedCredential: locked, endpoint: profile.endpoint, stage: this.auth ? 'ready' : 'local',
      scope: { screen: false, title: false, excluded: profile.excluded },
      until: null, nextAt: null, lastAck: null, issue: null, receipts: [], samples: [], update: emptyUpdate(),
    };
    this.refreshStartup();
  }

  private refreshStartup() {
    if (!this.s.windows || this.s.isolated) return;
    let status: boolean | StartupProblem;
    try { status = this.host.getStartup(); } catch { status = 'unavailable'; }
    this.s.startup = status === true;
    if (typeof status === 'boolean') delete this.s.startupProblem;
    else this.s.startupProblem = status;
  }

  private timing() {
    const now = this.host.now();
    const nextAt = Number.isFinite(this.due) ? now + Math.max(0,this.due - this.host.elapsed()) : null;
    const until = this.s.until == null ? null : Math.min(this.s.until,now + Math.max(0,this.deadline - this.host.elapsed()));
    return { now, nextAt, until };
  }

  trayStatus(): TrayStatus {
    const { stage, previous, scope, sessionMonitorUnavailable } = this.s;
    const line = trayLine({ stage, previous, scope, sessionMonitorUnavailable, ...this.timing() });
    return { line, sharing:active(stage) };
  }

  snapshot(): Snapshot {
    const view = structuredClone(this.s);
    if (this.host.trayUnavailable?.()) view.trayUnavailable = true;
    return Object.assign(view, this.timing());
  }

  private notify() {
    if (!this.stopped) {
      this.s.revision++;
      // A tray update needs no copy of the history or the exclusion list.
      // The host requests a fresh snapshot only for a visible subscriber.
      this.host.notify(this.trayStatus());
    }
  }

  update(data: Update) {
    this.s.update = data;
    this.notify();
  }

  private expired() {
    if (this.s.until == null ||
        (this.host.now() < this.s.until && this.host.elapsed() < this.deadline)) return false;
    this.halt('expired');
    this.notify();
    return true;
  }

  // The shell holds one timer and re-arms it at the earliest of these deadlines.
  delay(): number {
    if (this.stopped) return Infinity;
    const mono = this.host.elapsed();
    const pending = this.pairing?.verified;
    const wall = this.host.now();
    return Math.max(0, Math.ceil(Math.min(this.sampleAt - mono, this.due - mono, this.deadline - mono,
      pending ? Math.min(pending.deadline - mono, pending.until - wall) : Infinity,
      this.s.until == null ? Infinity : this.s.until - wall)));
  }

  tick() {
    if (this.stopped) return;
    // Some desktops report a screen lock via idle state without emitting
    // lock-screen. Reuse the existing sampling wake-up while verifying.
    if (this.pairing && !this.canPair()) this.cancelPair();
    else this.expirePair();
    this.expired();
    const mono = this.host.elapsed();
    let changed = false;
    if (mono >= this.sampleAt) {
      this.sampleAt = mono + SAMPLE_MS; // skip missed samples on wake
      if (this.auth && !active(this.s.stage)) {
        const open = this.canPair();
        if (this.formVisible && !open) this.dismissWindow();
        this.formVisible = open;
      }
      const at = this.host.now();
      try { this.s.samples.push(this.host.sample(at)); }
      catch { this.s.samples.push({ at, cpu: null, used: null, total: null, ac: null, battery: null }); }
      if (this.s.samples.length > HISTORY) this.s.samples.shift();
      changed = true;
    }
    if (mono >= this.due && !this.flight && active(this.s.stage) && this.auth) {
      void this.attempt(this.auth);
    } else if (changed) this.notify();
  }

  private queue(ms: number) {
    this.due = Math.max(this.host.elapsed() + ms, this.limitedUntil);
    if (this.limitedUntil > this.host.elapsed()) {
      this.s.stage = 'limited';
      this.s.issue = 'limited';
    }
  }

  private abortAttempt() {
    const attempt = this.flight;
    this.flight = undefined;
    attempt?.controller.abort();
    if (attempt?.receipt?.outcome === 'pending') attempt.receipt.outcome = 'unknown';
  }

  private halt(stage: 'expired' | 'denied' | 'paused') {
    this.abortAttempt();
    this.s.stage = stage;
    this.s.issue = stage === 'denied' ? 'denied' : null;
    this.s.context++;
    this.s.until = null;
    this.due = this.deadline = Infinity;
  }

  private current(op: Attempt) {
    return this.flight === op && !this.stopped && !this.expired();
  }

  private previous(): Snapshot['previous'] {
    try { return this.host.previous(); } catch { return 'unknown'; }
  }

  private checkPairOwner() {
    this.s.previous = this.previous();
    if (this.s.previous !== 'clear') throw new Fault('legacy');
  }

  private alone() {
    this.s.previous = this.previous();
    if (this.s.previous === 'clear') return true;
    this.halt('paused');
    this.s.issue = 'legacy';
    this.notify();
    return false;
  }

  private grantCurrent() {
    if (this.host.store.grantCurrent()) return true;
    this.s.storageWarning = this.s.storageBlocked = true;
    if (active(this.s.stage)) this.halt('paused');
    this.notify();
    return false;
  }

  // Reading a profile or checking other processes can block the event loop.
  // Check the clocks again afterwards, before touching the next resource.
  private granted(op: Attempt, checkOwner = false) {
    return this.current(op) && (!checkOwner || this.alone()) && this.grantCurrent() && this.current(op);
  }

  private async attempt(auth: Auth) {
    this.due = Infinity;
    if (!this.alone()) return;
    const op: Attempt = { controller: new AbortController() };
    this.flight = op;
    const { signal } = op.controller;
    this.s.stage = 'sending';
    this.s.beforeReport = true;
    try {
      this.notify();
      if (!this.granted(op)) return;
      await this.host.api.authorize(auth, signal);
      if (!this.granted(op, true)) return;
      const data = await collect(this.s.scope, this.host.source, this.failures > 0, signal);
      if (!this.current(op)) return;
      const power = this.host.power();
      // Even a title-only or device-only report may now compete with a
      // newly started legacy agent. No receipt exists before dispatch.
      if (!this.granted(op, true)) return;
      if (data.app || data.png) {
        let locked = true;
        try { locked = this.host.source.locked(); } catch { /* drop this snapshot */ }
        if (locked) {
          if (this.current(op)) this.interruptCapture();
          return;
        }
      }
      if (!this.current(op)) return;
      const receipt: Receipt = {
        id: ++this.serial, at: this.host.now(), acknowledgedAt: null, outcome: 'pending',
        title: data.title, screen: data.screen, imageResult: data.screen === 'mosaic' ? 'unknown' : 'none',
      };
      op.receipt = receipt;
      this.s.beforeReport = false;
      this.s.receipts.unshift(receipt);
      if (this.s.receipts.length > RECEIPTS) this.s.receipts.pop();
      const result = this.host.api.send(auth, data, power, signal);
      this.notify();
      const imageResult = await result;
      if (!this.granted(op)) return;
      receipt.imageResult = imageResult;
      receipt.acknowledgedAt = this.s.lastAck = this.host.now();
      this.s.priorAck = false;
      receipt.outcome = 'confirmed';
      this.failures = 0;
      this.s.issue = null;
      this.s.stage = 'confirmed';
      this.queue(this.s.prefs.interval * 1000);
    } catch (error) {
      if (!this.granted(op)) return;
      const issue = issueOf(error);
      // A binding conflict in a report reply can follow a successful write.
      const rejected = issue === 'limited' || (issue === 'denied' && !(error instanceof ReportTakeover));
      if (op.receipt) op.receipt.outcome = rejected ? 'rejected' : 'unknown';
      if (issue === 'denied') {
        this.halt('denied');
        this.notify();
        return;
      }
      this.s.stage = 'waiting';
      this.s.issue = issue;
      const retry = error instanceof Fault ? error.retrySeconds : undefined;
      if (issue === 'limited' || retry) this.limit(retry ?? 60);
      const backoff = 5000 * (2 ** Math.min(6, this.failures++));
      this.queue(Math.min(300_000, Math.round(backoff * (0.9 + this.host.random() * 0.2))));
    } finally {
      if (this.flight === op) {
        this.flight = undefined;
        this.notify();
      }
    }
  }

  // Drop a pending snapshot when Windows changes desktops. Never keep a
  // screenshot queued across a lock or suspend boundary.
  interruptCapture() {
    if (this.stopped) return;
    this.dismissWindow();
    if (!this.flight) return;
    this.abortAttempt();
    this.failures = Math.max(this.failures, 1);
    this.s.stage = 'queued';
    this.queue(this.s.prefs.interval * 1000);
    this.notify();
  }

  private save(changes: Partial<Profile>, forgetting = false, beforeCommit?: () => void) {
    if (this.s.lockedCredential && !forgetting) throw new Fault('secret');
    const profile = { ...this.profile, ...changes };
    this.host.store.write(profile, beforeCommit);
    this.profile = profile;
    this.s.storageWarning = false;
  }

  private async pair(cmd: PairCommand) {
    requireIdle(!this.auth && !this.pairing && !this.handedOff);
    const op: Pairing = { controller: new AbortController() };
    const { context, remember } = cmd;
    this.pairing = op;
    this.s.connecting = true;
    try {
      if (!this.canPair()) throw new Fault('cancelled');
      if (this.s.lockedCredential) throw new Fault('secret');
      this.checkPairOwner();
      this.host.store.checkPairing(this.profile);
      if (remember && !this.s.canSave) throw new Fault('secret');
      this.notify();
      const origin = endpoint(cmd.endpoint, this.host.isolated);
      if (this.pairing !== op || context !== this.s.context || !this.canPair()) throw new Fault('cancelled');
      const key = await this.host.api.pair({ ...cmd, endpoint: origin }, op.controller.signal);
      if (this.pairing !== op || context !== this.s.context || !this.canPair()) throw new Fault('cancelled');
      op.verified = { auth: { key, endpoint: origin }, remember,
        deadline: this.host.elapsed() + CONFIRM_MS, until: this.host.now() + CONFIRM_MS };
      this.notify();
    } catch (error) {
      // The response may belong to a previous, already cancelled request.
      if (this.pairing !== op) throw new Fault('cancelled');
      this.cancelPair();
      throw error;
    }
  }

  private canPair() {
    try { return !this.stopped && this.host.canPair(); }
    catch { return false; }
  }

  private expirePair() {
    const pending = this.pairing?.verified;
    if (pending && (this.host.elapsed() >= pending.deadline || this.host.now() >= pending.until)) {
      this.cancelPair();
    }
  }

  private acceptPair() {
    const pending = this.pairing?.verified;
    if (!pending || this.handedOff) throw new Fault('busy');
    // Consume the candidate before touching storage. Failure also closes this
    // context so a replay cannot authorize a later retry.
    this.pairing = undefined;
    this.s.connecting = false;
    this.s.context++;
    try {
      const { auth, remember } = pending;
      const expected = this.s.context;
      const verify = () => {
        if (!this.canPair() || this.s.context !== expected) throw new Fault('cancelled');
        if (this.host.elapsed() >= pending.deadline || this.host.now() >= pending.until) throw new Fault('stale');
      };
      verify();
      this.host.store.checkPairing(this.profile);
      this.checkPairOwner();
      verify();
      this.save({ endpoint: auth.endpoint, key: remember ? auth.key : null }, false, verify);
      this.grantedAt = undefined;
      this.auth = auth;
      this.formVisible = true;
      this.failures = 0;
      Object.assign(this.s, { paired: true, saved: remember, stage: 'ready', endpoint: auth.endpoint,
        issue: null, lastAck: null, priorAck: false, beforeReport: false, receipts: [] });
    } finally {
      this.notify();
    }
  }

  private dropPair() {
    const op = this.pairing;
    this.pairing = undefined;
    this.s.connecting = false;
    op?.controller.abort();
  }

  cancelPair() {
    // A cancel can reach the host before the corresponding IPC request.
    // An existing authorized session is never a pairing candidate.
    if (this.auth) return;
    this.s.context++;
    this.dropPair();
    this.notify();
  }

  // A dismissed grant form can leave a Start message behind. Make its
  // context invalid even if the same window is already visible again.
  // An active, previously authorized session can continue in the tray.
  dismissWindow() {
    this.formVisible = false;
    if (this.stopped || active(this.s.stage)) return;
    const first = this.reductionFloor();
    if (!this.auth) this.dropPair();
    this.s.context++;
    this.dismissed = { first, last: this.s.context };
    this.notify();
  }

  // Closing a view must not defeat a pending request to remove this same
  // device. Any intervening identity or settings change closes this range.
  private reductionFloor() {
    return this.dismissed?.last === this.s.context ? this.dismissed.first : this.s.context;
  }

  private requireGrantOwner(context: number) {
    if (this.s.context !== context) throw new Fault('stale');
    if (!this.canPair()) {
      this.dismissWindow();
      throw new Fault('cancelled');
    }
  }

  private forget() {
    this.dropPair();
    this.halt('paused');
    this.grantedAt = undefined;
    this.auth = null;
    this.profile.key = null;
    Object.assign(this.s, { stage: 'local', paired: false, lastAck: null, priorAck: false, beforeReport: false, receipts: [],
      scope: { title: false, screen: false, excluded: this.profile.excluded } });
    try {
      // A credential we could not open cannot attest its public destination.
      // Ordinary removal of a previously verified pairing keeps its origin.
      this.save({ key: null, endpoint: this.s.lockedCredential ? '' : this.profile.endpoint }, true);
      this.s.endpoint = this.profile.endpoint;
      this.s.lockedCredential = this.s.saved = false;
    } catch (error) {
      this.s.storageWarning = true;
      this.s.lockedCredential = this.s.saved;
      throw error;
    } finally { this.notify(); }
  }

  private saveRules(excluded: string[], beforeCommit?: () => void) {
    try {
      this.save({ excluded:[...excluded] },false,beforeCommit);
    } catch (error) {
      // Keep only the fact that the most recent list could not be applied.
      // A theme change or destroying the renderer cannot resolve it.
      this.s.ruleSaveFailed = true;
      throw error;
    }
    this.s.scope.excluded = this.profile.excluded;
    delete this.s.ruleSaveFailed;
  }

  private start(cmd: Extract<Command, { kind: 'start' }>) {
    if (this.host.store.storageBlocked) throw new Fault('storage');
    if (!this.auth || this.s.stage === 'denied') throw new Fault('denied');
    requireIdle(!active(this.s.stage) && !this.pairing && !this.handedOff);
    const verify = () => this.requireGrantOwner(cmd.context);
    verify();
    if (!this.grantCurrent()) throw new Fault('storage');
    this.s.previous = this.previous();
    if (this.s.previous !== 'clear') {
      this.s.issue = 'legacy';
      this.notify();
      throw new Fault('legacy');
    }
    if (this.s.isolated) endpoint(this.s.endpoint, true);
    if ((!this.s.windows || this.s.isolated) && (cmd.scope.title || cmd.scope.screen)) throw new Fault('unavailable');
    const recheck = this.s.ruleSaveFailed && (cmd.scope.title || cmd.scope.screen);
    if (recheck && !cmd.reviewedRules) throw new Fault('stale');
    if (recheck || JSON.stringify(this.profile.excluded) !== JSON.stringify(cmd.scope.excluded)) {
      verify();
      this.saveRules(cmd.scope.excluded,verify);
    }
    verify();
    this.s.scope = structuredClone(cmd.scope);
    this.s.context++;
    this.grantedAt = this.s.context;
    this.s.priorAck = this.s.lastAck != null;
    this.s.beforeReport = true;
    this.s.stage = 'queued';
    this.s.issue = null;
    const ms = cmd.minutes * 60_000;
    this.s.until = ms ? this.host.now() + ms : null;
    this.deadline = ms ? this.host.elapsed() + ms : Infinity;
    this.queue(0);
    this.notify();
  }

  private withdraw(item: 'all' | 'screen' | 'title') {
    if (item === 'all') {
      this.halt('paused');
      this.s.scope.screen = this.s.scope.title = false;
    } else if (this.s.scope[item]) {
      this.s.scope[item] = false;
      this.s.context++;
      if (this.flight) {
        this.abortAttempt();
        this.s.stage = 'queued';
        this.queue(this.s.prefs.interval * 1000);
      }
    }
    this.notify();
  }

  // Never let the renderer select an arbitrary OS verb or target. The command
  // must survive validation in the trusted host even if preload was bypassed.
  async request(value: unknown): Promise<Reply> {
    let loginEdit = false;
    try {
      const c = parse(value);
      if (this.stopped) throw new Fault('cancelled');
      if (this.s.sessionMonitorUnavailable && !['read','recheck','preview','pause','cancel','cancelPair','withdraw',
        'forget','hide','exit'].includes(c.kind)) throw new Fault('sessionMonitor');
      this.expirePair();
      this.expired();
      if ('context' in c) {
        // A partially revoked grant may share a frame with a theme change.
        // Permit only narrowing the very same grant, even after a pause.
        const first = c.kind === 'withdraw' ? this.grantedAt ?? this.reductionFloor()
          : c.kind === 'forget' ? this.reductionFloor() : this.s.context;
        if (c.context < first || c.context > this.s.context) throw new Fault('stale');
      }
      if (['rules','settings','startup','migrate','reviewMigration','retry','checkUpdate','download','install','rollback'].includes(c.kind)
          && !this.canPair()) {
        // A save may have left the window just before it closed. The next
        // renderer must know that the list it sees is the earlier one.
        if (c.kind === 'rules' && !active(this.s.stage)) {
          this.s.ruleSaveFailed = true;
          this.notify();
        }
        throw new Fault('cancelled');
      }
      switch (c.kind) {
        case 'read':
          if (this.auth && !active(this.s.stage) && this.canPair()) this.formVisible = true;
          break;
        case 'recheck':
          this.refreshStartup();
          if (active(this.s.stage)) {
            if (this.alone()) this.notify();
          } else {
            this.s.previous = this.previous();
            if (this.s.previous === 'clear' && this.s.issue === 'legacy') this.s.issue = null;
            this.notify();
          }
          break;
        case 'rules':
          // Editing the filter never grants consent or resumes the last session.
          requireIdle(!active(this.s.stage) && !this.pairing && !this.handedOff);
          this.saveRules(c.excluded);
          this.s.context++;
          this.notify();
          break;
        case 'preview': return { state: this.snapshot(), preview: example(c.scope, c.example) };
        case 'pair': await this.pair(c); break;
        case 'acceptPair': this.acceptPair(); break;
        case 'cancelPair': this.cancelPair(); break;
        case 'cancel':
          if (this.pairing) this.cancelPair();
          if (['checking','downloading'].includes(this.s.update.phase)) this.host.updater.clear();
          break;
        case 'start': this.start(c); break;
        case 'pause':
          this.cancelPair();
          // Pause can overtake an authorized Start before its IPC is handled.
          // Fence that context even if the previous grant already ended.
          if (this.auth && this.s.stage !== 'denied') { this.halt('paused'); this.notify(); }
          break;
        case 'withdraw':
          if (!this.auth || this.s.stage === 'denied') throw new Fault('denied');
          this.withdraw(c.item); break;
        case 'forget': this.forget(); break;
        case 'retry':
          if (this.host.elapsed() < this.limitedUntil) throw new Fault('limited');
          requireIdle(this.s.stage === 'waiting' && !this.flight);
          this.s.stage = 'queued';
          this.queue(0);
          this.notify();
          break;
        case 'settings': {
          requireIdle(!this.pairing && !this.handedOff);
          const changed = this.s.prefs.channel !== c.prefs.channel;
          const pace = this.s.prefs.interval !== c.prefs.interval;
          this.save({ prefs: { ...c.prefs } });
          this.s.prefs = this.profile.prefs;
          if (pace && this.s.stage === 'confirmed') this.queue(this.s.prefs.interval * 1000);
          if (changed) this.host.updater.clear();
          this.s.context++;
          this.notify();
          break;
        }
        case 'reviewMigration': {
          requireIdle(!active(this.s.stage) && !this.pairing && !this.handedOff);
          if (this.s.lockedCredential) throw new Fault('secret');
          const migration = this.host.store.reviewMigration(c.context);
          if (!this.canPair()) throw new Fault('cancelled');
          return { state: this.snapshot(), migration };
        }
        case 'migrate': {
          requireIdle(!active(this.s.stage) && !this.pairing && !this.handedOff);
          if (this.s.lockedCredential) throw new Fault('secret');
          this.profile = this.host.store.migration(c.apply, c.reviewId, c.context, () => {
            if (this.s.context !== c.context || !this.canPair()) throw new Fault('cancelled');
          });
          this.s.prefs = this.profile.prefs;
          this.s.scope.excluded = this.profile.excluded;
          this.s.legacy = this.profile.migration ?? 'none';
          this.s.priorFeatures = [];
          this.s.storageWarning = false;
          this.s.context++;
          this.notify();
          break;
        }
        case 'startup':
          if (!this.s.windows || this.s.isolated) throw new Fault('unavailable');
          loginEdit = true;
          this.refreshStartup();
          if (this.s.startupProblem) throw new Fault('storage');
          if (this.s.startup !== c.enabled) {
            try {
              if (this.host.setStartup(c.enabled) !== c.enabled) throw new Fault('storage');
            } finally { this.refreshStartup(); }
          }
          if (this.s.startupProblem || this.s.startup !== c.enabled) throw new Fault('storage');
          this.notify();
          break;
        case 'checkUpdate': case 'download': case 'install': case 'rollback': {
          if (!this.s.windows || this.s.isolated) throw new Fault('unavailable');
          const launch = c.kind === 'install' || c.kind === 'rollback';
          requireIdle(!this.handedOff && (!launch || (!this.pairing && !active(this.s.stage))));
          if (launch) this.handedOff = true;
          try {
            await this.host.updater.run(c.kind, this.s.prefs.channel);
            if (launch) await this.shutdown();
          } finally { if (launch) this.handedOff = false; }
          break;
        }
        case 'hide': this.dismissWindow(); this.host.hide(); break;
        case 'exit': void this.shutdown('window_close'); break;
      }
      return { state: this.snapshot() };
    } catch (error) {
      const issue = issueOf(error);
      if (issue === 'storage' || issue === 'secret') {
        // Run registration errors say nothing about local profile integrity.
        if (!loginEdit) {
          this.s.storageWarning = true;
          this.s.storageBlocked = this.host.store.storageBlocked || (!!this.auth && !this.host.store.grantCurrent());
          if (this.s.storageBlocked && active(this.s.stage)) this.halt('paused');
        }
        this.notify();
      }
      return { state: this.snapshot(), issue };
    }
  }

  shutdown(source?: ExitSource): Promise<void> {
    if (this.quitting) return this.quitting;
    const auth = source && !this.expired() && active(this.s.stage) ? this.auth : null;
    const { until } = this.s, deadline = this.deadline;
    this.stopped = true;
    this.dropPair();
    this.halt('paused');
    this.host.updater.stop();
    this.grantedAt = undefined;
    this.auth = null;
    this.quitting = Promise.resolve().then(async () => {
      if (!auth || !source) return;
      try {
        if (!this.host.store.grantCurrent()) return;
        if (until != null && (this.host.now() >= until || this.host.elapsed() >= deadline)) return;
        await this.host.api.exit(auth, source);
      } catch { /* Never replay on a different session. */ }
    }).finally(() => this.host.quit());
    return this.quitting;
  }
}
