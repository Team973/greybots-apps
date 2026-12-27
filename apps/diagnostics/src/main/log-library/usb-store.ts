// USB drives' logs. Each drive is looked in for logs, in its
// GreybotsDiagnostics-logs folder (this app's copies) and its logs folder (a
// roboRIO's USB stick), and those not here yet are imported from it.
//
// Logs are only ever written to the folder someone chose, which is known by
// the ID in it (usb-memory.ts): never by its name or where it's mounted.

import { app, dialog, Notification } from 'electron';
import { promises as fs } from 'node:fs';
import { basename, isAbsolute, join, relative, sep } from 'node:path';

import type { TransferProgress } from '@shared/log-library';
import { describeUsbImport, usbExportFolder, usbImportCounts, usbImportFailures, usbImportFolders, type UsbDrive } from '@shared/usb';
import { runImport } from '../import-service';
import { importExtensions } from '../import/importer';
import { ioLog } from '../io-log';
import { LocalReader } from '../offload/readers';
import { recording } from '../performance/recorder';
import { loadSettings } from '../settings-store';
import { ensureStorageLayout } from '../storage';
import { dispatch, sync, type Work } from '../sync/engine';
import type { Plan, Task } from '../sync/planner';
import { copyId, type Copy, type SyncEvent } from '../sync/state';
import { showUsbImport, usbStatus } from '../usb-service';
import { addSeen, loadSeen, seenKey } from '../usb/seen';
import { claimUsbFiles } from './usb-claim';
import { copyAll } from './copying';
import { receiveFile, targetPath } from './files';
import { usbPlace } from './hashes';
import { data, listStore, pathOf, setUsbPlaces, teamFolder, written } from './local-store';
import { emptyTransfer, showTransfer } from './transfers';
import { findFolder, insideDrive, loadUsbMemory, markFolder, readId, saveUsbMemory, type UsbMemory } from './usb-memory';

const memoryFile = () => join(app.getPath('userData'), 'usb-folder.json');
let memory: UsbMemory | null = null;
export async function loadUsbFolder() {
  memory = await loadUsbMemory(memoryFile());
}
async function remember(next: UsbMemory) {
  memory = next;
  await saveUsbMemory(memoryFile(), next);
}

// The chosen folder while it's plugged in.
let folder: { path: string; dev: number; ino: number } | undefined;
export const usbFolder = () => folder?.path ?? '';
// It goes with the data folder it was chosen for.
export const usbChosen = () => !!memory && memory.directory === data.directory;
export const usbPushOn = () => usbChosen() && memory!.push;

async function folderHere() {
  const stat = folder && (await fs.lstat(folder.path).catch(() => null));
  return !!stat?.isDirectory() && stat.dev === folder?.dev && stat.ino === folder?.ino;
}

// One look at a time.
let queue: Promise<unknown> = Promise.resolve();
const inTurn = <T>(work: () => Promise<T>): Promise<T> => {
  const done = queue.then(work);
  queue = done.catch(() => {});
  return done;
};

// Reports which drives are here, and whether the chosen folder is: after
// each look, and when the folder, data folder or settings change.
export const usbChanged = (appeared: UsbDrive[] = [], gone: UsbDrive[] = []) => inTurn(async () => {
  const at = Date.now();
  const { usbLibrary, usbAutoImport } = await loadSettings();
  let moved = false;
  if (folder && (!usbChosen() || !(await folderHere()))) {
    folder = undefined;
    moved = true;
    dispatch({ type: 'usbFolder', here: false, at });
  }
  if (!folder && usbLibrary && usbChosen()) {
    const path = await findFolder(memory!, usbStatus().drives.map((d) => d.root));
    const stat = path ? await fs.lstat(path).catch(() => null) : null;
    if (path && stat?.isDirectory()) {
      folder = { path, dev: stat.dev, ino: stat.ino };
      moved = true;
      ioLog({ area: 'library', op: 'usb reconnected', outcome: 'ok', message: 'push ' + (memory!.push ? 'on' : 'off') });
    }
  }
  const wanted = { usbPull: usbLibrary && usbAutoImport, usbPush: usbLibrary && usbPushOn() };
  const before = sync.state.wanted;
  if (wanted.usbPull !== before.usbPull || wanted.usbPush !== before.usbPush) dispatch({ type: 'wanted', wanted });
  if ((!!folder && usbLibrary) !== sync.state.usbFolder) dispatch({ type: 'usbFolder', here: !!folder && usbLibrary, at });
  for (const drive of gone) lookedIn.delete(drive.root);
  for (const drive of appeared) lookedIn.set(drive.root, drive);
  const { usb } = sync.state.stores;
  const here = usbLibrary && (!!folder || usbStatus().drives.length > 0);
  if (here !== usb.here) {
    dispatch({ type: here ? 'connected' : 'gone', store: 'usb', at });
  } else if (here && !moved && (appeared.length || gone.length)) {
    const roots = new Set(gone.map((d) => d.root));
    const lost = [...sync.state.copies.values()].filter((copy) => copy.store === 'usb' && roots.has(copy.drive!));
    dispatch(...lost.map((copy): SyncEvent => ({ type: 'copyGone', id: copyId('usb', copy.ref) })), { type: 'changed', store: 'usb', back: true });
  }
});

