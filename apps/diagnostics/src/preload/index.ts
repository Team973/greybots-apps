import { contextBridge, ipcRenderer, webUtils } from 'electron';

import { ipcChannels, type DiagnosticsApi } from '@shared/ipc';

// The only way from the window to the main process: each function in
// DiagnosticsApi becomes a call on the channel of the same name. The window
// never gets ipcRenderer itself.
const api = Object.fromEntries(
  ipcChannels.map((channel) => [channel, (...args: unknown[]) => ipcRenderer.invoke(channel, ...args)])
) as unknown as DiagnosticsApi;

contextBridge.exposeInMainWorld('diagnostics', api);

// A dropped file's path on disk, which the window can't see otherwise (and
// the main process needs, to import it).
contextBridge.exposeInMainWorld('droppedFiles', {
  pathFor: (file: File) => webUtils.getPathForFile(file)
});

contextBridge.exposeInMainWorld('onSyncState', (receive: (change: unknown) => void) => {
  const handler = (_event: unknown, change: unknown) => receive(change);
  ipcRenderer.on('sync-state', handler);
  return () => { ipcRenderer.removeListener('sync-state', handler); };
});

contextBridge.exposeInMainWorld('onShareRequest', (receive: () => void) => {
  const handler = () => receive();
  ipcRenderer.on('share-request', handler);
  return () => { ipcRenderer.removeListener('share-request', handler); };
});

contextBridge.exposeInMainWorld('onOpenRequest', (receive: () => void) => {
  const handler = () => receive();
  ipcRenderer.on('open-request', handler);
  return () => { ipcRenderer.removeListener('open-request', handler); };
});

contextBridge.exposeInMainWorld('onSettingsChanged', (receive: () => void) => {
  const handler = () => receive();
  ipcRenderer.on('settings-changed', handler);
  return () => { ipcRenderer.removeListener('settings-changed', handler); };
});

const recorder: import('@shared/performance').RecorderBridge = {
  read: () => ipcRenderer.invoke('perf:read'),
  begin: previous => ipcRenderer.invoke('perf:begin', previous),
  probe: id => ipcRenderer.invoke('perf:probe', id),
  ready: (id, clock) => ipcRenderer.invoke('perf:ready', id, clock),
  freeze: (id, end) => ipcRenderer.invoke('perf:freeze', id, end),
  chunk: (id, seq, data) => ipcRenderer.invoke('perf:chunk', id, seq, data),
  finish: (id, clock) => ipcRenderer.invoke('perf:finish', id, clock),
  abort: id => ipcRenderer.invoke('perf:abort', id),
  share: (id, on) => ipcRenderer.invoke('perf:share', id, on),
  discard: id => ipcRenderer.invoke('perf:discard', id),
  save: id => ipcRenderer.invoke('perf:save', id)
};
contextBridge.exposeInMainWorld('recorder', recorder);
