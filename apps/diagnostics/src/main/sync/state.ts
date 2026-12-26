// Everything known about logs moving between the robot, this computer, USB
// and Drive, and what's wanted of them. Only apply() changes it, at once and
// with no I/O. planner.ts works out from it what to do.

import type { Source } from '@shared/log-library';

export type CopyId = string;
export const copyId = (store: Source, ref: string): CopyId => `${store}|${ref}`;

// One copy of a log, in one place.
export interface Copy {
  store: Source;
  // Its path (below the data folder, for one here), or its Drive file ID.
  ref: string;
  name: string;
  bytes: number;
  // When it was last changed, as an ISO time: with its size, says whether
  // it's still the file that was hashed.
  modified: string;
  // When it was recorded, for the table and to send the newest first.
  recorded: string;
  robot: string;
  // The robot's have none until they're fetched.
  hash?: string;
  // One here: where it came from on the robot, as it was then (originOf).
  origins?: string[];
  session?: string;
  // One on Drive: the folders it's in, below the archive's.
  folders?: string[];
  // One on USB: the drive it's on, and whether it's in the folder that logs
  // are pushed to.
  drive?: string;
  inFolder?: boolean;
}

export const originOf = (path: string, bytes: number, modified: string) => `${path}|${bytes}|${modified}`;
export const stampOf = (copy: Pick<Copy, 'bytes' | 'modified'>) => `${copy.bytes}|${copy.modified}`;

export interface StoreFacts {
  here: boolean;
  // Goes up each time it connects: what was found out about it before that
  // is dropped when it comes in late.
  generation: number;
  // Unknown until it's been listed since it connected. Not the same as empty.
  known: boolean;
  // Something in it has changed, and it hasn't been listed since: `copies`
  // may be wrong.
  stale: boolean;
  // It's changed again since the listing under way began.
  again: boolean;
  listedAt: number | null;
  // Asked to be listed again (Refresh).
  due: boolean;
  error: string;
  // Copies that changed while it was being listed: the listing may have
  // missed that.
  touched: Set<CopyId> | null;
}

// Logs someone selected to transfer.
export interface TransferRequest {
  id: number;
  from: Source;
  to: Source;
  copies: CopyId[];
  at: number;
}

// Why something failed says when it's tried again: 'file' once that file
// has changed (its key has its hash or version in it), 'later' after a wait
// that gets longer, 'reconnect' when the store comes back. Anything is when
// it's asked for.
export type Retry = 'file' | 'later' | 'reconnect';
export interface Failure {
  at: number;
  count: number;
  message: string;
  retry: Retry;
  store?: Source;
}

export interface Wanted {
  robotPull: boolean;
  usbPull: boolean;
  usbPush: boolean;
  drivePull: boolean;
  drivePush: boolean;
  // Only logs recorded in this many days come from the robot; 0 for all.
  offloadDays: number;
  // The robot's logs are shown in the library.
  robot: boolean;
  // The library's been opened: every log is hashed, to line up the copies
  // of each, and every store listed.
  shown: boolean;
}

export interface SyncState {
  wanted: Wanted;
  requests: TransferRequest[];
  stores: Record<Source, StoreFacts>;
  copies: Map<CopyId, Copy>;
  // Whether one log is the start of a longer one: by pairKey (versions.ts).
  compared: Map<string, boolean>;
  // The chosen USB folder is here, and may be written to.
  usbFolder: boolean;
  robot: {
    // Everything new is to be fetched, as it is when the robot connects.
    all: boolean;
    // A download is running (this one, or one someone started).
    downloading: boolean;
    // Logs here that the robot was still writing when last fetched, by path.
    live: Map<string, string>;
    // Those on the robot that are still being written.
    writing: Set<string>;
    // Why logs mayn't be fetched now, or '' if they may; null if not asked.
    refusal: string | null;
    askedAt: number;
    goneSince: number | null;
  };
  // Copied from the robot since it connected, or from USB ever, by copy:
  // the version. One deleted here isn't brought straight back.
  dealt: Map<CopyId, string>;
  // Someone's copying to a drive or importing by hand: those wait for it.
  exporting: boolean;
  importing: boolean;
  running: Set<string>;
  failures: Map<string, Failure>;
}

