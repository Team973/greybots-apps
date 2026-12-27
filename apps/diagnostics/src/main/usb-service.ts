// USB drives: looking for them every few seconds, and copying chosen logs onto
// one. What's on them, and importing it, is log-library/usb-store.ts's.

import { recording } from './performance/recorder';
import { BrowserWindow, dialog, utilityProcess, type UtilityProcess } from 'electron';
import { promises as fs } from 'node:fs';
import { filesOfLogs, type UsbDrive, type UsbStatus } from '@shared/usb';
import { ioLog } from './io-log';
import { mergeExported, type ExportedLog, type UsbExportSummary } from '@shared/usb';
import { loadSettings } from './settings-store';
import { signalLogs } from './signals-service';
import { dataDirectory } from './storage';
import { copyLogsToDrive, exportFolderIn } from './usb/copy-to-drive';
import { dispatch } from './sync/engine';
import { stateChanged, watched } from './sync/publisher';
import { usbDrives } from './usb/drives';
import { addSeen, seenKey } from './usb/seen';
import copyFilesPath from './workers/copy-files?modulePath';

const pollMs = 3000;

const status = watched<UsbStatus>('usb', { drives: [], exporting: false, progress: null, lastExport: null, autoImport: null });

// What's been copied to drives since the app opened, newest first: each
// file once per place it went (copied again, it moves to the top). For the
// Log Export page; not kept when the app closes.
let exportedLogs: ExportedLog[] = [];
export function recentExports(): ExportedLog[] {
  return [...exportedLogs];
}

export function usbStatus(): UsbStatus {
  return { ...status, drives: [...status.drives] };
}

// The import from a drive that's under way, or the last one, for the window.
export function showUsbImport(autoImport: UsbStatus['autoImport']) {
  status.autoImport = autoImport;
}

// Told after each look, with the drives that have been plugged in and pulled
// out since the last. What to do about it is the sync's to say.
let looked: (appeared: UsbDrive[], gone: UsbDrive[]) => void = () => {};
export function onUsbLook(listener: typeof looked) {
  looked = listener;
}

// Which drive is at each root: one swapped for another between two looks,
// or replugged, isn't the same one.
let lastSeen = new Map<string, { drive: UsbDrive; stamp: string }>();

async function poll() {
  let discovered = recording?.usb('usbDiscovery');
  try {
    const now = new Map<string, { drive: UsbDrive; stamp: string }>();
    for (const drive of await usbDrives()) {
      const stat = await fs.stat(drive.root).catch(() => null);
      if (stat) now.set(drive.root, { drive, stamp: `${stat.dev}/${stat.ino}` });
    }
    discovered?.(now.size);
    discovered = undefined;
    const missingFrom = (from: typeof now, of: typeof now) => [...of].filter(([root, { stamp }]) => from.get(root)?.stamp !== stamp).map(([, { drive }]) => drive);
    const [appeared, gone] = [missingFrom(lastSeen, now), missingFrom(now, lastSeen)];
    lastSeen = now;
    if (appeared.length || gone.length) {
      status.drives = [...now.values()].map(({ drive }) => drive);
      stateChanged('usb', true);
    }
    looked(appeared, gone);
  } catch (error) {
    discovered?.(0, true);
    console.error('Looking for USB drives:', error);
  }
}

let started = false;
export function watchUsbDrives() {
  if (started) return;
  started = true;
  const next = () => setTimeout(() => poll().finally(next), pollMs);
  poll().finally(next);
}

