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
import { loadSettings, storeSettings } from '../settings-store';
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
import { canRemember, connection, drive, restoreGoogle, saveGoogle, signIn } from './google';

const state: LibraryState = {
  files: [],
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
let needsRefresh = false;
let rootConfig = '';
let records = new Map<string, RecordFile>();
// USB writes are authorized for one chosen folder for this app session only.
let volume: { path: string; dev: number; ino: number } | undefined;
let ready: Promise<void> | undefined;
const initialize = () =>
  (ready ??= restoreGoogle().catch((e) => {
    state.errors.drive = e.message;
  }));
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
    state.options.usbPush = false;
    records.clear();
    state.files = [];
    state.checked = {};
  }
  return Object.assign(state, {
    directory,
    usbFolder: volume?.path || '',
    robotHost: offloadStatus().robotHost || '',
    persistent: canRemember(),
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

async function inventory(signal: AbortSignal, remote: boolean) {
  const settings = await loadSettings();
  const files = new Map<string, RecordFile>();
  state.checked = {};
  state.files = [];
  const fallback = 'frc' + settings.teamNumber;
  const scan = async (source: Source, read: () => Promise<void>) => {
    state.busy = 'Checking ' + source + ' logs…';
    delete state.errors[source];
    delete state.checked[source];
    try {
      await read();
      state.checked[source] = new Date().toISOString();
    } catch (e) {
      signal.throwIfAborted();
      state.errors[source] = (e as Error).message;
    }
    state.files = Array.from(files.values(), publicEntry);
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
      for (const f of await drive(signal).list(folder)) {
        const robot = f.appProperties?.robot;
        const hash = f.sha256Checksum;
        addFile(files, 'drive', f.id, {
          name: f.name,
          bytes: Number(f.size),
          recorded: f.modifiedTime,
          robot: robot && /^frc\d+$/.test(robot) ? robot : fallback,
          hash: hash && /^[a-f0-9]{64}$/.test(hash) ? hash : undefined
        });
      }
    });
  records = files;
}

async function transfer(store: Destination, direction: 'pull' | 'push', signal: AbortSignal, keys?: string[]) {
  if (!state.options[store] || !state.checked[store] || !state.checked.local) return;
  const pull = direction === 'pull';
  const source = pull ? store : 'local';
  const dest = pull ? 'local' : store;
  const chosen = keys ? new Set(keys) : null;
  const batch = [...records.values()].filter(
    (f) => (!chosen || chosen.has(f.key)) && f[source] && !f[dest] && f.bytes
  );
  for (const [i, f] of batch.entries()) {
    signal.throwIfAborted();
    state.busy =
      (pull ? 'Pulling from ' : 'Pushing to ') + store + ' ' + (i + 1) + '/' + batch.length + ' · ' + f.name;
    try {
      if (!f.hash) throw new LogFileError('Missing SHA-256 checksum.');
      checkName(f.name);
      if (pull) {
        const kind = /\.wpilog$/i.test(f.name)
          ? 'roborio'
          : /\.hoot$/i.test(f.name)
            ? 'ctre-hoot'
            : 'driver-station';
        const day = parseLogName(f.name).recorded ?? new Date(f.recorded);
        const path = await targetPath(state.directory, logPathSegments(f.robot, day, kind, f.name));
        const stream = store === 'drive' ? await drive(signal).download(f.drive!) : createReadStream(f.usb!);
        await receiveFile(path, stream, f, signal);
        f.local = relative(state.directory, path).split(sep).join('/');
      } else {
        const path = join(state.directory, f.local!);
        if (store === 'drive') {
          const folder = connection()?.folder;
          if (!folder?.writable) throw Error('Choose a writable folder.');
          await drive(signal).upload(folder.id, path, f.name, f.robot, f.bytes, f.hash);
        } else {
          const root = await checkVolume();
          const target = await targetPath(root, [usbExportFolder, ...f.local!.split('/')]);
          await receiveFile(target, createReadStream(path), f, signal);
        }
      }
      f.copies.push(dest);
      needsRefresh = true;
    } catch (e) {
      signal.throwIfAborted();
      state.errors[store] = f.name + ' · ' + (e as Error).message;
      // A single bad name or checksum should not prevent backing up unrelated logs.
      if (!(e instanceof LogFileError)) break;
    }
  }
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

export async function libraryAction(action: LibraryAction | 'automatic') {
  if (action !== 'automatic' && action.kind === 'cancel') {
    controller?.abort();
    return;
  }
  if (controller) {
    if (action === 'automatic') return;
    throw Error('A library operation is still running.');
  }
  controller = new AbortController();
  const { signal } = controller;
  state.busy = 'Checking log library…';
  try {
    await libraryState();
    if (action === 'automatic') {
      const s = await loadSettings();
      if (
        !(state.options.drive && (state.options.drivePull || state.options.drivePush)) &&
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
      if (action.kind === 'option') await setOption(action.key, action.value);
      await libraryState();
    }
    needsRefresh = false;
    await inventory(signal, action !== 'automatic');
    if (action === 'automatic') {
      if (state.options.drivePull) await transfer('drive', 'pull', signal);
      if (state.options.drivePush) await transfer('drive', 'push', signal);
      if (volume && (await loadSettings()).usbAutoImport) await transfer('usb', 'pull', signal);
      if (state.options.usbPush) await transfer('usb', 'push', signal);
    } else if (action.kind === 'transfer') {
      if (
        !['drive', 'usb'].includes(action.store) ||
        !['push', 'pull'].includes(action.direction) ||
        !Array.isArray(action.keys)
      )
        throw Error('Invalid transfer.');
      await transfer(action.store, action.direction, signal, action.keys);
    }
    if (needsRefresh) {
      const failures = { ...state.errors };
      await inventory(signal, action !== 'automatic');
      Object.assign(state.errors, failures);
    }
    if (action !== 'automatic' && action.kind === 'transfer') {
      const message = state.errors[action.store] || state.errors.local;
      if (message) throw Error(message);
    }
  } finally {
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
