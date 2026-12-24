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
  resume: () => ipcRenderer.invoke('neko:resume'),
  remember: view => ipcRenderer.send('neko:place', view),
  interactive: () => ipcRenderer.send('neko:visible'),
};
contextBridge.exposeInMainWorld('neko', bridge);
contextBridge.exposeInMainWorld('nekoView', controls);
