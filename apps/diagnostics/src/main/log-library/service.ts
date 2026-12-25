import { createReadStream, promises as fs } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import { dialog } from 'electron';
import {
  defaults,
  type Destination,
  type LibraryAction,
  type LibraryState,
  type Source,
  type StoreOptions
} from '@shared/log-library';
import { robotLogLocations, robotFolderName, parseLogName } from '@shared/offload';
import { filesOfLogs, usbImportFolders, usbExportFolder } from '@shared/usb';
import { logPathSegments } from '@shared/storage-layout';
import { dataDirectory, ensureStorageLayout } from '../storage';
import { signalLogs } from '../signals-service';
import { loadSettings, storeSettings, watchUploadWorkers } from '../settings-store';
import { offloadStatus } from '../offload-service';
import { usbStatus } from '../usb-service';
import { LocalReader, SftpReader } from '../offload/readers';
import { importExtensions } from '../import/importer';
import {
  LogFileError,
  addFile,
  checkName,
  fileDetails,
  publicEntry,
  receiveFile,
  targetPath,
  type RecordFile
} from './files';
import { ioLog } from '../io-log';
import { failureCode, runBatch } from './batch';
import { DriveIndex, type Drive } from './drive';
import { connection, drive, isGoogleSaved, restoreGoogle, saveGoogle, signIn } from './google';

const state: LibraryState = {
  files: [],
  transfers: [],
  options: { ...defaults },
  directory: '',
  usbFolder: '',
  robotHost: '',
  account: '',
  persistent: false,
  folder: '',
  writable: false,
  busy: '',
  errors: {},
  checked: {}
};
let controller: AbortController | undefined;
// A stop can arrive over IPC while the main operation awaits Drive. Keep
// the operation lock until its preference write has finished as well.
let savingStop: Promise<void> | undefined;
let driveIndex = new DriveIndex();
let lastDriveSync = 0;
let needsLocalRefresh = false;
let rootConfig = '';
let records = new Map<string, RecordFile>();
// USB writes are authorized for one chosen folder for this app session only.
let volume: { path: string; dev: number; ino: number } | undefined;
let ready: Promise<void> | undefined;
const initialize = () =>
  (ready ??= restoreGoogle().catch((e) => {
    state.errors.drive = e.message;
  }));
export function libraryTransfers() {
  return state.transfers;
}
export function libraryBusy() {
  return !!controller;
}
export async function libraryState() {
  await initialize();
  const settings = await loadSettings();
  const session = connection();
  const directory = dataDirectory(settings);
  if (directory !== rootConfig) {
    rootConfig = directory;
    state.transfers = [];
    state.options.usbPush = false;
    driveIndex = new DriveIndex();
    lastDriveSync = 0;
    records.clear();
    state.files = [];
    state.checked = {};
  }
  return Object.assign(state, {
    directory,
    usbFolder: volume?.path || '',
    robotHost: offloadStatus().robotHost || '',
    persistent: isGoogleSaved(),
    account: session?.email || '',
    folder: session?.folder?.name || '',
    writable: !!session?.folder?.writable,
    options: {
      ...state.options,
      robot: settings.robotLibrary,
      usb: settings.usbLibrary,
      drive: !!session?.enabled,
      drivePull: !!session?.pull && session.directory === directory,
      drivePush: !!session?.push && session.directory === directory
    }
  });
}
async function checkVolume() {
  if (!volume) throw Error('Choose a USB folder first.');
  const stat = await fs.lstat(volume.path).catch(() => null);
  if (!stat?.isDirectory() || stat.dev !== volume.dev || stat.ino !== volume.ino) {
    state.options.usbPush = false;
    throw Error('USB folder disconnected or changed. Choose it again.');
  }
  return volume.path;
}
function overlaps(a: string, b: string) {
  const path = relative(a, b);
  return path === '' || (!path.startsWith('..' + sep) && path !== '..' && !isAbsolute(path));
}

async function selectUSB() {
  const { filePaths } = await dialog.showOpenDialog({
    title: 'Choose USB root or backup folder',
    properties: ['openDirectory']
  });
  if (!filePaths.length) return;
  const path = await fs.realpath(filePaths[0]);
  await ensureStorageLayout(state.directory);
  const local = await fs.realpath(state.directory);
  if (overlaps(local, path) || overlaps(path, local)) throw Error('Select a USB folder outside local storage.');
  const { dev, ino } = await fs.stat(path);
  volume = { path, dev, ino };
  state.options.usbPush = false;
}

