import { contextBridge, ipcRenderer } from 'electron';
import type { Bridge, Snapshot } from '../shared/model';
import type { WindowControls } from '../shared/view';

const bridge: Bridge = {
  request: command => ipcRenderer.invoke('neko:request', command),
  subscribe(listener) {
    const show = (_event: unknown, state: Snapshot) => listener(state);
    ipcRenderer.on('neko:state', show);
    return () => { ipcRenderer.removeListener('neko:state', show); };
  },
};
const controls: WindowControls = {
  openReleases: () => ipcRenderer.invoke('neko:releases'),
  checkPackage: () => ipcRenderer.invoke('neko:check-package'),
  cancelPackage: () => ipcRenderer.send('neko:cancel-package'),
  resume: () => ipcRenderer.invoke('neko:resume'),
  remember: view => ipcRenderer.send('neko:place', view),
  interactive: () => ipcRenderer.send('neko:visible'),
  visibility(listener) {
    const event = (_event: unknown, open: boolean) => listener(open);
    ipcRenderer.on('neko:visibility', event);
    return () => { ipcRenderer.removeListener('neko:visibility', event); };
  },
};
contextBridge.exposeInMainWorld('neko', bridge);
contextBridge.exposeInMainWorld('nekoView', controls);
