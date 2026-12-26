import { createReadStream, promises as fs } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import { app, dialog } from 'electron';
import {
  defaults,
  type Destination,
  type LibraryAction,
  type LibraryState,
  type Source,
  type StoreOptions
} from '@shared/log-library';
import { robotFolderName, parseLogName } from '@shared/offload';
import { filesOfLogs, usbImportFolders, usbExportFolder } from '@shared/usb';
import { logPathSegments } from '@shared/storage-layout';
import { dataDirectory, ensureStorageLayout } from '../storage';
import { signalLogs } from '../signals-service';
import { loadSettings, storeSettings, watchUploadWorkers } from '../settings-store';
import { lastRobotListing, listRobotLogs, liveLogFetched, offloadStatus, onLogsReady } from '../offload-service';
import { onUsbDrives, usbStatus } from '../usb-service';
import { LocalReader } from '../offload/readers';
import { importExtensions } from '../import/importer';
import {
  ChecksumError,
  LogFileError,
  addFile,
  checkName,
  receiveFile,
  targetPath,
  type RecordFile
} from './files';
import { Hashes, localPlace, usbPlace } from './hashes';
import { ioLog } from '../io-log';
import { stateChanged, watched } from '../sync/publisher';
import { afterNewLogs, logIdsNow } from '../reports';
import { findVersions, publicEntries } from './versions';
import { failureCode, runBatch } from './batch';
import { DriveIndex, type Drive } from './drive';
import { connection, drive, isGoogleSaved, restoreGoogle, saveGoogle, signIn } from './google';
import { findFolder, insideDrive, loadUsbMemory, markFolder, readId, saveUsbMemory, type UsbMemory } from './usb-memory';

const library: LibraryState = {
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
const state = watched('library', library);
const showFiles = (files: LibraryState['files']) => {
  state.files = files;
  stateChanged('files');
};
let controller: AbortController | undefined;
// A stop can arrive over IPC while the main operation awaits Drive. Keep
// the operation lock until its preference write has finished as well.
let savingStop: Promise<void> | undefined;
let driveIndex = new DriveIndex();
let lastDriveSync = 0;
let needsLocalRefresh = false;
// Logs have come from the robot, or finished, since the last inventory.
let logsCame = false;
let rootConfig = '';
let records = new Map<string, RecordFile>();
// Of the data folder last scanned.
let hashes: Hashes | undefined;
// The chosen USB folder while it's plugged in: the only one written to. Found
// again by its ID after that (usb-memory.ts), never by its path alone.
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
  if (memory === undefined) memory = await loadUsbMemory(memoryFile());
  const settings = await loadSettings();
  const session = connection();
  const directory = dataDirectory(settings);
  if (directory !== rootConfig) {
    rootConfig = directory;
    library.transfers = [];
    // The folder goes with the data folder it was chosen for.
    volume = undefined;
    driveIndex = new DriveIndex();
    lastDriveSync = 0;
    records.clear();
    library.files = [];
    stateChanged('files');
    library.checked = {};
  }
  library.options.usbPush = !!memory?.push && memory.directory === directory;
  for (const file of library.files) {
    const local = records.get(file.key)?.local;
    file.live = local && liveLogFetched(local);
  }
  return Object.assign(library, {
    directory,
    usbFolder: volume?.path || '',
    robotHost: offloadStatus().robotHost || '',
    persistent: isGoogleSaved(),
    account: session?.email || '',
    folder: session?.folder?.name || '',
    writable: !!session?.folder?.writable,
    options: {
      ...library.options,
      robot: settings.robotLibrary,
      usb: settings.usbLibrary,
      drive: !!session?.enabled,
      drivePull: !!session?.pull && session.directory === directory,
      drivePush: !!session?.push && session.directory === directory
    }
  });
}
const memoryFile = () => join(app.getPath('userData'), 'usb-folder.json');
let memory: UsbMemory | null | undefined;
async function rememberUsb(next: UsbMemory) {
  memory = next;
  await saveUsbMemory(memoryFile(), next);
}
async function volumeHere() {
  const stat = volume && (await fs.lstat(volume.path).catch(() => null));
  return !!stat?.isDirectory() && stat.dev === volume?.dev && stat.ino === volume?.ino;
}
// Takes up the remembered USB folder again when its stick is plugged in.
async function reconnectUsb() {
  if (await volumeHere()) return;
  volume = undefined;
  if (!memory || memory.directory !== state.directory) return;
  const path = await findFolder(memory, usbStatus().drives.map((d) => d.root));
  const stat = path && (await fs.lstat(path).catch(() => null));
  if (!path || !stat || !stat.isDirectory()) return;
  volume = { path, dev: stat.dev, ino: stat.ino };
  ioLog({ area: 'library', op: 'usb reconnected', outcome: 'ok', message: 'push ' + (memory.push ? 'on' : 'off') });
}
async function checkVolume() {
  // Not part way through copying: what was found on it may have changed.
  if (!usbCopying) await reconnectUsb();
  if (volume && (await volumeHere())) return volume.path;
  if (!volume && !memory) throw Error('Choose a USB folder first.');
  volume = undefined;
  throw Error('USB folder disconnected.');
}
function overlaps(a: string, b: string) {
  const path = relative(a, b);
  return path === '' || (!path.startsWith('..' + sep) && path !== '..' && !isAbsolute(path));
}

