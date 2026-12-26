// The logs on this computer: listing them, and reading them for their hash.

import { promises as fs } from 'node:fs';
import { basename, join, relative, sep } from 'node:path';

import type { Source } from '@shared/log-library';
import type { Settings } from '@shared/settings';
import { filesOfLogs } from '@shared/usb';
import { ioLog } from '../io-log';
import { liveIn } from '../offload/live-logs';
import { loadIndex } from '../offload/offload-index';
import { LocalReader } from '../offload/readers';
import { recording } from '../performance/recorder';
import { loadSettings } from '../settings-store';
import { signalLogs } from '../signals-service';
import { dispatch, sync, type Work } from '../sync/engine';
import type { Task } from '../sync/planner';
import { copyId, originOf, stampOf, type Copy, type CopyId } from '../sync/state';
import { failureCode, problemText } from './batch';
import { drive } from './google';
import { Hashes, localPlace } from './hashes';
import { isStartOf, type Version } from './versions';

// The data folder the sync's working with, and its remembered hashes.
export const data: { directory: string; hashes: Hashes | undefined } = { directory: '', hashes: undefined };

export const teamFolder = (settings: Settings) => 'frc' + settings.teamNumber;
const robotIn = (path: string) => path.split('/').find((s) => /^frc\d+$/i.test(s));

// Starts over with this data folder: none of what's known is true of another.
export async function openData(directory: string) {
  data.directory = directory;
  // At once, so nothing more is copied to or from the last one.
  if (sync.state.stores.local.here) dispatch({ type: 'gone', store: 'local', at: Date.now() });
  const [hashes, live] = await Promise.all([
    Hashes.load(directory),
    loadIndex(directory).then(liveIn, () => new Map<string, string>())
  ]);
  if (data.directory !== directory) return;
  data.hashes = hashes;
  // The same map, so what's compared is saved with the hashes.
  dispatch({ type: 'reset', compared: hashes.compared, dealt: [] }, { type: 'live', logs: live });
}

// Without them the logs are only read again, so nothing else stops for it.
export const saveHashes = async () =>
  data.hashes?.save().catch((e) => ioLog({ area: 'library', op: 'save hashes', outcome: 'fail', message: failureCode(e) }));

// Lists a store and reports it: all of it, or that it couldn't be.
export async function listStore(store: Source, read: () => Promise<Copy[]>) {
  const { generation } = sync.state.stores[store];
  dispatch({ type: 'listing', store });
  let scanned = store === 'usb' ? recording?.usb('usbScan') : undefined;
  try {
    const copies = await read();
    scanned?.(copies.length);
    scanned = undefined;
    const applied = store === 'usb' ? recording?.usb('usbApply') : undefined;
    dispatch({ type: 'listed', store, generation, copies, at: Date.now() });
    applied?.(copies.length);
  } catch (error) {
    scanned?.(0, true);
    dispatch({ type: 'listFailed', store, generation, message: problemText(error) });
    if (sync.state.stores[store].generation === generation) {
      ioLog({ area: 'library', op: store + ' scan', outcome: 'fail', message: failureCode(error) });
    }
    throw error;
  }
}

async function readLocal({ signal }: Work): Promise<Copy[]> {
  const { directory, hashes } = data;
  const settings = await loadSettings();
  // Not if the folder's gone, on a disk that isn't connected, say: that
  // isn't the same as having no logs.
  if (!(await fs.lstat(join(directory, 'logs')).catch(() => null))) throw Error("The data folder isn't there.");
  hashes!.startScan(localPlace);
  const origins = new Map<string, string[]>();
  for (const file of Object.values((await loadIndex(directory)).files)) {
    if (file.origin !== 'robot') continue;
    const origin = originOf(file.originPath, file.size, file.modified);
    origins.set(file.localPath, [...(origins.get(file.localPath) ?? []), origin]);
  }
  const copies = new Map<string, Copy>();
  const add = async (path: string, extra: Partial<Copy>) => {
    signal.throwIfAborted();
    if (copies.has(path)) return;
    const full = join(directory, path);
    const stat = await fs.lstat(full).catch(() => null);
    if (!stat?.isFile()) return;
    const modified = stat.mtime.toISOString();
    copies.set(path, {
      store: 'local', ref: path, name: basename(path), bytes: stat.size, modified, recorded: modified,
      robot: robotIn(path) ?? teamFolder(settings), hash: hashes!.known(full, localPlace, path, stat), origins: origins.get(path), ...extra
    });
  };
  for (const session of await signalLogs(settings)) {
    for (const path of filesOfLogs([session])) {
      await add(path, { session: session.id, recorded: session.recorded, ...(session.robot ? { robot: session.robot } : {}) });
    }
  }
  // Signals omits standalone event files and disconnected Driver Station logs.
  await new LocalReader().walk(join(directory, 'logs'), ['.dslog', '.dsevents'], 10, async (found) => {
    for (const f of found) await add(relative(directory, f.path).split(sep).join('/'), {});
  });
  if (!(await fs.lstat(join(directory, 'logs')).catch(() => null))) throw Error("The data folder isn't there.");
  hashes!.scanned(localPlace);
  return [...copies.values()];
}