function overlaps(a: string, b: string) {
  const path = relative(a, b);
  return path === '' || (!path.startsWith('..' + sep) && path !== '..' && !isAbsolute(path));
}

export async function chooseFolder() {
  const { filePaths } = await dialog.showOpenDialog({ title: 'Choose USB root or backup folder', properties: ['openDirectory'] });
  if (!filePaths.length) return;
  const path = await fs.realpath(filePaths[0]);
  await ensureStorageLayout(data.directory);
  const local = await fs.realpath(data.directory);
  if (overlaps(local, path) || overlaps(path, local)) throw Error('Select a USB folder outside local storage.');
  const inside = insideDrive(path, usbStatus().drives.map((d) => d.root));
  try {
    const id = await markFolder(path);
    const push = memory?.id === id && usbChosen() && memory.push;
    await inTurn(async () => {
      if (folder && folder.path !== path) {
        folder = undefined;
        dispatch({ type: 'usbFolder', here: false, at: Date.now() });
      }
      await remember({ id, path, inside, push, directory: data.directory });
    });
  } catch {
    throw Error('Could not write to that USB folder. It may be read-only or full.');
  }
  await usbChanged();
  if (!folder) throw Error('USB folder disconnected.');
}

// Off takes effect at once, whether or not it can be saved.
export async function setUsbPush(on: boolean) {
  if (on && !folder) throw Error(usbChosen() ? 'USB folder disconnected.' : 'Choose a USB folder first.');
  if (!on) dispatch({ type: 'wanted', wanted: { usbPush: false } });
  if (memory) await remember({ ...memory, push: on });
  await usbChanged();
}

// --- What's on them ---

// The ID each drive's logs are remembered by, or null without one.
const places = new Map<string, string | null>();
setUsbPlaces((copy) => ({ place: places.get(copy.drive!) ?? null, inside: relative(copy.drive!, copy.ref).split(sep).join('/') }));

async function readUsb({ signal }: Work): Promise<Copy[]> {
  const fallback = teamFolder(await loadSettings());
  const { hashes, directory } = data;
  const seen = await loadSeen(directory);
  const roots = new Set([...(folder ? [folder.path] : []), ...usbStatus().drives.map((d) => d.root)]);
  const copies = new Map<string, Copy>();
  const dealt: [string, string][] = [];
  for (const root of roots) {
    const id = await readId(root);
    const place = id ? usbPlace(id) : null;
    places.set(root, place);
    if (place) hashes!.startScan(place);
    for (const name of usbImportFolders) {
      const path = join(root, name);
      if (!(await fs.lstat(path).catch(() => null))?.isDirectory()) continue;
      await new LocalReader(true).walk(path, importExtensions, 8, async (found) => {
        for (const f of found) {
          signal.throwIfAborted();
          const metadata = recording?.usb('usbMetadata');
          const stat = await fs.lstat(f.path).catch(() => null);
          metadata?.(1, !stat);
          if (copies.has(f.path) || !stat?.isFile()) continue;
          const inside = relative(root, f.path).split(sep).join('/');
          const modified = stat.mtime.toISOString();
          copies.set(f.path, {
            store: 'usb', ref: f.path, name: f.name, bytes: stat.size, modified, recorded: modified,
            robot: inside.split('/').find((s) => /^frc\d+$/i.test(s)) ?? fallback,
            hash: hashes!.known(f.path, place, inside, stat), drive: root, inFolder: root === folder?.path
          });
          if (seen.has(seenKey(inside, stat.size))) dealt.push([copyId('usb', f.path), String(stat.size)]);
        }
      });
    }
    // One pulled out part way looks like an empty one.
    if (!(await fs.stat(root).catch(() => null)) || (await readId(root)) !== id) throw Error('USB drive disconnected.');
    if (place) hashes!.scanned(place);
  }
  if (dealt.length) dispatch({ type: 'dealt', copies: dealt });
  return [...copies.values()];
}

