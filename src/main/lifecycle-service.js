const { app } = require('electron');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const configStore = require('./config-store');
const apiService = require('./api-service');
const { atomicWriteJson, parseJsonFile } = require('./resilient-json-store');
const { runtimeSessionId } = require('./runtime-session');
const { captureSession, acknowledged } = require('./session-scope');
const { version: clientVersion } = require('../../package.json');

class LifecycleService {
  _outboxPath() {
    // Version 1 had no destination or device binding. Leave it untouched for
    // rollback and never infer ownership from credentials present at startup.
    return path.join(app.getPath('userData'), 'lifecycle-outbox-v2.json');
  }

  _readOutbox(scope) {
    // Never restore a stale backup containing already acknowledged events.
    let value;
    try { value = parseJsonFile(this._outboxPath()); }
    catch (error) {
      if (error?.code === 'ENOENT') return [];
      throw error;
    }
    if (value.version !== 2 || !Array.isArray(value.events)) throw new Error('invalid lifecycle outbox');
    if (!scope || value.scope !== scope) return [];
    // IDs must remain comparable across repeated JSON reads.
    return value.events.filter(event => typeof event?.eventId === 'string'
      && event.eventId && event.eventType === 'client_exit');
  }

  _writeOutbox(events, scope) {
    // A stale backup could replay acknowledged events. A verified, atomic
    // replacement suffices for this bounded outbox.
    atomicWriteJson(this._outboxPath(), { version: 2, scope, events: events.slice(-100) }, { backup: false });
  }

  invalidateSession() {
    this._flight?.controller.abort();
    this._flight = null;
  }

  async flush() {
    let deviceKey, scope;
    try {
      deviceKey = configStore.get('deviceKey');
      if (!deviceKey || configStore.sessionGeneration === null) return { sent: 0, pending: 0 };
      scope = configStore.getQueueScope('lifecycle');
      if (!scope) return { sent: 0, pending: 0 };
      if (this._flight?.scope === scope) return this._flight.promise;
      if (!this._readOutbox(scope).length) return { sent: 0, pending: 0 };
    } catch {
      return { sent: 0, pending: null };
    }
    this.invalidateSession();
    const flight = { scope, controller: new AbortController(), sent: 0 };
    this._flight = flight;
    flight.promise = this._flush(deviceKey, flight)
      .catch(() => ({ sent: flight.sent, pending: null }))
      .finally(() => { if (this._flight === flight) this._flight = null; });
    return flight.promise;
  }

  async _flush(deviceKey, flight) {
    const { scope, controller: { signal } } = flight;
    const sameSession = captureSession(configStore);
    const active = () => !signal.aborted && sameSession() && configStore.getQueueScope('lifecycle') === scope;
    const attempted = new Set();
    // An explicit exit may append while a startup retry is in progress. Read
    // the current list after every await, and remove only the acknowledged ID.
    while (active()) {
      const events = this._readOutbox(scope);
      // A failed read or atomic replacement after a receipt must retry the
      // removal before sending again. Only one removal can be outstanding.
      if (this._removal?.scope === scope) {
        const remaining = events.filter(item => item.eventId !== this._removal.eventId);
        if (remaining.length !== events.length) this._writeOutbox(remaining, scope);
        this._removal = null;
        continue;
      }
      const event = events.find(item => !attempted.has(item.eventId));
      if (!event) return { sent: flight.sent, pending: events.length };
      attempted.add(event.eventId);
      let receipt;
      try {
        receipt = await apiService.reportLifecycleEvent(deviceKey, event, signal);
      } catch {
        continue;
      }
      if (!active()) break;
      if (!acknowledged(receipt, 'eventId', event.eventId)) continue;
      this._removal = { scope, eventId: event.eventId };
      flight.sent += 1;
    }
    return { sent: flight.sent, pending: 0 };
  }

  async recordUserExit(source) {
    if (!['tray', 'window_close'].includes(source)) return { skipped: true };
    let event;
    try {
      if (!configStore.get('deviceKey') || configStore.sessionGeneration === null) return { skipped: true };
      const scope = configStore.getQueueScope('lifecycle');
      if (!scope) return { skipped: true };
      const events = this._readOutbox(scope);
      event = {
        eventId: crypto.randomUUID(),
        eventType: 'client_exit',
        reason: 'user_requested',
        source,
        runtimeSessionId,
        occurredAt: new Date().toISOString(),
        clientVersion,
      };
      events.push(event);
      this._writeOutbox(events, scope);
    } catch {
      return { skipped: true, queued: false };
    }

    let timer;
    try {
      await Promise.race([
        this.flush(),
        new Promise((resolve) => { timer = setTimeout(() => resolve({ timedOut: true }), 1500); }),
      ]);
    } finally {
      clearTimeout(timer);
    }
    return { queued: true, eventId: event.eventId };
  }

  ensureOutbox() {
    try {
      const file = this._outboxPath();
      fs.mkdirSync(path.dirname(file), { recursive: true });
      try {
        fs.writeFileSync(file, JSON.stringify({ version: 2, scope: null, events: [] }) + '\n', { flag: 'wx' });
      } catch (error) {
        return error?.code === 'EEXIST' && fs.statSync(file).isFile();
      }
      return true;
    } catch {
      // Keep read-only configurations usable. Never claim an event was queued.
      return false;
    }
  }
}

module.exports = new LifecycleService();