async function inventory(signal: AbortSignal, remote: boolean, client: Drive, reason: string) {
  const settings = await loadSettings();
  const files = new Map<string, RecordFile>();
  // Build the replacement off-screen so the table and filters don't
  // disappear and reappear once per store.
  const checked: LibraryState['checked'] = {};
  const fallback = 'frc' + settings.teamNumber;
  const scan = async (source: Source, read: () => Promise<void>) => {
    signal.throwIfAborted();
    if (source === 'drive') state.driveActivity = 'scan';
    state.busy = 'Checking ' + source + ' logs…';
    delete state.errors[source];
    try {
      await read();
      checked[source] = new Date().toISOString();
    } catch (e) {
      signal.throwIfAborted();
      state.errors[source] = (e as Error).message;
      if (source === 'drive' || source === 'local')
        ioLog({ area: 'library', op: source + ' scan', outcome: 'fail', message: failureCode(e) });
    }
    state.driveActivity = undefined;
    if (!state.files.length && source === 'local') state.files = Array.from(files.values(), publicEntry);
  };
  await scan('local', async () => {
    const seen = new Set<string>();
    for (const session of await signalLogs(settings)) {
      for (const path of filesOfLogs([session])) {
        signal.throwIfAborted();
        seen.add(path);
        const entry = await fileDetails(join(state.directory, path), signal);
        addFile(files, 'local', path, {
          ...entry,
          session: session.id,
          robot: session.robot || fallback,
          recorded: session.recorded
        });
      }
    }
    // Signals omits standalone event files and disconnected Driver Station logs.
    await new LocalReader().walk(join(state.directory, 'logs'), ['.dslog', '.dsevents'], 10, async (found) => {
      for (const f of found) {
        const path = relative(state.directory, f.path).split(sep).join('/');
        if (seen.has(path)) continue;
        const robot = path.split('/').find((s) => /^frc\d+$/i.test(s)) || fallback;
        addFile(files, 'local', path, { ...(await fileDetails(f.path, signal)), robot });
      }
    });
  });
  if (state.options.usb)
    await scan('usb', async () => {
      const roots = volume ? [await checkVolume()] : usbStatus().drives.map((d) => d.root);
      if (!roots.length) throw Error('No USB drive connected.');
      const reader = new LocalReader();
      for (const root of roots) {
        for (const name of usbImportFolders) {
          const path = join(root, name);
          if (!(await fs.lstat(path).catch(() => null))?.isDirectory()) continue;
          await reader.walk(path, importExtensions, 8, async (found) => {
            for (const f of found) {
              const entry = await fileDetails(f.path, signal);
              const robot =
                relative(root, f.path)
                  .split(sep)
                  .find((s) => /^frc\d+$/i.test(s)) || fallback;
              addFile(files, 'usb', f.path, { ...entry, robot });
            }
          });
        }
      }
    });
  if (remote && state.options.robot)
    await scan('robot', async () => {
      const status = offloadStatus();
      if (!status.robotHost || status.running)
        throw Error(status.running ? 'Robot download running.' : 'Robot disconnected.');
      const reader = await SftpReader.connect(status.robotHost);
      try {
        const known = new Map([...files.values()].map((f) => [f.name + '|' + f.bytes, f]));
        for (const loc of robotLogLocations.filter((l) =>
          l.extensions.some((x) => importExtensions.includes(x))
        )) {
          for (const dir of loc.directories) {
            signal.throwIfAborted();
            await reader.walk(dir, loc.extensions, loc.depth, (found) => {
              for (const f of found) {
                const prior = known.get(f.name + '|' + f.size);
                addFile(files, 'robot', f.path, {
                  name: f.name,
                  bytes: f.size,
                  robot: robotFolderName(settings),
                  recorded: f.modified.toISOString(),
                  hash: prior?.robot === robotFolderName(settings) ? prior.hash : undefined
                });
              }
            });
          }
        }
      } finally {
        reader.close();
      }
    });
  if (state.options.drive)
    await scan('drive', async () => {
      const folder = connection()?.folder;
      if (!folder) throw Error('Configure a Drive folder.');
      const cached = reason === 'refresh' ? undefined : driveIndex.recent(folder.id);
      const started = Date.now();
      if (!cached) ioLog({ area: 'library', op: 'drive scan started', outcome: 'ok', message: reason });
      const listing =
        cached ??
        (await client.list(folder, (folders, count) => {
          state.busy = 'Checking Drive · folder ' + folders + ' · ' + count + ' logs found';
        }));
      ioLog({
        area: 'library',
        op: cached ? 'drive inventory reused' : 'drive scan',
        outcome: 'ok',
        ms: Date.now() - started,
        message: reason + ' · ' + listing.length + ' logs found'
      });
      for (const f of listing) {
        const robot = f.folders?.[1]?.match(/^frc\d+$/i)?.[0] ?? f.appProperties?.robot;
        const hash = f.sha256Checksum;
        const entry = addFile(files, 'drive', f.id, {
          name: f.name,
          bytes: Number(f.size),
          recorded: f.modifiedTime,
          robot: robot && /^frc\d+$/.test(robot) ? robot : fallback,
          hash: hash && /^[a-f0-9]{64}$/.test(hash) ? hash : undefined
        });
        entry.driveFolders = f.folders;
      }
    });
  signal.throwIfAborted();
  records = files;
  state.checked = checked;
  state.files = Array.from(files.values(), publicEntry);
}