export type SyncEvent =
  // Facts.
  | { type: 'connected' | 'gone'; store: Source; at: number }
  | { type: 'listing'; store: Source }
  // A complete listing: never a part of one.
  | { type: 'listed'; store: Source; generation: number; copies: Copy[]; at: number }
  | { type: 'listFailed'; store: Source; generation: number; message: string }
  // `back`: something's been plugged in again, so what failed may work now.
  | { type: 'changed'; store: Source; back?: boolean }
  | { type: 'copyAdded'; copy: Copy }
  | { type: 'copyGone'; id: CopyId }
  | { type: 'hashed'; id: CopyId; stamp: string; hash: string }
  | { type: 'compared'; pair: string; same: boolean }
  | { type: 'usbFolder'; here: boolean; at: number }
  | { type: 'live'; logs: Map<string, string> }
  | { type: 'writing'; paths: Set<string> }
  | { type: 'refusal'; reason: string; at: number }
  | { type: 'downloading'; on: boolean }
  | { type: 'dealt'; copies: [CopyId, string][] }
  | { type: 'exporting' | 'importing'; on: boolean }
  // What someone wants.
  | { type: 'wanted'; wanted: Partial<Wanted> }
  | { type: 'requested'; request: TransferRequest }
  | { type: 'requestOver'; id: number }
  // Of one store, or all of them.
  | { type: 'refresh'; store?: Source }
  | { type: 'reset'; compared: Map<string, boolean>; dealt: [CopyId, string][] }
  // How the work went.
  | { type: 'started' | 'done'; keys: string[] }
  | { type: 'failed'; key: string; message: string; retry: Retry; store?: Source; at: number };

// Whether a task was with that store. Every copy is to or from this
// computer, so that doesn't count.
const isAbout = (key: string, store: Source) => {
  const where = key.split('|')[1] ?? '';
  return where === store || (store !== 'local' && where.split('→').includes(store));
};

const absent = (): StoreFacts => ({ here: false, generation: 0, known: false, stale: false, again: false, listedAt: null, due: false, error: '', touched: null });

export const initialState = (now: number): SyncState => ({
  wanted: { robotPull: false, usbPull: false, usbPush: false, drivePull: false, drivePush: false, offloadDays: 0, robot: true, shown: false },
  requests: [],
  stores: { local: absent(), usb: absent(), robot: absent(), drive: absent() },
  copies: new Map(),
  compared: new Map(),
  usbFolder: false,
  robot: { all: false, downloading: false, live: new Map(), writing: new Set(), refusal: null, askedAt: 0, goneSince: now },
  dealt: new Map(),
  exporting: false,
  importing: false,
  running: new Set(),
  failures: new Map()
});

// A failure of the store itself (no network, a full disk), rather than one file.
export const storeKey = (store: Source) => `store|${store}`;

function dropCopies(state: SyncState, store: Source) {
  for (const [id, copy] of state.copies) if (copy.store === store) state.copies.delete(id);
}

function comesOrGoes(state: SyncState, store: Source, here: boolean, at: number) {
  const { generation } = state.stores[store];
  state.stores[store] = { ...absent(), here, generation: generation + 1 };
  dropCopies(state, store);
  for (const [key, failure] of state.failures) if (failure.store === store) state.failures.delete(key);
  if (store !== 'robot') return;
  const { robot } = state;
  robot.all = here && state.wanted.robotPull && !robot.downloading;
  robot.writing = new Set();
  robot.refusal = null;
  robot.goneSince = here ? null : robot.goneSince ?? at;
  for (const id of state.dealt.keys()) if (id.startsWith('robot|')) state.dealt.delete(id);
}