async function selectUSB(allowed = () => true) {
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
  if (!allowed()) throw Error('Logs are being copied to or from USB. Stop that first.');
  volume = { path, dev, ino };
  const inside = insideDrive(path, usbStatus().drives.map((d) => d.root));
  try {
    const id = await markFolder(path);
    const push = memory?.id === id && memory.directory === state.directory && memory.push;
    await rememberUsb({ id, path, inside, push, directory: state.directory });
  } catch {
    volume = undefined;
    throw Error("Could not write to that USB folder. It may be read-only or full.");
  }
}

// Without them the logs are only read again, so nothing else stops for it.
const saveHashes = async () =>
  hashes?.save().catch((e) => ioLog({ area: 'library', op: 'save hashes', outcome: 'fail', message: failureCode(e) }));

async function inventory(signal: AbortSignal, remote: boolean, client: Drive, reason: string) {
  logsCame = false;
  usbMoved = false;
  const settings = await loadSettings();
  const directory = dataDirectory(settings);
  if (hashes?.directory !== directory) hashes = await Hashes.load(directory);
  const known = hashes;
  known.startScan();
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
    if (!state.files.length && source === 'local') showFiles(publicEntries(files));
  };
  await scan('local', async () => {
    const seen = new Set<string>();
    for (const session of await signalLogs(settings)) {
      for (const path of filesOfLogs([session])) {
        signal.throwIfAborted();
        seen.add(path);
        const entry = await known.details(join(directory, path), localPlace, path, signal);
        addFile(files, 'local', path, {
          ...entry,
          session: session.id,
          robot: session.robot || fallback,
          recorded: session.recorded
        });
      }
    }
    // Signals omits standalone event files and disconnected Driver Station logs.
    await new LocalReader().walk(join(directory, 'logs'), ['.dslog', '.dsevents'], 10, async (found) => {
      for (const f of found) {
        const path = relative(directory, f.path).split(sep).join('/');
        if (seen.has(path)) continue;
        const robot = path.split('/').find((s) => /^frc\d+$/i.test(s)) || fallback;
        addFile(files, 'local', path, { ...(await known.details(f.path, localPlace, path, signal)), robot });
      }
    });
    // Not if the folder's gone, on a disk that isn't connected, say.
    if (await fs.lstat(join(directory, 'logs')).catch(() => null)) known.scanned(localPlace);
  });
  if (state.options.usb)
    await scan('usb', async () => {
      const roots = volume ? [await checkVolume()] : usbStatus().drives.map((d) => d.root);
      if (!roots.length) throw Error('No USB drive connected.');
      const reader = new LocalReader();
      for (const root of roots) {
        const id = await readId(root);
        const place = id ? usbPlace(id) : null;
        for (const name of usbImportFolders) {
          const path = join(root, name);
          if (!(await fs.lstat(path).catch(() => null))?.isDirectory()) continue;
          await reader.walk(path, importExtensions, 8, async (found) => {
            for (const f of found) {
              const parts = relative(root, f.path).split(sep);
              const entry = await known.details(f.path, place, parts.join('/'), signal);
              const robot = parts.find((s) => /^frc\d+$/i.test(s)) || fallback;
              addFile(files, 'usb', f.path, { ...entry, robot });
            }
          });
        }
        // Not if it was pulled out part way: that looks like an empty one.
        if (place && (await readId(root)) === id) known.scanned(place);
      }
    });
  // A background sync goes by the robot's last listing (kept up to date while
  // it's connected) rather than logging in to it again, as does one while
  // logs are coming from it.
  if (state.options.robot && (remote || lastRobotListing()))
    await scan('robot', async () => {
      const { robotHost, running } = offloadStatus();
      if (!robotHost) throw Error('Robot disconnected.');
      if (remote && !running) await listRobotLogs(settings, robotHost);
      const listing = lastRobotListing();
      if (!listing) throw Error('Robot download running.');
      const robot = robotFolderName(settings);
      const here = new Map([...files.values()].map((f) => [f.name + '|' + f.bytes, f]));
      for (const f of listing.files) {
        const prior = here.get(f.name + '|' + f.size);
        addFile(files, 'robot', f.path, {
          name: f.name,
          bytes: f.size,
          robot,
          recorded: f.modified.toISOString(),
          hash: prior?.robot === robot ? prior.hash : undefined
        });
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
  state.busy = 'Comparing versions…';
  await findVersions(
    files,
    {
      path: (f) => (f.local ? join(directory, f.local) : f.usb ?? null),
      range: (id, start, length) => client.range(id, start, length)
    },
    signal,
    known.compared
  );
  await saveHashes();
  records = files;
  state.checked = checked;
  showFiles(publicEntries(files));
}

// A copy of this log didn't match its hash. One remembered for it, or for a
// shorter version it was replacing, may be wrong.
function forgetHashes(file: RecordFile) {
  for (const f of [file, ...[...records.values()].filter((r) => r.longer === file.key)]) {
    if (f.local) hashes?.forget(join(state.directory, f.local));
    if (f.usb) hashes?.forget(f.usb);
  }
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
  // Local logs replaced by a longer version.
  const grown: string[] = [];
  const copy = async (f: RecordFile, update: (bytes: number, stage?: string) => void) => {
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
      // A shorter version here is replaced where it is.
      const shorter = [...records.values()].find((r) => r.longer === f.key && r.local);
      const path = await targetPath(state.directory, shorter?.local!.split('/') ?? parts);
      update(0, 'download');
      const stream = store === 'drive' ? await client.download(f.drive!) : createReadStream(f.usb!);
      await receiveFile(path, stream, f, signal, update, shorter);
      f.local = relative(state.directory, path).split(sep).join('/');
      if (shorter) {
        grown.push(f.local);
        shorter.local = undefined;
        shorter.session = undefined;
        shorter.copies = shorter.copies.filter((c) => c !== 'local');
      }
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
        const shorter = [...records.values()].find((r) => r.longer === f.key && r.usb === target);
        await receiveFile(target, createReadStream(path), f, signal, update, shorter);
        f.usb = target;
        if (shorter) {
          shorter.usb = undefined;
          shorter.copies = shorter.copies.filter((c) => c !== 'usb');
        }
      }
    }
    f.copies.push(pull ? 'local' : store);
    if (pull) needsLocalRefresh = true;
    stateChanged('files');
  };
  try {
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
      (f, update) =>
        copy(f, (bytes, stage) => {
          update(bytes, stage);
          stateChanged('library');
        }).catch((e) => {
          if (e instanceof ChecksumError) forgetHashes(f);
          throw e;
        }),
      (await loadSettings()).driveUploadWorkers,
      watchUploadWorkers,
      // During a download, which logs are isn't known yet.
      (f) => offloadStatus().running || !!liveLogFetched(f.local!)
    );
  } finally {
    // Even if the batch was stopped: what Signals has of them is out of
    // date, and so are their reports.
    if (grown.length)
      loadSettings()
        .then(async (settings) => afterNewLogs(await logIdsNow(settings), 'import', grown))
        .catch((error) => console.error(error));
  }
  state.driveActivity = undefined;
}