const insideOf = (copy: Copy) => relative(copy.drive!, copy.ref).split(sep).join('/');

// Logs that needn't be brought from USB again.
async function dealtWith(copies: Copy[]) {
  if (!copies.length) return;
  dispatch({ type: 'dealt', copies: copies.map((copy) => [copyId('usb', copy.ref), String(copy.bytes)]) });
  await addSeen(data.directory, copies.map((copy) => seenKey(insideOf(copy), copy.bytes))).catch((error) => console.error(error));
}

// --- Copying to the chosen folder ---

const push = (tasks: Task[], work: Work) => copyAll('usb', 'push', tasks, work, async ({ copy, shorter }, update) => {
  if (!folder || !(await folderHere())) {
    void usbChanged();
    throw Error('USB folder disconnected.');
  }
  const root = folder.path;
  const target = await targetPath(root, [usbExportFolder, ...copy.ref.split('/')]);
  await receiveFile(target, pathOf(copy)!, copy, work.signal, update, shorter?.ref === target ? shorter : undefined);
  await written({ store: 'usb', ref: target, robot: copy.robot, recorded: copy.recorded, hash: copy.hash, drive: root, inFolder: true });
});

// --- Importing ---

// Drives plugged in since their import was last reported.
const lookedIn = new Map<string, UsbDrive>();

const labelOf = (root: string) => usbStatus().drives.find((d) => d.root === root)?.label ?? basename(root);

async function importLogs(tasks: Task[], work: Work) {
  const settings = await loadSettings();
  const grouped = recording?.usb('usbGroup');
  const byDrive = new Map<string, { key: string; copy: Copy; replaces?: string; request?: number }[]>();
  for (const task of tasks) {
    const copy = task.kind === 'copy' ? sync.state.copies.get(task.id) : undefined;
    if (task.kind !== 'copy' || !copy) continue;
    const list = byDrive.get(copy.drive!) ?? [];
    byDrive.set(copy.drive!, [...list, { key: task.key, copy, replaces: task.replaces, request: task.request }]);
  }
  const wanted = new Map(tasks.map((task) => [task.key, task]));
  grouped?.(tasks.length);
  for (const [root, all] of byDrive) {
    const files = claimUsbFiles(all, wanted, work);
    if (!files.length) continue;
    const imported = recording?.usb('usbImport');
    try {
      await importFrom(root, files, settings.teamNumber, work);
      imported?.(files.length);
    } catch (error) {
      imported?.(files.length, true);
      throw error;
    }
    if (work.signal.aborted) return;
  }
}