// Copies the logs (by id, as the log list has them) into a
// GreybotsDiagnostics-logs folder in `destination`. Resolves when done, to
// what happened or why it didn't start.
export async function exportToUsb(logIds: string[], destination: string): Promise<UsbExportSummary | string> {
  if (status.exporting) return 'Logs are already being copied.';
  if (!destination) return 'Choose a drive or folder to copy to.';
  if (logIds.length === 0) return 'No logs to copy.';
  status.exporting = true;
  // The sync's own copies to and from USB wait for it.
  dispatch({ type: 'exporting', on: true });
  const startedAt = new Date().toISOString();
  const drive = status.drives.find((d) => destination === d.root || destination.startsWith(d.root));
  try {
    const settings = await loadSettings();
    const directory = dataDirectory(settings);
    const wanted = new Set(logIds);
    const logs = (await signalLogs(settings)).filter((log) => wanted.has(log.id));
    const copiedKeys: string[] = [];
    // Each file on the drive now, for the Log Export page's list.
    const exported: ExportedLog[] = [];
    const exportFolder = exportFolderIn(destination);
    const cancel = new AbortController();
    const copier = await startCopier();
    cancelExport = () => {
      cancel.abort();
      copier.stop();
    };
    const result = await copyLogsToDrive(directory, filesOfLogs(logs), destination,
      (progress) => { status.progress = { ...progress }; },
      // Copied to a drive's root: known there, so plugging it in here again
      // doesn't import them back.
      (path, size) => {
        if (drive && destination === drive.root) copiedKeys.push(seenKey(path, size));
        // The path below the export folder is its path in the data folder.
        exported.push({ localPath: path.slice(path.indexOf('/') + 1), size, at: new Date().toISOString(), destination: exportFolder });
      },
      {
        signal: cancel.signal,
        copyFile: (from, to) => copier.copy(from, to),
        onIo: (entry) => ioLog({ area: 'usb-export', op: 'copy', ...entry })
      })
      .finally(() => copier.stop());
    await addSeen(directory, copiedKeys).catch(() => {});
    exportedLogs = mergeExported(exportedLogs, exported.reverse());
    status.lastExport = { startedAt, finishedAt: new Date().toISOString(), ...result };
    return status.lastExport;
  } finally {
    status.exporting = false;
    status.progress = null;
    cancelExport = null;
    dispatch({ type: 'exporting', on: false }, { type: 'changed', store: 'usb' });
  }
}

// --- Copying in a process of its own, so a cancel stops a file part way ---

interface Copier {
  copy(from: string, to: string): Promise<void>;
  stop(): void;
}

async function startCopier(): Promise<Copier> {
  const child: UtilityProcess = utilityProcess.fork(copyFilesPath, [], { serviceName: 'Greybots Diagnostics: copy logs' });
  const waiting = new Map<number, { resolve: () => void; reject: (error: Error) => void }>();
  let nextId = 0;
  let ended = false;
  child.on('message', (reply: { id: number; error?: string; code?: string }) => {
    const job = waiting.get(reply.id);
    if (!job) return;
    waiting.delete(reply.id);
    if (reply.error === undefined) job.resolve();
    else job.reject(Object.assign(new Error(reply.error), { code: reply.code }));
  });
  child.on('exit', () => {
    ended = true;
    for (const job of waiting.values()) job.reject(new Error('The copy was stopped.'));
    waiting.clear();
  });
  await new Promise<void>((resolve) => child.once('spawn', () => resolve()));
  return {
    copy(from, to) {
      if (ended) return Promise.reject(new Error('The copy was stopped.'));
      const id = nextId++;
      return new Promise<void>((resolve, reject) => {
        waiting.set(id, { resolve, reject });
        child.postMessage({ id, from, to });
      });
    },
    stop() {
      if (!ended) child.kill();
    }
  };
}

let cancelExport: (() => void) | null = null;

// Stops the copy to a drive: the file being copied is stopped part way and
// removed; the ones done stay on the drive.
export function cancelUsbExport(): void {
  cancelExport?.();
}

// A folder picker, for copying somewhere that isn't listed as a drive.
export async function chooseUsbFolder(): Promise<string | null> {
  const options: Electron.OpenDialogOptions = { title: 'Choose where to copy the logs', properties: ['openDirectory', 'createDirectory'] };
  const window = BrowserWindow.getFocusedWindow();
  const result = window ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options);
  return result.canceled ? null : result.filePaths[0] ?? null;
}
