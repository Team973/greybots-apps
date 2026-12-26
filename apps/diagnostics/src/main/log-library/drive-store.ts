// The team's Google Drive folder: listing it, and copying logs to and from it.

import { relative, sep } from 'node:path';

import { parseLogName } from '@shared/offload';
import type { ScanProgress } from '@shared/log-library';
import { logPathSegments, type LogSource } from '@shared/storage-layout';
import { ioLog } from '../io-log';
import { afterNewLogs, logIdsNow } from '../reports';
import { loadSettings } from '../settings-store';
import { dispatch, sync, type Work } from '../sync/engine';
import { stateChanged } from '../sync/publisher';
import type { Task } from '../sync/planner';
import type { Copy } from '../sync/state';
import { copyAll } from './copying';
import { DriveIndex } from './drive';
import { checkName, receiveFile, targetPath } from './files';
import { connection, drive } from './google';
import { data, listStore, pathOf, teamFolder, written } from './local-store';

let index = new DriveIndex();
let connectedTo = '';
let scanning: ScanProgress | undefined;
// How many folders the last scan found, and in which: more are found as it
// goes, so this is the better guess at how many there'll be.
let lastScan = { root: '', folders: 0 };
export const driveScan = () => scanning;

// Whether Drive's turned on: until it is, nothing's known of the sign-in.
let on = false;
export const driveOn = () => on;
export function turnDrive(value: boolean) {
  on = value;
  driveChanged();
}

// Reports whether there's a Drive folder to sync with, and which ways:
// after anything about the connection changes.
export function driveChanged() {
  const session = on ? connection() : undefined;
  const now = session?.folder ? session.email + '|' + session.folder.id : '';
  const mine = !!now && session!.directory === data.directory;
  dispatch({ type: 'wanted', wanted: { drivePull: mine && session!.pull, drivePush: mine && session!.push } });
  if (now === connectedTo) return;
  if (connectedTo) dispatch({ type: 'gone', store: 'drive', at: Date.now() });
  connectedTo = now;
  index = new DriveIndex();
  if (now) dispatch({ type: 'connected', store: 'drive', at: Date.now() });
}

async function readDrive({ signal }: Work): Promise<Copy[]> {
  const folder = connection()?.folder;
  if (!folder) throw Error('Configure a Drive folder.');
  const fallback = teamFolder(await loadSettings());
  const started = Date.now();
  let found = 0;
  ioLog({ area: 'library', op: 'drive scan started', outcome: 'ok' });
  try {
    const files = await drive(signal, index).list(folder, (scan) => {
      found = scan.folders;
      scanning = { ...scan, folders: lastScan.root === folder.id ? Math.max(lastScan.folders, found) : found };
      stateChanged('library');
    });
    lastScan = { root: folder.id, folders: found };
    ioLog({ area: 'library', op: 'drive scan', outcome: 'ok', ms: Date.now() - started, message: files.length + ' logs found' });
    return files.map((f) => {
      const robot = f.folders?.[1]?.match(/^frc\d+$/i)?.[0] ?? f.appProperties?.robot;
      const hash = f.sha256Checksum;
      return {
        store: 'drive', ref: f.id, name: f.name, bytes: Number(f.size), modified: f.modifiedTime, recorded: f.modifiedTime,
        robot: robot && /^frc\d+$/.test(robot) ? robot : fallback,
        hash: hash && /^[a-f0-9]{64}$/.test(hash) ? hash : undefined, folders: f.folders
      };
    });
  } finally {
    scanning = undefined;
  }
}

const push = (tasks: Task[], work: Work) => {
  const client = drive(work.signal, index);
  return copyAll('drive', 'push', tasks, work, async ({ copy }, update) => {
    const folder = connection()?.folder;
    if (!folder?.writable) throw Error('Choose a writable folder.');
    checkName(copy.name);
    update(0, 'create folders');
    const folders = copy.ref.split('/').slice(0, -1);
    const parent = await client.ensureFolders(folder.id, folders);
    const id = await client.upload(parent, pathOf(copy)!, copy.name, copy.robot, copy.bytes, copy.hash!, update);
    dispatch({ type: 'copyAdded', copy: {
      store: 'drive', ref: id, name: copy.name, bytes: copy.bytes, modified: new Date().toISOString(),
      recorded: copy.recorded, robot: copy.robot, hash: copy.hash, folders
    } });
  });
};

const kindOf = (name: string): LogSource => (/\.wpilog$/i.test(name) ? 'roborio' : /\.hoot$/i.test(name) ? 'ctre-hoot' : 'driver-station');

async function pull(tasks: Task[], work: Work) {
  const client = drive(work.signal, index);
  // Logs here replaced by a longer version.
  const grown: string[] = [];
  let came = false;
  try {
    await copyAll('drive', 'pull', tasks, work, async ({ copy, shorter }, update) => {
      checkName(copy.name);
      const day = parseLogName(copy.name).recorded ?? new Date(copy.recorded);
      // A shorter version here is replaced where it is.
      const parts = shorter?.ref.split('/') ?? (copy.folders ? [...copy.folders, copy.name] : logPathSegments(copy.robot, day, kindOf(copy.name), copy.name));
      const path = await targetPath(data.directory, parts);
      update(0, 'download');
      await receiveFile(path, await client.download(copy.ref), copy, work.signal, update, shorter);
      came = true;
      const ref = relative(data.directory, path).split(sep).join('/');
      if (shorter) grown.push(ref);
      await written({ store: 'local', ref, robot: copy.robot, recorded: copy.recorded, hash: copy.hash });
    });
  } finally {
    // Even if it was stopped: only listing them says which session each is
    // part of, and what Signals has of the longer ones is out of date.
    if (came) dispatch({ type: 'changed', store: 'local' });
    if (grown.length) {
      loadSettings()
        .then(async (settings) => afterNewLogs(await logIdsNow(settings), 'import', grown))
        .catch((error) => console.error(error));
    }
  }
}

export const driveWorkers = {
  'list|drive': (_tasks: Task[], work: Work) => listStore('drive', () => readDrive(work)),
  'copy|local→drive': push,
  'copy|drive→local': pull
};

// Whether a Drive transfer's running, and which way.
export const driveDoing = () => {
  const task = sync.doing('drive');
  return task?.kind === 'list' ? 'scan' : task?.kind === 'copy' ? (task.to === 'drive' ? 'push' : 'pull') : undefined;
};