async function transfer(
  client: Drive,
  store: Destination,
  direction: 'pull' | 'push',
  signal: AbortSignal,
  keys?: string[]
) {
  if (!state.options[store] || !state.checked[store] || !state.checked.local) return;
  signal.throwIfAborted();
  const pull = direction === 'pull';
  await runBatch(
    records,
    store,
    direction,
    keys,
    signal,
    (progress) => {
      // Retain successful batch metrics during idle checks. Supersede a
      // previous cancellation or error once a scan confirms nothing is left.
      if (
        !keys &&
        !progress.total &&
        state.transfers.some(
          (p) =>
            p.store === store &&
            p.direction === direction &&
            p.status === 'completed' &&
            !p.failed &&
            !p.unavailable
        )
      )
        return;
      state.driveActivity = store === 'drive' ? direction : undefined;
      state.transfers = [
        progress,
        ...state.transfers.filter((p) => p.store !== store || p.direction !== direction)
      ];
      state.busy = (pull ? 'Pulling from ' : 'Pushing to ') + (store === 'drive' ? 'Google Drive' : 'USB');
    },
    ioLog,
    async (f, update) => {
      if (!f.hash) throw new LogFileError('Missing SHA-256 checksum.');
      checkName(f.name);
      if (pull) {
        const kind = /\.wpilog$/i.test(f.name)
          ? 'roborio'
          : /\.hoot$/i.test(f.name)
            ? 'ctre-hoot'
            : 'driver-station';
        const day = parseLogName(f.name).recorded ?? new Date(f.recorded);
        const parts =
          store === 'drive' && f.driveFolders
            ? [...f.driveFolders, f.name]
            : logPathSegments(f.robot, day, kind, f.name);
        const path = await targetPath(state.directory, parts);
        update(0, 'download');
        const stream = store === 'drive' ? await client.download(f.drive!) : createReadStream(f.usb!);
        await receiveFile(path, stream, f, signal, update);
        f.local = relative(state.directory, path).split(sep).join('/');
      } else {
        const path = join(state.directory, f.local!);
        if (store === 'drive') {
          const folder = connection()?.folder;
          if (!folder?.writable) throw Error('Choose a writable folder.');
          update(0, 'create folders');
          const parts = f.local!.split('/');
          const name = parts.pop()!;
          checkName(name);
          const parent = await client.ensureFolders(folder.id, parts);
          await client.upload(parent, path, name, f.robot, f.bytes, f.hash, update);
        } else {
          const root = await checkVolume();
          const target = await targetPath(root, [usbExportFolder, ...f.local!.split('/')]);
          await receiveFile(target, createReadStream(path), f, signal, update);
        }
      }
      f.copies.push(pull ? 'local' : store);
      if (pull) needsLocalRefresh = true;
    },
    (await loadSettings()).driveUploadWorkers,
    watchUploadWorkers
  );
  state.driveActivity = undefined;
}

