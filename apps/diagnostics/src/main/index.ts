import { app, BrowserWindow, clipboard, ClipboardItem, dialog, ipcMain, shell } from 'electron';
import { promises as fs } from 'node:fs';
import { dirname, join } from 'node:path';

import { batchIndicator, type TransferIndicator } from '@shared/log-library';
import { libraryAction, libraryBusy, libraryFiles, libraryState, libraryTransfers, startLibrary } from './log-library/service';
import { dispatch } from './sync/engine';
import { Publisher, stateChanged, publishTo } from './sync/publisher';
import { incomingShare } from '@shared/share';
import { createShare, resolveShare } from './share-service';
import { pathToFileURL } from 'node:url';
import { registerRecorder, observeWindow } from './performance/bridge';
import { recording } from './performance/recorder';
import { ipcChannels, type DiagnosticsApi } from '@shared/ipc';
import type { OpenRequest } from '@shared/mcp';
import { libraryKinds, type LibraryKind } from '@shared/library';
import { newStarters, outdatedStarter, starterLibrary } from '@shared/starters';
import { normalizeSettings, settingsErrors, type Settings } from '@shared/settings';
import { accountName, accountStatus, deleteItem, signIn, signOut, startCloudSync, syncLibrary, syncSoon } from './cloud-sync';
import { checkConnection } from './connection-check';
import { chooseImport, importStatus, runImport } from './import-service';
import { earlierRuns, liveStatus } from './live-service';
import { getLibraryItem, listLibrary, saveLibraryItem, storeLibraryItem } from './library-store';
import { clearRobotLogs, offloadedFiles, offloadStatus, resumeTurbo, resumeTurboOnQuit, runOffload, watchForRobot } from './offload-service';
import { exportLogLine } from '@shared/io-log';
import { libraryRequest, syncSettingsChanges } from './log-library/controls';
import { ioLog, ioLogFile, ioLogSince } from './io-log';
import { deleteNote, saveNote } from './notes-store';
import { addModel, listModels, readModelFile, removeModel } from './robot-models';
import { cancelReports, deleteReport, exportReports, generateReport, importReports, listReports, loadReport, pipelineStatus, runPipelines } from './reports';
import { followMcp, mcpStatus } from './mcp/server';
import { loadSettings, onSettings, storeSettings } from './settings-store';
import {
  acceptCtreLicense,
  deleteLog,
  downloadOwlet,
  hootStatus,
  openSignalLog,
  readValues,
  owletStatus,
  readRecords,
  readSignal,
  sessionEvents,
  signalLogs,
  watchOwlet
} from './signals-service';
import { dataDirectory, ensureStorageLayout, openDataDirectory, storageInfo } from './storage';
import { cancelUsbExport, chooseUsbFolder, exportToUsb, recentExports, usbStatus, watchUsbDrives } from './usb-service';
import { cancelEventZip, eventZipStatus, saveEventZip } from './event-zip-service';

let mainWindow: BrowserWindow | null = null;

// The most values one readRecords sends.
const maxRecords = 20000;

// In development the app runs in the stock Electron binary, which would show
// Electron's icon, so it's given the one the installers are built with
// (build/, electron-builder's buildResources). A packaged app has it built in.
const devIcon = app.isPackaged ? undefined : join(app.getAppPath(), 'build', 'icon.png');

// Windows groups taskbar buttons, and picks their icon, by app ID. Without
// one of its own, a development run is grouped under electron.exe and shows
// Electron's icon whatever the window's is. The installed app uses its
// installer's appId (electron-builder.yml), which its Start menu shortcut
// has too, and which notifications need; a development run gets its own, so
// the two aren't grouped together.
if (process.platform === 'win32') app.setAppUserModelId(app.isPackaged ? 'com.team973.diagnostics' : 'com.team973.diagnostics.dev');

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1200,
    height: 800,
    minWidth: 720,
    minHeight: 520,
    show: false,
    autoHideMenuBar: true,
    backgroundColor: '#0d1117',
    title: `Greybots Diagnostics ${app.getVersion()}`,
    icon: devIcon,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      // The window is a web page and is treated like one: no Node, and only
      // the functions the preload script hands it.
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });

  mainWindow.once('ready-to-show', () => mainWindow?.show());
  mainWindow.on('closed', () => { mainWindow = null; });

  // Nothing in the app opens another window or leaves the app's own page.
  // Web links go to the person's browser.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https://')) shell.openExternal(url);
    return { action: 'deny' };
  });
  mainWindow.webContents.on('will-navigate', (event) => event.preventDefault());

  observeWindow(mainWindow);
  loadPage(mainWindow);
}