async function importFrom(root: string, files: { key: string; copy: Copy; replaces?: string; request?: number }[], team: number, work: Work) {
  const drive = labelOf(root);
  lookedIn.delete(root);
  const onDrive = [...sync.state.copies.values()].filter((copy) => copy.drive === root).length;
  const byPath = new Map(files.map((file) => [file.copy.ref, file]));
  const progress = emptyTransfer('usb', 'pull', { status: 'running', automatic: files[0].request === undefined, total: files.length });
  const show = (changes: Partial<TransferProgress>) => {
    Object.assign(progress, changes, { elapsedMs: Date.now() - progress.started, updated: new Date().toISOString() });
    showTransfer(progress);
  };
  show({});
  showUsbImport({ drive, at: new Date().toISOString(), state: 'importing', message: `Importing ${files.length} new log file${files.length === 1 ? '' : 's'}…` });

  const result = await runImport(files.map(({ copy }) => copy.ref), team, {
    pathBase: root,
    source: `USB drive ${drive}`,
    area: 'usb-import',
    signal: work.signal,
    replacing: new Map(files.flatMap(({ copy, replaces }) => (replaces ? [[copy.ref, replaces.slice(replaces.indexOf('|') + 1)] as [string, string]] : []))),
    onProgress: ({ filesDone, bytesDone, current }) => {
      const size = files[filesDone]?.copy.bytes ?? 0;
      show({ completedBytes: bytesDone, active: filesDone < files.length ? [{ index: filesDone + 1, name: current, stage: 'read', bytes: 0, size }] : [] });
    },
    onFile: (file) => {
      const failed = file.outcome === 'conflict' || file.outcome === 'error';
      if (failed && progress.errors.length < 5) progress.errors.push(`${file.name} · ${file.message}`);
      show({
        completed: progress.completed + (file.outcome === 'copied' ? 1 : 0),
        skipped: progress.skipped + (file.outcome === 'already-here' ? 1 : 0),
        failed: progress.failed + (failed ? 1 : 0)
      });
    }
  });
  if (typeof result === 'string') {
    show({ status: 'stopped', failed: files.length, active: [], errors: [result] });
    showUsbImport({ drive, at: new Date().toISOString(), state: 'error', message: result });
    throw Error(result);
  }

  // One that couldn't be read, or came off a drive pulled out part way, is
  // tried again when a drive's plugged in; a clash, once the file changes.
  const brought: Copy[] = [];
  for (const file of result.files) {
    const from = byPath.get(file.from);
    if (!from) continue;
    if (file.outcome === 'copied' || file.outcome === 'already-here') brought.push(from.copy);
    else dispatch({ type: 'failed', key: from.key, message: file.message, retry: file.outcome === 'conflict' ? 'file' : 'reconnect', store: 'usb', at: Date.now() });
  }
  await dealtWith(brought);
  show({ status: work.signal.aborted ? 'cancelled' : 'completed', active: [] });

  const message = describeUsbImport(result);
  const counts = usbImportCounts(result, Math.max(0, onDrive - files.length));
  const gone = !(await fs.stat(root).catch(() => null));
  const state = (gone && counts.failed > 0) || work.signal.aborted ? 'interrupted' : 'done';
  showUsbImport({ drive, at: result.finishedAt, state, message, counts, failures: usbImportFailures(result) });
  if (Notification.isSupported()) new Notification({ title: 'Greybots Diagnostics', body: `From USB drive ${drive}: ${message}` }).show();
}

// After each plan: remembers logs found to be here already, and says so when
// a drive that's been plugged in has nothing new on it.
export function usbPlanned(plan: Plan) {
  const arrived = plan.arrived.flatMap((id) => sync.state.copies.get(id) ?? []);
  for (const copy of arrived) ioLog({ area: 'usb-import', op: 'import', outcome: 'skip', path: copy.ref, bytes: copy.bytes, message: 'already here' });
  void dealtWith(arrived);

  const { usb, local } = sync.state.stores;
  const sure = [usb, local].every((store) => store.known && !store.stale && !store.error);
  if (!lookedIn.size || !sure || !sync.state.wanted.usbPull) return;
  const waiting = new Set([
    ...plan.tasks.flatMap((task) => (task.kind === 'copy' && task.from === 'usb' ? [task.id] : [])),
    ...plan.held.filter((h) => h.to === 'local').map((h) => h.id)
  ]);
  for (const [root, drive] of lookedIn) {
    const copies = [...sync.state.copies.values()].filter((copy) => copy.store === 'usb' && copy.drive === root);
    if (copies.some((copy) => waiting.has(copyId('usb', copy.ref)))) continue;
    lookedIn.delete(root);
    // A drive with no logs isn't anything to do with logs: said nothing.
    if (!copies.length || sync.doing('usb')?.kind === 'copy') continue;
    showUsbImport({ drive: drive.label, at: new Date().toISOString(), state: 'nothing', message: "No logs on it that aren't already here.", counts: { loaded: 0, skipped: copies.length, failed: 0 } });
  }
}

export const usbWorkers = {
  'list|usb': (_tasks: Task[], work: Work) => listStore('usb', () => readUsb(work)),
  'copy|local→usb': push,
  'copy|usb→local': importLogs
};