async function setOption(key: keyof StoreOptions, value: boolean) {
  if (!Object.hasOwn(defaults, key) || typeof value !== 'boolean') throw Error('Invalid store option.');
  if (key === 'robot' || key === 'usb') {
    const settings = await loadSettings();
    await storeSettings({ ...settings, [key + 'Library']: value });
    return;
  }
  if (key === 'usbPush') {
    if (value) await checkVolume();
    state.options.usbPush = value;
    return;
  }
  const session = connection();
  if (!session) throw Error('Sign in first.');
  if (key !== 'drive' && value && (!session.folder || (key === 'drivePush' && !session.folder.writable)))
    throw Error('Check the Drive folder permissions.');
  await saveGoogle({
    ...session,
    pull: state.options.drivePull,
    push: state.options.drivePush,
    directory: state.directory,
    [key === 'drive' ? 'enabled' : key === 'drivePull' ? 'pull' : 'push']: value
  });
}

type DriveSwitch = 'drive' | 'drivePush' | 'drivePull';

function hideDrive() {
  delete state.checked.drive;
  delete state.errors.drive;
  state.files = state.files
    .map((f) => ({ ...f, copies: f.copies.filter((c) => c !== 'drive') }))
    .filter((f) => f.copies.length);
}

async function stopDrive(key: DriveSwitch) {
  const session = connection();
  if (!session || !controller || !state.driveActivity) return;
  const field = key === 'drive' ? 'enabled' : key === 'drivePush' ? 'push' : 'pull';
  if (field === 'enabled' || field === state.driveActivity || state.driveActivity === 'scan') {
    controller.abort();
    state.busy = 'Stopping Google Drive…';
  }
  // Disable in memory before doing disk I/O so even a failed save can't
  // restart the transfer on the next automatic check.
  if (!session[field]) return;
  session[field] = false;
  state.options[key] = false;
  if (key === 'drive') hideDrive();
  ioLog({ area: 'library', op: 'disable ' + key, outcome: 'ok' });
  savingStop = saveGoogle(session);
  try {
    await savingStop;
  } catch {
    throw Error('Drive setting changed for this session only. Could not save it for the next launch.');
  } finally {
    savingStop = undefined;
  }
}

