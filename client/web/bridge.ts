import type { Bridge, Reply, Snapshot } from '../shared/model';
import type { Place, WindowControls } from '../shared/view';

interface TauriBridge {
  core: { invoke<T>(command: string, args?: object): Promise<T> };
  event: { listen<T>(name: string, listener: (event: { payload: T }) => void): Promise<() => void> };
}

declare global {
  interface Window {
    neko?: Bridge;
    nekoView?: WindowControls;
    __TAURI__?: TauriBridge;
  }
}

// Only these capabilities are used in the UI. Tests inject a bridge outside
// the package. Production has no URL, query flag or fallback for demo data.
export function desktop() {
  const api = window.__TAURI__;
  if (window.neko) return { bridge: window.neko, controls: window.nekoView };
  if (!api) throw new Error('No desktop host');
  const bridge: Bridge = {
    request: command => api.core.invoke<Reply>('request', { command }),
    subscribe(listener) {
      let closed = false;
      const ready = api.event.listen<Snapshot>('neko-state', e => { if (!closed) listener(e.payload); });
      return () => { closed = true; void ready.then(unlisten => unlisten()); };
    },
  };
  const controls: WindowControls = {
    resume: () => api.core.invoke<Place | undefined>('resume_view'),
    remember: view => { void api.core.invoke('remember_view', { view }); },
    interactive: () => { void api.core.invoke('interactive'); },
    visibility(listener) {
      const ready = api.event.listen<boolean>('neko-visibility', event => listener(event.payload));
      return () => { void ready.then(unlisten => unlisten()); };
    },
  };
  return { bridge, controls };
}
