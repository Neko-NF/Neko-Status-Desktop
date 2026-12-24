// Runs in the top-level application document only. Tauri's global convenience
// API is disabled. Rust grants no plugin commands or general event permissions.
(() => {
  if (window.top !== window) return;
  const allowed = new Set(['request', 'resume_view', 'remember_view', 'interactive']);
  const listeners = new Map([['neko-state', new Set()], ['neko-visibility', new Set()]]);
  let channel;
  let lastVisibility = -1;
  let epoch;
  const core = Object.freeze({
    async invoke(command, args) {
      if (!allowed.has(command)) throw 'denied';
      // Bind intent at dispatch time. The same WebView can be reused after
      // a quick hide/reopen, even while an earlier invocation is in flight.
      if (command === 'request' && args?.command?.kind !== 'read') {
        args = { ...args, epoch };
      }
      // A rendered page without the live subscription is not ready.
      if (command === 'interactive') {
        if (!channel) throw 'denied';
        await channel;
      }
      return window.__TAURI_INTERNALS__.invoke(command, args);
    }
  });
  // Large state packets may be fetched asynchronously. The application
  // orders them by revision. Never queue a lock/hide behind such a packet.
  async function watch() {
    const ipc = window.__TAURI_INTERNALS__;
    const id = ipc.transformCallback(({ message, index, end }) => {
      if (end) {
        ipc.unregisterCallback(id);
        return;
      }
      if (!message || !Number.isSafeInteger(index) || index < 0) return;
      if (message.event === 'neko-visibility') {
        if (typeof message.payload !== 'boolean') return;
        if (index <= lastVisibility) return;
        const next = Number.isSafeInteger(message.epoch) ? message.epoch : undefined;
        if (next < epoch) return;
        lastVisibility = index;
        // A fast reopen may reach us ahead of its hide. Retire the old
        // form before allowing listeners to use the new visibility cycle.
        if (message.payload && next > epoch + 1) {
          for (const notify of listeners.get('neko-visibility')) notify({ payload: false });
        }
        epoch = next;
      }
      const target = listeners.get(message.event);
      if (target) for (const notify of target) notify({ payload: message.payload });
    });
    try {
      const initial = await ipc.invoke('watch_view', { events: '__CHANNEL__:' + id });
      if (lastVisibility < 0) epoch = initial;
    } catch (error) {
      ipc.unregisterCallback(id);
      throw error;
    }
  }
  const event = Object.freeze({
    async listen(name, notify) {
      const target = listeners.get(name);
      if (!target || typeof notify !== 'function') throw 'denied';
      target.add(notify);
      try {
        await (channel ??= watch());
      } catch (error) {
        target.delete(notify);
        throw error;
      }
      return () => target.delete(notify);
    }
  });
  Object.defineProperty(window, '__TAURI__', { value: Object.freeze({ core, event }) });
  for (const name of ['dragover', 'drop', 'contextmenu']) {
    document.addEventListener(name, event => event.preventDefault());
  }
})();