// Logs are being copied to or from the USB folder.
let usbCopying = false;
// The USB folder or its Push changed while something else was going on: what
// that found on USB may be another folder's, so it's looked at afresh after.
let usbChanged = false;
// A drive has been plugged in or pulled out since the last inventory.
let usbMoved = false;
async function copyUsb(client: ReturnType<typeof drive>, direction: 'pull' | 'push', signal: AbortSignal, keys?: string[]) {
  if (usbChanged) return;
  usbCopying = true;
  try {
    await transfer(client, 'usb', direction, signal, keys);
  } finally {
    usbCopying = false;
  }
}

// Choosing the USB folder and switching its Push needn't wait for a check of
// the logs, which can take minutes on a slow stick.
async function changeUsb(action: LibraryAction) {
  await libraryState();
  if (action.kind === 'usbFolder') {
    if (usbCopying) throw Error('Logs are being copied to or from USB. Stop that first.');
    const before = volume;
    await selectUSB(() => !usbCopying);
    if (volume === before) return;
  } else if (action.kind === 'option') {
    await setOption('usbPush', action.value);
    ioLog({ area: 'library', op: 'store option', outcome: 'ok', message: 'usbPush ' + (action.value ? 'on' : 'off') });
    if (!action.value) {
      if (usbCopying) controller?.abort();
      return;
    }
  }
  if (controller) usbChanged = true;
  else void tick();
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
    if (memory) await rememberUsb({ ...memory, push: value });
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
  // With no inventory yet, what's shown is only what's on this computer.
  if (records.size) showFiles(publicEntries(records, 'drive'));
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
  if (action !== 'automatic' && (action.kind === 'usbFolder' || (action.kind === 'option' && action.key === 'usbPush')))
    return changeUsb(action);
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
  usbChanged = false;
  state.busy = 'Checking log library…';
  try {
    await libraryState();
    if ((await loadSettings()).usbLibrary) await reconnectUsb();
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
        // With nowhere to sync to, still to show them, once there's a table.
        !(logsCame && state.checked.local) &&
        // Nor what's on a drive that has come or gone.
        !(usbMoved && s.usbLibrary && state.checked.local) &&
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
      if (volume && (await loadSettings()).usbAutoImport) await copyUsb(client, 'pull', signal);
      if (state.options.usbPush) await copyUsb(client, 'push', signal);
    } else if (action.kind === 'transfer') {
      if (
        !['drive', 'usb'].includes(action.store) ||
        !['push', 'pull'].includes(action.direction) ||
        !Array.isArray(action.keys)
      )
        throw Error('Invalid transfer.');
      if (action.store === 'usb') {
        if (usbChanged) throw Error('The USB folder changed. Try again once its logs have been checked.');
        await copyUsb(client, action.direction, signal, action.keys);
      } else await transfer(client, action.store, action.direction, signal, action.keys);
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
      showFiles(publicEntries(records));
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
    // What was read before it was stopped, or forgotten since the scan.
    await saveHashes();
    // The stop request reports persistence errors to its own caller.
    if (savingStop) await savingStop.catch(() => {});
    controller = undefined;
    state.busy = '';
    // They came while this was going on, too late for it.
    if (usbChanged) setTimeout(tick, 0);
    else if (logsCame && !offloadStatus().running) setTimeout(tick, 5000);
  }
}
const tick = () =>
  libraryAction('automatic').catch((e) => {
    if (e.name !== 'AbortError') state.errors.local = e.message;
  });
export function startLibrary() {
  // Logs that have just come in, or finished, are pushed on straight away.
  onLogsReady(() => {
    logsCame = true;
    void tick();
  });
  // A USB stick plugged in: if it's the one last used, that carries on. Or
  // pulled out: shown so.
  onUsbDrives(() => {
    if (!memory && !volume) return;
    usbMoved = true;
    if (controller) usbChanged = true;
    else void tick();
  });
  setInterval(tick, 120000);
  setTimeout(tick, 30000);
}
