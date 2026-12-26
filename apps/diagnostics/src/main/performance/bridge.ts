import { app, dialog, ipcMain, powerMonitor, type BrowserWindow, type IpcMainInvokeEvent } from 'electron';
import { writeFile } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import type { Worker } from 'node:worker_threads';
import type { RecorderBridge } from '@shared/performance';
import { mcpStatus } from '../mcp/server';
import createWorker from './review-worker?nodeWorker';
import { validSender } from './sender';
import { Session } from './session';
import { recording } from './recorder';

let worker: Worker | undefined;
const session = new Session({ build: app.getVersion(), electron: process.versions.electron, platform: process.platform }, input =>
  new Promise((resolve, reject) => {
    const active = worker = createWorker({ workerData: input, resourceLimits: { maxOldGenerationSizeMb: 256 } });
    const timeout = setTimeout(() => void active.terminate(), 30000);
    active.once('message', resolve);
    active.once('error', reject);
    active.once('exit', () => {
      clearTimeout(timeout);
      if (worker === active) worker = undefined;
      reject(Error('Performance analysis ended.'));
    });
  })
);

let documentFrame: Electron.WebFrameMain | null = null;
export function observeWindow(window: BrowserWindow) {
  const contents = window.webContents;
  function lost() {
    documentFrame = null;
    session.interrupt();
  }
  contents.on('did-start-navigation', (details) => {
    if (details.isMainFrame && !details.isSameDocument) lost();
  });
  contents.on('dom-ready', () => { documentFrame = contents.mainFrame; });
  contents.on('render-process-gone', lost);
  contents.once('destroyed', lost);
}

export function registerRecorder(current: () => BrowserWindow | null, expected: string) {
  function verify(event: IpcMainInvokeEvent) {
    if (!validSender(event, current()?.webContents, documentFrame, expected)) throw Error('Invalid recorder window.');
  }
  function handle<K extends keyof RecorderBridge>(key: K, action: (event: IpcMainInvokeEvent, ...args: Parameters<RecorderBridge[K]>) => unknown) {
    ipcMain.handle('perf:' + key, (event, ...args) => {
      verify(event);
      if (args.length !== action.length - 1) throw Error('Invalid recorder request.');
      return action(event, ...args as Parameters<RecorderBridge[K]>);
    });
  }
  handle('read', (_event) => session.read());
  handle('begin', (_, previous) => session.begin(previous));
  handle('probe', (_, id) => session.probe(id, performance.now()));
  handle('ready', (_, id, value) => session.ready(id, value));
  handle('freeze', (_, id, end) => session.freeze(id, end));
  handle('chunk', (_, id, seq, data) => session.chunk(id, seq, data));
  handle('finish', (_, id, clock) => session.finish(id, clock));
  handle('abort', (_, id) => session.abort(id));
  handle('discard', (_, id) => session.discard(id));
  handle('share', (_, id, on) => {
    if (on && !mcpStatus(true).running) throw Error('MCP is off.');
    session.share(id, on);
  });
  handle('save', async (event, id) => {
    const result = session.frozen(id);
    const { filePath } = await dialog.showSaveDialog(current()!, { defaultPath: 'diagnostics-performance.json' });
    if (!filePath) return false;
    verify(event);
    session.frozen(id);
    await writeFile(filePath, JSON.stringify(result));
    return true;
  });
  powerMonitor.on('suspend', () => recording?.suspend());
  app.on('will-quit', () => {
    session.quit();
    void worker?.terminate();
  });
}