// The app's page, at a route (`/print/report/<id>`) or where it starts.
function loadPage(window: BrowserWindow, route = '') {
  // electron-vite sets this while `npm run dev` is serving the window.
  const devUrl = process.env.ELECTRON_RENDERER_URL;
  if (!app.isPackaged && devUrl) return window.loadURL(route ? `${devUrl}#${route}` : devUrl);
  return window.loadFile(join(__dirname, '../renderer/index.html'), route ? { hash: route } : undefined);
}

// Letter paper's printable width at half-inch margins: 7.5 in at 96 px an inch.
const pageWidthPx = 720;
const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

// A report as a PDF: drawn for paper in a hidden window the width of the
// page (the whole report, in the light theme, nothing of the app around
// it), then printed with its name and page numbers along the bottom.
async function reportPdf(id: string, name: string): Promise<Buffer> {
  const window = new BrowserWindow({
    show: false,
    width: pageWidthPx,
    height: 1000,
    useContentSize: true,
    webPreferences: { preload: join(__dirname, '../preload/index.js'), contextIsolation: true, nodeIntegration: false, sandbox: true }
  });
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', (event) => event.preventDefault());
  try {
    await loadPage(window, `/print/report/${encodeURIComponent(id)}`);
    // The page says when it's drawn: the report read, its charts sized.
    const until = Date.now() + 30_000;
    let state = '';
    while (Date.now() < until) {
      state = String(await window.webContents.executeJavaScript('document.body.dataset.ready ?? ""'));
      if (state) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    if (state !== 'yes') throw new Error(state && state !== 'yes' ? state : 'The report took too long to lay out.');
    const footer = `<div style="width: 100%; padding: 0 0.5in; display: flex; justify-content: space-between; font: 8px sans-serif; color: #666;">
      <span>${escapeHtml(name)}</span><span><span class="pageNumber"></span> of <span class="totalPages"></span></span></div>`;
    return await window.webContents.printToPDF({
      pageSize: 'Letter',
      printBackground: true,
      margins: { top: 0.5, bottom: 0.6, left: 0.5, right: 0.5 },
      displayHeaderFooter: true,
      headerTemplate: '<span></span>',
      footerTemplate: footer
    });
  } finally {
    window.destroy();
  }
}

// One handler per function the window can call (see shared/ipc.ts).
// Notes go only on logs in the data folder: the window names the log.
async function knownLog(settings: Settings, id: string) {
  if (!(await signalLogs(settings)).some((log) => log.id === id)) throw new Error('That log is not in the data folder.');
}

function libraryKind(kind: unknown): LibraryKind {
  if (!libraryKinds.includes(kind as LibraryKind)) throw new Error('There is no such kind of library item.');
  return kind as LibraryKind;
}

// Starters in the library that nobody has changed, brought up to date when
// a starter changes (Power Analysis now covers only the time the robot is
// enabled). One someone has changed is left as it is.
//
// Starters added since (newStarters) are put in a library that has the
// starters, once: which have been is kept in library/offered-starters.json,
// so one someone deletes stays deleted.
async function upgradeStarters() {
  const settings = await loadSettings();
  const offeredPath = join(dataDirectory(settings), 'library', 'offered-starters.json');
  const offered = new Set<string>(await fs.readFile(offeredPath, 'utf-8').then((text) => JSON.parse(text) as string[]).catch(() => []));
  const starters = starterLibrary();
  const kept = await Promise.all(starters.map((starter) => getLibraryItem(settings, starter.kind, starter.id)));
  const hasStarters = kept.some((item, i) => item && !newStarters.includes(starters[i].id));
  let changed = 0;
  for (const [i, starter] of starters.entries()) {
    const item = kept[i];
    if (item && outdatedStarter(item, starter)) {
      await storeLibraryItem(settings, { ...starter, cloud: item.cloud });
      changed += 1;
    } else if (!item && hasStarters && newStarters.includes(starter.id) && !offered.has(starter.id)) {
      await storeLibraryItem(settings, starter);
      changed += 1;
    }
    if (newStarters.includes(starter.id) && (item || hasStarters)) offered.add(starter.id);
  }
  await fs.mkdir(dirname(offeredPath), { recursive: true });
  await fs.writeFile(offeredPath, JSON.stringify([...offered]), 'utf-8');
  if (changed) syncSoon();
}

let pendingShare = incomingShare(process.argv);
function receiveShare(args: string[]) {
  const link = incomingShare(args);
  if (!link) return;
  pendingShare = link;
  mainWindow?.webContents.send('share-request');
}

// What an assistant wants shown, until the window's taken it.
let pendingOpen: OpenRequest | null = null;
function showRequested(request: OpenRequest) {
  pendingOpen = request;
  // It asks once it's loaded, if it isn't open yet.
  if (!mainWindow) createWindow();
  else mainWindow.webContents.send('open-request');
  if (mainWindow?.isMinimized()) mainWindow.restore();
  mainWindow?.focus();
  // Links open from a browser or terminal, which has the focus on macOS.
  app.focus({ steal: true });
}
const mcpControls = { syncView: async () => (await publisher.snapshot()).view, show: showRequested };

// How the transfers of every kind are going, in one icon for the nav bar.
function transferIndicator(): TransferIndicator {
  const library = libraryTransfers().map(batchIndicator);
  const robot = offloadStatus();
  const usb = usbStatus();
  const imports = importStatus();
  if (library.includes('running') || robot.running || usb.exporting || imports.running ||
      usb.autoImport?.state === 'importing') return 'running';
  if (library.includes('attention') || robot.lastRun?.errors.length || usb.lastExport?.failed.length ||
      usb.lastExport?.problem || usb.autoImport?.state === 'error' || usb.autoImport?.counts?.failed ||
      imports.last?.problems.length || imports.last?.files.some(f => f.outcome === 'error' || f.outcome === 'conflict'))
    return 'attention';
  if (library.includes('cancelled') || robot.lastRun?.interrupted || usb.lastExport?.cancelled ||
      usb.autoImport?.state === 'interrupted') return 'cancelled';
  return library.length || robot.lastRun || usb.lastExport || imports.last ? 'complete' : 'idle';
}

const publisher = new Publisher({
  library: libraryState,
  files: libraryFiles,
  robot: offloadStatus,
  usb: usbStatus,
  imports: importStatus,
  zip: eventZipStatus,
  indicator: transferIndicator
}, (change) => mainWindow?.webContents.send('sync-state', change));
publishTo(publisher);

const handlers: DiagnosticsApi = {
  getSyncState: () => publisher.snapshot(),
  async libraryAction(action) {
    if (!action || typeof action !== 'object') throw Error('Invalid library action.');
    const message = libraryRequest(action);
    if (message) ioLog({ area: 'library', op: 'UI request', outcome: 'ok', message });
    await libraryAction(action);
  },
  createShare, resolveShare,
  async takeShare() {
    const link = pendingShare;
    pendingShare = null;
    return link;
  },
  async takeOpenRequest() {
    const request = pendingOpen;
    pendingOpen = null;
    return request;
  },
  async getMcpStatus() {
    return mcpStatus((await loadSettings()).mcpServer);
  },
  async setMcpServer(on) {
    await storeSettings({ ...(await loadSettings()), mcpServer: on === true });
    await followMcp(on === true, mcpControls);
    return mcpStatus(on === true);
  },
  async getAppInfo() {
    return { version: app.getVersion(), platform: process.platform };
  },
  async getSettings() {
    return loadSettings();
  },
  async saveSettings(settings) {
    // Accepting CTRE's licence is its own step (acceptCtreLicense), and so
    // is the MCP server (setMcpServer): not something a Save from an older
    // copy of the settings can change.
    const previous = await loadSettings();
    const next = { ...normalizeSettings(settings), ctreLicenseAccepted: previous.ctreLicenseAccepted, mcpServer: previous.mcpServer };
    const errors = settingsErrors(next);
    if (libraryBusy() && dataDirectory(next) !== dataDirectory(await loadSettings())) {
      errors.dataDirectory = 'Wait for the library operation to finish before changing directories.';
    }
    if (Object.keys(errors).length > 0) return { settings: await loadSettings(), errors };

    await storeSettings(next);
    stateChanged('library', true);
    for (const message of syncSettingsChanges(previous, next)) {
      ioLog({ area: 'library', op: 'UI setting saved', outcome: 'ok', message });
    }
    return { settings: next, errors };
  },
  async importLogs(paths, fallbackTeam) {
    return runImport(paths, fallbackTeam);
  },
  async chooseImport(folders) {
    return chooseImport(folders);
  },
  async exportToUsb(logIds, destination) {
    return exportToUsb(Array.isArray(logIds) ? logIds.map(String) : [], String(destination ?? ''));
  },
  async chooseUsbFolder() {
    return chooseUsbFolder();
  },
  async cancelUsbExport() {
    cancelUsbExport();
  },
  async getRecentExports() {
    return recentExports();
  },
  async saveEventZip(options) {
    return saveEventZip(options && typeof options === 'object' ? options : {});
  },
  async cancelEventZip() {
    cancelEventZip();
  },
  async getIoLog(after) {
    return ioLogSince(Number(after) || 0);
  },
  async exportTransferLog() {
    const rows = ioLogSince(0).entries;
    const result = await dialog.showSaveDialog({
      title: 'Export redacted transfer log for this session',
      defaultPath: 'diagnostics-transfers-' + new Date().toISOString().slice(0, 10) + '.log',
      filters: [{ name: 'Log file', extensions: ['log'] }]
    });
    if (result.canceled || !result.filePath) return false;
    const header = `Greybots Diagnostics ${app.getVersion()} · ${process.platform} ${process.arch} · Electron ${process.versions.electron}`;
    await fs.writeFile(result.filePath, [header, ...rows.map(exportLogLine), ''].join('\n'), 'utf8');
    return true;
  },
  async showIoLog() {
    // Its folder until there's a line in it.
    const file = ioLogFile();
    if (await fs.stat(file).then(() => true, () => false)) shell.showItemInFolder(file);
    else await shell.openPath(dirname(file));
  },
  async showEventZip() {
    const zip = eventZipStatus().last;
    if (zip && !zip.cancelled && !zip.problem) shell.showItemInFolder(zip.path);
  },
  async chooseDataDirectory() {
    const options: Electron.OpenDialogOptions = {
      title: 'Choose where diagnostics data is kept',
      defaultPath: dataDirectory(await loadSettings()),
      properties: ['openDirectory', 'createDirectory']
    };
    const result = mainWindow ? await dialog.showOpenDialog(mainWindow, options) : await dialog.showOpenDialog(options);
    return result.canceled ? null : result.filePaths[0] ?? null;
  },
  async getStorageInfo() {
    return storageInfo(await loadSettings());
  },
  async openDataDirectory() {
    return openDataDirectory(await loadSettings());
  },
  async checkConnection() {
    return checkConnection(await loadSettings());
  },
  async startOffload(turbo) {
    return runOffload(false, undefined, turbo === true);
  },
  async resumeRobotCode() {
    return resumeTurbo();
  },
  async clearRobotLogs(downloadedAt, count) {
    if (typeof downloadedAt !== 'string' || typeof count !== 'number') throw new Error('Not a request to clear logs.');
    return clearRobotLogs(downloadedAt, count);
  },
  async getOffloadedFiles(query) {
    return offloadedFiles(await loadSettings(), query);
  },
  async getSignalLogs() {
    return signalLogs(await loadSettings());
  },
  async deleteLog(id) {
    return deleteLog(await loadSettings(), String(id)).finally(() => dispatch({ type: 'changed', store: 'local' }));
  },
  async openSignalLog(id) {
    return openSignalLog(await loadSettings(), id);
  },
  async readSignal(id, key, range) {
    return readSignal(await loadSettings(), id, key, range);
  },
  async readRecords(id, key, range, max) {
    return readRecords(await loadSettings(), id, String(key), range, Math.max(1, Math.min(Number(max) || 1, maxRecords)));
  },
  async getHootStatus(id) {
    return hootStatus(await loadSettings(), id);
  },
  async readValues(id, keys, time) {
    return readValues(await loadSettings(), id, keys, time);
  },
  async getEvents(id) {
    return sessionEvents(await loadSettings(), id);
  },
  async saveNote(id, note) {
    const settings = await loadSettings();
    await knownLog(settings, id);
    return saveNote(settings, id, { id: typeof note.id === 'string' ? note.id : undefined, time: Number(note.time), text: String(note.text) });
  },
  async deleteNote(id, noteId) {
    const settings = await loadSettings();
    await knownLog(settings, id);
    return deleteNote(settings, id, String(noteId));
  },
  async copyImage(png) {
    // Only a PNG: the window says what goes on the clipboard, not anything.
    const bytes = new Uint8Array(png);
    const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
    if (!signature.every((byte, i) => bytes[i] === byte)) return "That isn't an image.";
    await clipboard.write([new ClipboardItem({ 'image/png': new Blob([bytes], { type: 'image/png' }) })]);
    return '';
  },
  async getLiveStatus(id) {
    return liveStatus(id);
  },
  async getEarlierRuns() {
    return earlierRuns();
  },
  async getOwletStatus() {
    return owletStatus();
  },
  async acceptCtreLicense() {
    return acceptCtreLicense();
  },
  async downloadOwlet() {
    return downloadOwlet();
  },
  async getLibrary<K extends LibraryKind>(kind: K) {
    return listLibrary(await loadSettings(), libraryKind(kind) as K);
  },
  async saveLibraryItem(item) {
    libraryKind((item as { kind?: unknown })?.kind);
    const saved = await saveLibraryItem(await loadSettings(), item, accountName());
    syncSoon();
    return saved;
  },
  async deleteLibraryItem(kind, id) {
    return deleteItem(await loadSettings(), libraryKind(kind), String(id));
  },
  async addStarters() {
    const settings = await loadSettings();
    let added = 0;
    for (const item of starterLibrary()) {
      if (await getLibraryItem(settings, item.kind, item.id)) continue;
      await storeLibraryItem(settings, item);
      added += 1;
    }
    await upgradeStarters();
    if (added) syncSoon();
    return added;
  },
  async getReports() {
    return listReports(await loadSettings());
  },
  async getReport(id) {
    return loadReport(await loadSettings(), String(id));
  },
  async generateReport(templateId, logId) {
    const settings = await loadSettings();
    await knownLog(settings, logId);
    return generateReport(settings, String(templateId), logId);
  },
  async deleteReport(id) {
    return deleteReport(await loadSettings(), String(id));
  },
  async runPipeline(pipelineId, logIds) {
    const settings = await loadSettings();
    for (const id of logIds) await knownLog(settings, id);
    return runPipelines(logIds, 'manual', String(pipelineId));
  },
  async getPipelineStatus() {
    return pipelineStatus();
  },
  async getRobotModels() {
    return listModels(await loadSettings());
  },
  async addRobotModel() {
    const options: Electron.OpenDialogOptions = {
      title: "Choose a robot model's folder (with model.glb in it)",
      properties: ['openDirectory']
    };
    const result = mainWindow ? await dialog.showOpenDialog(mainWindow, options) : await dialog.showOpenDialog(options);
    if (result.canceled || !result.filePaths[0]) return null;
    return addModel(await loadSettings(), result.filePaths[0]);
  },
  async removeRobotModel(id) {
    return removeModel(await loadSettings(), String(id));
  },
  async readModelFile(id, file) {
    return readModelFile(await loadSettings(), String(id), String(file));
  },
  async savePdf(reportId) {
    if (!mainWindow) return '';
    const report = await loadReport(await loadSettings(), String(reportId));
    if (!report) throw new Error('That report is gone.');
    const name = `${report.name.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').slice(0, 150) || 'Report'}.pdf`;
    const result = await dialog.showSaveDialog(mainWindow, {
      title: 'Save the report as a PDF',
      defaultPath: join(app.getPath('documents'), name),
      filters: [{ name: 'PDF', extensions: ['pdf'] }]
    });
    if (result.canceled || !result.filePath) return '';
    await fs.writeFile(result.filePath, await reportPdf(report.id, report.name));
    return result.filePath;
  },
  async cancelReports() {
    cancelReports();
  },
  async exportReports() {
    if (!mainWindow) return null;
    const picked = await dialog.showOpenDialog(mainWindow, {
      title: 'Export all reports into a folder',
      defaultPath: app.getPath('documents'),
      properties: ['openDirectory', 'createDirectory']
    });
    if (picked.canceled || !picked.filePaths[0]) return null;
    return exportReports(await loadSettings(), picked.filePaths[0], (report) => reportPdf(report.id, report.name));
  },
  async importReports() {
    if (!mainWindow) return null;
    const picked = await dialog.showOpenDialog(mainWindow, {
      title: 'Import reports',
      defaultPath: app.getPath('documents'),
      filters: [{ name: 'Reports', extensions: ['json'] }],
      properties: ['openFile', 'multiSelections']
    });
    if (picked.canceled || picked.filePaths.length === 0) return null;
    return importReports(await loadSettings(), picked.filePaths);
  },
  async getAccount() {
    return accountStatus();
  },
  async signIn(email, password) {
    return signIn(String(email), String(password));
  },
  async signOut() {
    return signOut();
  },
  async syncLibrary() {
    return syncLibrary();
  }
};

// A second copy would fight the first over the robot and the data folder, so
// starting the app again just brings the running one forward.
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('open-url', (event, url) => {
    event.preventDefault();
    receiveShare([url]);
  });
  app.on('second-instance', (_event, args) => {
    receiveShare(args);
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  });

  app.whenReady().then(async () => {
    if (app.isPackaged) app.setAsDefaultProtocolClient('greybots-diagnostics');
    registerRecorder(() => mainWindow, (!app.isPackaged && process.env.ELECTRON_RENDERER_URL) ||
      pathToFileURL(join(__dirname, '../renderer/index.html')).href);
    for (const [channel, handler] of Object.entries(handlers)) {
      const index = ipcChannels.indexOf(channel as keyof DiagnosticsApi);
      const call = handler as (...a: unknown[]) => unknown;
      ipcMain.handle(channel, (event, ...args: unknown[]) => {
        if (!recording || event.sender !== mainWindow?.webContents || event.senderFrame !== event.sender.mainFrame) return call(...args);
        const finish = recording.ipc(index);
        try {
          return Promise.resolve(call(...args)).then(value => {
            finish(false);
            return value;
          }, error => {
            finish(true);
            throw error;
          });
        } catch (error) {
          finish(true);
          throw error;
        }
      });
    }

    // A data folder that can't be made (a missing drive, say) mustn't stop
    // the app from opening: the Log Export page reports it.
    await ensureStorageLayout(dataDirectory(await loadSettings())).catch((error) => console.error(error));

    // macOS takes the dock's icon from the app, not the window.
    if (devIcon && process.platform === 'darwin') app.dock?.setIcon(devIcon);
    createWindow();
    // Before anything's looked for: it hears what's found.
    await startLibrary().catch((error) => console.error(error));
    onSettings(() => mainWindow?.webContents.send('settings-changed'));
    followMcp((await loadSettings()).mcpServer, mcpControls).catch((error) => console.error(error));
    watchForRobot();
    upgradeStarters().catch((error) => console.error(error));
    watchOwlet();
    watchUsbDrives();
    startCloudSync().catch((error) => console.error(error));

    // macOS: clicking the dock icon with no windows open makes one.
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  // Quitting while a turbo download has the robot program paused: it's
  // let go first (a few seconds at most).
  let resumedForQuit = false;
  app.on('before-quit', (event) => {
    const turbo = offloadStatus().turbo;
    if (resumedForQuit || (turbo?.state !== 'paused' && turbo?.state !== 'resume-failed')) return;
    event.preventDefault();
    resumedForQuit = true;
    resumeTurboOnQuit().finally(() => app.quit());
  });

  // Everywhere but macOS, closing the window quits the app.
  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
}