export async function libraryAction(action: LibraryAction | 'automatic') {
  if (action !== 'automatic' && action.kind === 'cancel') {
    if (!savingStop && (state.driveActivity === 'pull' || state.driveActivity === 'push'))
      return stopDrive(state.driveActivity === 'pull' ? 'drivePull' : 'drivePush');
    controller?.abort();
    return;
  }
  if (controller) {
    if (action === 'automatic' || action.kind === 'open') return;
    if (
      !savingStop &&
      state.driveActivity &&
      action.kind === 'option' &&
      action.value === false &&
      (action.key === 'drive' || action.key === 'drivePull' || action.key === 'drivePush')
    )
      return stopDrive(action.key);
    throw Error('A library operation is still running.');
  }
  controller = new AbortController();
  const { signal } = controller;
  state.busy = 'Checking log library…';
  try {
    await libraryState();
    // A long transfer can finish just before the next scheduled check.
    // Don't immediately launch another scan when the library is reopened.
    const syncedRecently = Date.now() - lastDriveSync < 30000;
    if (
      action !== 'automatic' &&
      action.kind === 'open' &&
      state.checked.local &&
      (syncedRecently || Date.now() - Date.parse(state.checked.local) < 30000)
    )
      return;
    if (action === 'automatic') {
      const s = await loadSettings();
      if (
        !(state.options.drive && !syncedRecently && (state.options.drivePull || state.options.drivePush)) &&
        !(volume && s.usbLibrary && (state.options.usbPush || s.usbAutoImport))
      )
        return;
      if (offloadStatus().running || usbStatus().exporting) return;
    } else {
      if (action.kind === 'signIn') {
        state.busy = 'Waiting for Google sign-in…';
        await signIn(signal);
      }
      if (action.kind === 'signOut') {
        await saveGoogle();
        delete state.errors.drive;
      }
      if (action.kind === 'folder') {
        const session = connection();
        if (!session) throw Error('Sign in first.');
        const folder = await drive(signal).folder(action.value);
        await saveGoogle({
          ...session,
          folder,
          pull: false,
          push: false,
          enabled: true,
          directory: state.directory
        });
      }
      if (action.kind === 'usbFolder') await selectUSB();
      if (action.kind === 'option') {
        await setOption(action.key, action.value);
        ioLog({
          area: 'library',
          op: 'store option',
          outcome: 'ok',
          message: action.key + ' ' + (action.value ? 'on' : 'off')
        });
      }
      await libraryState();
    }
    if (action !== 'automatic' && ['signOut', 'folder', 'signIn'].includes(action.kind)) {
      driveIndex = new DriveIndex();
      lastDriveSync = 0;
      hideDrive();
      state.transfers = state.transfers.filter((p) => p.store !== 'drive');
    }
    if (action !== 'automatic' && action.kind === 'option' && !action.value) {
      if (action.key === 'drive') hideDrive();
      if (['drive', 'drivePush', 'drivePull', 'usbPush'].includes(action.key)) return;
    }
    const client = drive(signal, driveIndex);
    needsLocalRefresh = false;
    const reason =
      action === 'automatic'
        ? 'timer'
        : action.kind === 'option'
          ? action.key
          : ['signIn', 'signOut', 'folder', 'refresh', 'transfer', 'open', 'usbFolder'].includes(action.kind)
            ? action.kind
            : 'action';
    const driveSync =
      state.options.drive &&
      (state.options.drivePull || state.options.drivePush) &&
      (action === 'automatic' ||
        action.kind === 'refresh' ||
        action.kind === 'open' ||
        (action.kind === 'option' && action.value && ['drive', 'drivePush', 'drivePull'].includes(action.key)));
    await inventory(signal, action !== 'automatic', client, reason);
    if (driveSync) {
      if (state.options.drivePull) await transfer(client, 'drive', 'pull', signal);
      if (state.options.drivePush) await transfer(client, 'drive', 'push', signal);
    }
    if (action === 'automatic') {
      if (volume && (await loadSettings()).usbAutoImport) await transfer(client, 'usb', 'pull', signal);
      if (state.options.usbPush) await transfer(client, 'usb', 'push', signal);
    } else if (action.kind === 'transfer') {
      if (
        !['drive', 'usb'].includes(action.store) ||
        !['push', 'pull'].includes(action.direction) ||
        !Array.isArray(action.keys)
      )
        throw Error('Invalid transfer.');
      await transfer(client, action.store, action.direction, signal, action.keys);
    }
    signal.throwIfAborted();
    // Copies are already reflected in the visible entries. Only downloaded
    // logs need new local session IDs to open them in Signals.
    if (needsLocalRefresh) {
      state.busy = 'Updating local sessions…';
      const sessions = new Map<string, string>();
      for (const session of await signalLogs(await loadSettings())) {
        for (const path of filesOfLogs([session])) sessions.set(path, session.id);
      }
      for (const file of records.values()) if (file.local) file.session = sessions.get(file.local);
      state.files = Array.from(records.values(), publicEntry);
    }
    if (driveSync && state.checked.drive && state.checked.local) lastDriveSync = Date.now();
    if (action !== 'automatic' && action.kind === 'transfer') {
      const message = state.errors[action.store] || state.errors.local;
      if (message) throw Error(message);
    }
  } catch (e) {
    if (!signal.aborted)
      ioLog({
        area: 'library',
        op:
          action === 'automatic'
            ? 'automatic'
            : ['signIn', 'signOut', 'folder', 'refresh', 'transfer', 'option', 'usbFolder'].includes(action.kind)
              ? action.kind
              : 'action',
        outcome: 'fail',
        message: failureCode(e)
      });
    else ioLog({ area: 'library', op: 'cancel', outcome: 'skip', message: 'Cancelled by user' });
    if (!signal.aborted) throw e;
  } finally {
    state.driveActivity = undefined;
    // The stop request reports persistence errors to its own caller.
    if (savingStop) await savingStop.catch(() => {});
    controller = undefined;
    state.busy = '';
  }
}
export function startLibrary() {
  const tick = () =>
    libraryAction('automatic').catch((e) => {
      if (e.name !== 'AbortError') state.errors.local = e.message;
    });
  setInterval(tick, 120000);
  setTimeout(tick, 30000);
}
