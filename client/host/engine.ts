import {
  active, emptyUpdate, HISTORY, RECEIPTS, SAMPLE_MS, type Command, type PairCommand, type Receipt, type Reply,
  type Sample, type Snapshot, type Update,
} from '../shared/model';
import { endpoint, Fault, issueOf, parse } from '../shared/validate';
import { collect, example, type CaptureSource } from './privacy';
import type { Auth, ExitSource, Power, Protocol } from './protocol';
import type { Profile, Store } from './store';
import type { Updater } from './update';

export interface Environment {
  now(): number;
  elapsed(): number;
  random(): number;
  windows: boolean;
  device: string;
  canSave: boolean;
  source: CaptureSource;
  sample(at: number): Sample;
  power(): Power;
  previous(): Snapshot['previous'];
  getStartup(): boolean;
  setStartup(value: boolean): boolean;
  notify(state: Snapshot): void;
  hide(): void;
  quit(): void;
  store: Pick<Store, 'read' | 'write' | 'migration'>;
  api: Pick<Protocol, 'pair' | 'authorize' | 'send' | 'exit'>;
  updater: Pick<Updater, 'run' | 'clear' | 'stop'>;
}

function requireIdle(check: boolean) {
  if (!check) throw new Fault('busy');
}
interface Attempt { controller: AbortController; receipt?: Receipt }