export function apply(state: SyncState, event: SyncEvent): void {
  switch (event.type) {
    case 'connected':
    case 'gone':
      comesOrGoes(state, event.store, event.type === 'connected', event.at);
      break;
    case 'listing':
      state.stores[event.store].touched = new Set();
      state.stores[event.store].again = false;
      state.stores[event.store].due = false;
      break;
    case 'listed': {
      const store = state.stores[event.store];
      if (store.generation !== event.generation || !store.here) break;
      const touched = store.touched ?? new Set();
      const listed = new Map(event.copies.map((copy) => [copyId(copy.store, copy.ref), copy]));
      for (const [id, copy] of state.copies) {
        if (copy.store !== event.store || touched.has(id)) continue;
        const now = listed.get(id);
        if (!now) state.copies.delete(id);
        // Hashed while it was being listed, and not changed.
        else if (!now.hash && copy.hash && stampOf(now) === stampOf(copy)) now.hash = copy.hash;
      }
      for (const [id, copy] of listed) if (!touched.has(id)) state.copies.set(id, copy);
      Object.assign(store, { known: true, stale: store.again, listedAt: event.at, error: '', touched: null });
      break;
    }
    case 'listFailed': {
      const store = state.stores[event.store];
      if (store.generation === event.generation) Object.assign(store, { error: event.message, touched: null });
      break;
    }
    case 'changed':
      state.stores[event.store].stale = state.stores[event.store].again = true;
      if (event.back) for (const [key, failure] of state.failures) if (failure.store === event.store) state.failures.delete(key);
      break;
    case 'copyAdded': {
      const id = copyId(event.copy.store, event.copy.ref);
      const store = state.stores[event.copy.store];
      if (!store.here) break;
      state.copies.set(id, event.copy);
      store.touched?.add(id);
      break;
    }
    case 'copyGone':
      state.stores[event.id.slice(0, event.id.indexOf('|')) as Source].touched?.add(event.id);
      state.copies.delete(event.id);
      break;
    case 'hashed': {
      const copy = state.copies.get(event.id);
      if (copy && stampOf(copy) === event.stamp) copy.hash = event.hash;
      break;
    }
    case 'compared':
      state.compared.set(event.pair, event.same);
      break;
    case 'usbFolder':
      if (event.here === state.usbFolder) break;
      state.usbFolder = event.here;
      if (state.stores.usb.here) comesOrGoes(state, 'usb', true, event.at);
      break;
    case 'live':
      state.robot.live = event.logs;
      break;
    case 'writing':
      state.robot.writing = event.paths;
      break;
    case 'refusal':
      state.robot.refusal = event.reason;
      state.robot.askedAt = event.at;
      break;
    case 'downloading':
      state.robot.downloading = event.on;
      // Everything's being fetched, or has been.
      if (event.on) state.robot.all = false;
      break;
    case 'dealt':
      for (const [id, stamp] of event.copies) state.dealt.set(id, stamp);
      break;
    case 'exporting':
      state.exporting = event.on;
      break;
    case 'importing':
      state.importing = event.on;
      break;
    case 'wanted':
      Object.assign(state.wanted, event.wanted);
      break;
    case 'requested':
      state.requests.push(event.request);
      // Asked for: a store that couldn't be listed is tried again now.
      for (const name of [event.request.from, event.request.to]) {
        const store = state.stores[name];
        if (!store.error) continue;
        Object.assign(store, { error: '', stale: true });
        state.failures.delete(`list|${name}`);
      }
      break;
    case 'requestOver':
      state.requests = state.requests.filter((request) => request.id !== event.id);
      break;
    case 'refresh':
      for (const [key, failure] of state.failures) if (!event.store || failure.store === event.store || isAbout(key, event.store)) state.failures.delete(key);
      for (const [name, store] of Object.entries(state.stores)) {
        if (!event.store || name === event.store) store.due = name !== 'robot' || state.wanted.robot;
      }
      break;
    case 'reset':
      // Another data folder: none of what's known of this computer, or of
      // what's been brought to it, is true of that.
      state.compared = event.compared;
      state.dealt = new Map(event.dealt);
      state.robot.live = new Map();
      state.requests = [];
      state.failures.clear();
      state.stores.local = { ...absent(), here: true, generation: state.stores.local.generation + 1 };
      dropCopies(state, 'local');
      break;
    case 'started':
      for (const key of event.keys) state.running.add(key);
      break;
    case 'done':
      for (const key of event.keys) {
        state.running.delete(key);
        state.failures.delete(key);
      }
      break;
    case 'failed': {
      state.running.delete(event.key);
      const count = (state.failures.get(event.key)?.count ?? 0) + 1;
      state.failures.set(event.key, { at: event.at, count, message: event.message, retry: event.retry, store: event.store });
      break;
    }
  }
}