// Where a copy on this computer or USB is.
export const pathOf = (copy: Copy) => (copy.store === 'local' ? join(data.directory, copy.ref) : copy.store === 'usb' ? copy.ref : undefined);

// How a log on USB is remembered: usb-store.ts says.
let usbPlaceOf: (copy: Copy) => { place: string | null; inside: string } = () => ({ place: null, inside: '' });
export const setUsbPlaces = (places: typeof usbPlaceOf) => { usbPlaceOf = places; };
export const placeOf = (copy: Copy) => (copy.store === 'local' ? { place: localPlace, inside: copy.ref } : usbPlaceOf(copy));

// One just written here or to USB, with the hash it was checked against.
export async function written(copy: Omit<Copy, 'modified' | 'name' | 'bytes'> & { name?: string }) {
  const known = { ...copy, name: copy.name ?? '', bytes: 0, modified: '' } as Copy;
  const path = pathOf(known)!;
  const stat = await fs.lstat(path);
  Object.assign(known, { name: basename(path), bytes: stat.size, modified: stat.mtime.toISOString() });
  const { place, inside } = placeOf(known);
  if (copy.hash) data.hashes?.learned(path, place, inside, stat, copy.hash);
  dispatch({ type: 'copyAdded', copy: known });
  saveSoon();
}

// A copy didn't match its hash: that may be out of date, so it's read again.
export function forgetHash(copy: Copy) {
  const path = pathOf(copy);
  if (!path) return;
  data.hashes?.forget(path);
  dispatch({ type: 'copyGone', id: copyId(copy.store, copy.ref) }, { type: 'changed', store: copy.store });
  saveSoon();
}

let saving: ReturnType<typeof setTimeout> | undefined;
function saveSoon() {
  saving ??= setTimeout(() => {
    saving = undefined;
    void saveHashes();
  }, 1000);
}

const gone = (error: unknown) => (error as NodeJS.ErrnoException)?.code === 'ENOENT';

async function hash([task]: Task[], { signal }: Work) {
  const copy = task.kind === 'hash' ? sync.state.copies.get(task.id) : undefined;
  if (!copy || !data.hashes) return;
  const { place, inside } = placeOf(copy);
  try {
    const found = await data.hashes.details(pathOf(copy)!, place, inside, signal);
    const stamp = stampOf({ bytes: found.bytes, modified: found.recorded });
    if (stamp === stampOf(copy)) dispatch({ type: 'hashed', id: copyId(copy.store, copy.ref), stamp, hash: found.hash });
    else dispatch({ type: 'changed', store: copy.store });
  } catch (error) {
    if (gone(error)) dispatch({ type: 'changed', store: copy.store });
    throw error;
  }
  saveSoon();
}

async function compare([task]: Task[], { signal }: Work) {
  if (task.kind !== 'compare') return;
  // The same bytes may be here too, which is quicker than Drive or USB.
  const best = (id: CopyId): Version | undefined => {
    const copy = sync.state.copies.get(id);
    if (!copy?.hash) return undefined;
    const here = [...sync.state.copies.values()].find((c) => c.store === 'local' && c.hash === copy.hash) ?? copy;
    return { hash: copy.hash, bytes: copy.bytes, path: pathOf(here), drive: here.store === 'drive' ? here.ref : undefined };
  };
  const [shorter, longer] = [best(task.shorter), best(task.longer)];
  if (!shorter || !longer) return;
  const client = drive(signal);
  const same = await isStartOf(shorter, longer, (id, start, length) => client.range(id, start, length), signal);
  dispatch({ type: 'compared', pair: task.pair, same });
  saveSoon();
}

export const localWorkers = {
  'list|local': (_tasks: Task[], work: Work) => listStore('local', () => readLocal(work)).finally(saveHashes),
  hash,
  compare
};

