const { app } = require('electron');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const configStore = require('./config-store');
const apiService = require('./api-service');
const { atomicWriteJson, readResilientJson } = require('./resilient-json-store');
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
    const { value } = readResilientJson(this._outboxPath());
    return scope && value?.version === 2 && value.scope === scope && Array.isArray(value.events)
      ? value.events.filter(event => event?.eventId && event.eventType === 'client_exit') : [];
  }

  _writeOutbox(events, scope = configStore.getQueueScope('lifecycle')) {
    // A stale backup could replay acknowledged events. A verified, atomic
    // replacement suffices for this bounded outbox.
    atomicWriteJson(this._outboxPath(), { version: 2, scope, events: events.slice(-100) }, { backup: false });
  }

  invalidateSession() {
    this._flight?.controller.abort();
    this._flight = null;
  }

  async flush() {
    const deviceKey = configStore.get('deviceKey');
    if (!deviceKey || configStore.sessionGeneration === null) return { sent: 0, pending: 0 };
    const scope = configStore.getQueueScope('lifecycle');
    if (this._flight?.scope === scope) return this._flight.promise;
    if (!this._readOutbox(scope).length) return { sent: 0, pending: 0 };
    this.invalidateSession();
    const flight = { scope, controller: new AbortController() };
    this._flight = flight;
    flight.promise = this._flush(deviceKey, scope, flight.controller.signal)
      .finally(() => { if (this._flight === flight) this._flight = null; });
    return flight.promise;
  }

  async _flush(deviceKey, scope, signal) {
    const sameSession = captureSession(configStore);
    const active = () => !signal.aborted && sameSession() && configStore.getQueueScope('lifecycle') === scope;
    const attempted = new Set();
    let sent = 0;
    // An explicit exit may append while a startup retry is in progress. Read
    // the current list after every await, and remove only the acknowledged ID.
    while (active()) {
      const event = this._readOutbox(scope).find(item => !attempted.has(item.eventId));
      if (!event) break;
      attempted.add(event.eventId);
      let receipt;
      try {
        receipt = await apiService.reportLifecycleEvent(deviceKey, event, signal);
      } catch {
        continue;
      }
      if (!active()) break;
      if (!acknowledged(receipt, 'eventId', event.eventId)) continue;
      const latest = this._readOutbox(scope);
      this._writeOutbox(latest.filter(item => item.eventId !== event.eventId), scope);
      sent += 1;
    }
    return { sent, pending: active() ? this._readOutbox(scope).length : 0 };
  }

  async recordUserExit(source) {
    if (!['tray', 'window_close'].includes(source) || !configStore.get('deviceKey')
      || configStore.sessionGeneration === null) return { skipped: true };
    const event = {
      eventId: crypto.randomUUID(),
      eventType: 'client_exit',
      reason: 'user_requested',
      source,
      runtimeSessionId,
      occurredAt: new Date().toISOString(),
      clientVersion,
    };
    const events = this._readOutbox(configStore.getQueueScope('lifecycle'));
    events.push(event);
    this._writeOutbox(events);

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
      if (!fs.existsSync(this._outboxPath())) this._writeOutbox([], null);
      return true;
    } catch {
      // Keep read-only configurations usable. Never claim an event was queued.
      return false;
    }
  }
}

module.exports = new LifecycleService();