// All user commands and clock ticks enter this single owner. Each operation
// holds exactly one abortable lease. No report is ever enqueued for replay.
export class Engine {
  private readonly s: Snapshot;
  private profile: Profile;
  private auth: Auth | null;
  private pairing?: AbortController;
  private flight?: Attempt;
  private serial = 0;
  private sampleAt = 0;
  private deadline = Infinity;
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
    const { profile, legacy, priorFeatures, warning, locked } = host.store.read();
    this.profile = profile;
    this.auth = profile.key ? { key: profile.key, endpoint: profile.endpoint } : null;
    this.s = {
      protocol: 1, version: NEKO_VERSION, runtime: 'electron', revision: 0, context: 0, now: host.now(),
      windows: host.windows, device: host.device, previous: this.previous(),
      prefs: profile.prefs, startup: host.getStartup(), legacy, priorFeatures, storageWarning: warning,
      paired: !!this.auth, saved: !!this.auth || locked, canSave: host.canSave, connecting: false,
      lockedCredential: locked, endpoint: profile.endpoint, stage: this.auth ? 'ready' : 'local',
      scope: { screen: false, title: false, excluded: profile.excluded },
      until: null, nextAt: null, lastAck: null, issue: null, receipts: [], samples: [], update: emptyUpdate(),
    };
  }

  snapshot(): Snapshot {
    const view = structuredClone(this.s);
    view.now = this.host.now();
    if (Number.isFinite(this.due)) view.nextAt = view.now + Math.max(0, this.due - this.host.elapsed());
    if (view.until != null) view.until = Math.min(view.until, view.now + Math.max(0, this.deadline - this.host.elapsed()));
    return view;
  }

  private notify() {
    if (!this.stopped) {
      this.s.revision++;
      this.host.notify(this.snapshot());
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
    return Math.max(0, Math.ceil(Math.min(this.sampleAt - mono, this.due - mono, this.deadline - mono,
      this.s.until == null ? Infinity : this.s.until - this.host.now())));
  }

  tick() {
    if (this.stopped) return;
    this.expired();
    const mono = this.host.elapsed();
    let changed = false;
    if (mono >= this.sampleAt) {
      this.sampleAt = mono + SAMPLE_MS; // skip missed samples on wake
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

  private alone() {
    this.s.previous = this.previous();
    if (this.s.previous === 'clear') return true;
    this.halt('paused');
    this.s.issue = 'legacy';
    this.notify();
    return false;
  }

  private async attempt(auth: Auth) {
    this.due = Infinity;
    if (!this.alone()) return;
    const op: Attempt = { controller: new AbortController() };
    this.flight = op;
    const { signal } = op.controller;
    this.s.stage = 'sending';
    this.notify();
    try {
      await this.host.api.authorize(auth, signal);
      if (!this.current(op) || !this.alone()) return;
      const data = await collect(this.s.scope, this.host.source, this.failures > 0, signal);
      if (!this.current(op) || (this.s.scope.screen && !this.alone())) return;
      const power = this.host.power();
      if (!this.current(op)) return;
      const receipt: Receipt = {
        id: ++this.serial, at: this.host.now(), acknowledgedAt: null, outcome: 'pending',
        title: data.title, screen: data.screen, imageResult: data.screen === 'mosaic' ? 'unknown' : 'none',
      };
      op.receipt = receipt;
      this.s.receipts.unshift(receipt);
      if (this.s.receipts.length > RECEIPTS) this.s.receipts.pop();
      const result = this.host.api.send(auth, data, power, signal);
      this.notify();
      const imageResult = await result;
      if (!this.current(op)) return;
      receipt.imageResult = imageResult;
      receipt.acknowledgedAt = this.s.lastAck = this.host.now();
      receipt.outcome = 'confirmed';
      this.failures = 0;
      this.s.issue = null;
      this.s.stage = 'confirmed';
      this.queue(this.s.prefs.interval * 1000);
    } catch (error) {
      if (!this.current(op)) return;
      const issue = issueOf(error);
      if (op.receipt) op.receipt.outcome = ['denied','limited'].includes(issue) ? 'rejected' : 'unknown';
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
    if (!this.flight || this.stopped) return;
    this.abortAttempt();
    this.failures = Math.max(this.failures, 1);
    this.s.stage = 'queued';
    this.queue(this.s.prefs.interval * 1000);
    this.notify();
  }

  private save(changes: Partial<Profile>, forgetting = false) {
    if (this.s.lockedCredential && !forgetting) throw new Fault('secret');
    const profile = { ...this.profile, ...changes };
    this.host.store.write(profile);
    this.profile = profile;
    this.s.storageWarning = false;
  }

  private async pair(cmd: PairCommand) {
    requireIdle(!this.auth && !this.pairing);
    if (this.s.lockedCredential || (cmd.remember && !this.s.canSave)) throw new Fault('secret');
    const op = new AbortController();
    this.pairing = op;
    this.s.connecting = true;
    this.notify();
    try {
      const origin = endpoint(cmd.endpoint);
      const key = await this.host.api.pair({ ...cmd, endpoint: origin }, op.signal);
      if (op.signal.aborted) throw new Fault('cancelled');
      this.save({ endpoint: origin, key: cmd.remember ? key : null });
      this.auth = { key, endpoint: origin };
      this.failures = 0;
      Object.assign(this.s, { paired: true, saved: cmd.remember, stage: 'ready', endpoint: origin,
        issue: null, lastAck: null, receipts: [] });
      this.s.context++;
    } finally {
      if (this.pairing === op) {
        this.pairing = undefined;
        this.s.connecting = false;
        this.notify();
      }
    }
  }

  cancelPair() {
    if (!this.pairing) return;
    this.pairing.abort();
    this.pairing = undefined;
    this.s.connecting = false;
    this.s.context++;
    this.notify();
  }

  private forget() {
    this.cancelPair();
    this.halt('paused');
    this.auth = null;
    this.profile.key = null;
    Object.assign(this.s, { stage: 'local', paired: false, lastAck: null, receipts: [],
      scope: { title: false, screen: false, excluded: this.profile.excluded } });
    try {
      this.save({ key: null }, true);
      this.s.lockedCredential = this.s.saved = false;
    } catch (error) {
      this.s.storageWarning = true;
      this.s.lockedCredential = this.s.saved;
      throw error;
    } finally { this.notify(); }
  }

  private start(cmd: Extract<Command, { kind: 'start' }>) {
    if (!this.auth || this.s.stage === 'denied') throw new Fault('denied');
    requireIdle(!active(this.s.stage) && !this.pairing && !this.handedOff);
    this.s.previous = this.previous();
    if (this.s.previous !== 'clear') {
      this.s.issue = 'legacy';
      this.notify();
      throw new Fault('legacy');
    }
    if (!this.s.windows && (cmd.scope.title || cmd.scope.screen)) throw new Fault('unavailable');
    if (JSON.stringify(this.profile.excluded) !== JSON.stringify(cmd.scope.excluded)) {
      this.save({ excluded: [...cmd.scope.excluded] });
    }
    this.s.scope = structuredClone(cmd.scope);
    this.s.context++;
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
    try {
      const c = parse(value);
      if (this.stopped) throw new Fault('cancelled');
      this.expired();
      if ('context' in c && c.context !== this.s.context) throw new Fault('stale');
      switch (c.kind) {
        case 'read': break;
        case 'recheck':
          if (active(this.s.stage)) this.alone();
          else {
            this.s.previous = this.previous();
            if (this.s.previous === 'clear' && this.s.issue === 'legacy') this.s.issue = null;
            this.notify();
          }
          break;
        case 'rules':
          // Editing the filter never grants consent or resumes the last session.
          requireIdle(!active(this.s.stage) && !this.pairing && !this.handedOff);
          this.save({ excluded: [...c.excluded] });
          this.s.scope.excluded = [...c.excluded];
          this.s.context++;
          this.notify();
          break;
        case 'preview': return { state: this.snapshot(), preview: example(c.scope, c.example) };
        case 'pair': await this.pair(c); break;
        case 'cancel':
          this.cancelPair();
          if (['checking','downloading'].includes(this.s.update.phase)) this.host.updater.clear();
          break;
        case 'start': this.start(c); break;
        case 'pause':
          this.cancelPair();
          if (active(this.s.stage)) { this.halt('paused'); this.notify(); }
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
        case 'migrate': {
          requireIdle(!active(this.s.stage) && !this.pairing);
          if (this.s.lockedCredential) throw new Fault('secret');
          this.profile = this.host.store.migration(c.apply);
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
          if (!this.s.windows) throw new Fault('unavailable');
          this.s.startup = this.host.setStartup(c.enabled);
          this.notify();
          if (this.s.startup !== c.enabled) throw new Fault('storage');
          break;
        case 'checkUpdate': case 'download': case 'install': case 'rollback': {
          if (!this.s.windows) throw new Fault('unavailable');
          const launch = c.kind === 'install' || c.kind === 'rollback';
          requireIdle(!this.handedOff && (!launch || (!this.pairing && !active(this.s.stage))));
          if (launch) this.handedOff = true;
          try {
            await this.host.updater.run(c.kind, this.s.prefs.channel);
            if (launch) await this.shutdown();
          } finally { if (launch) this.handedOff = false; }
          break;
        }
        case 'hide': this.host.hide(); break;
        case 'exit': void this.shutdown('window_close'); break;
      }
      return { state: this.snapshot() };
    } catch (error) {
      const issue = issueOf(error);
      if (issue === 'storage' || issue === 'secret') {
        this.s.storageWarning = true;
        this.notify();
      }
      return { state: this.snapshot(), issue };
    }
  }

  shutdown(source?: ExitSource): Promise<void> {
    if (this.quitting) return this.quitting;
    const auth = source && !this.expired() && active(this.s.stage) ? this.auth : null;
    this.stopped = true;
    this.cancelPair();
    this.halt('paused');
    this.host.updater.stop();
    this.auth = null;
    this.quitting = Promise.resolve().then(async () => {
      if (auth && source) {
        try { await this.host.api.exit(auth, source); } catch { /* Never replay on a different session. */ }
      }
    }).finally(() => this.host.quit());
    return this.quitting;
  }
}
