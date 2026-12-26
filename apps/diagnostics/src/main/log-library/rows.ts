// The library's table, from the sync state: each log once, with where it is
// and what it's waiting for.

import type { LogEntry, RowSync, Source } from '@shared/log-library';
import type { Held, Plan } from '../sync/planner';
import { copyId, stampOf, type Copy, type SyncState } from '../sync/state';
import { addFile, type RecordFile } from './files';
import { linkVersions, publicEntries } from './versions';

// What's waiting, in words. Checking isn't worth a mark: it's soon over.
export function heldText({ to, reason, message }: Held): string | undefined {
  switch (reason) {
    case 'checking':
      return undefined;
    case 'disconnected':
      return to === 'usb' ? 'Goes to USB when the chosen folder is plugged in.' : 'Goes to Google Drive once it\'s connected.';
    case 'live':
      return 'Still being recorded by the robot. Copied once the log is finished.';
    case 'downloading':
      return 'Waiting for the download from the robot to finish.';
    case 'robot':
      return `Fetched once that changes: ${message}.`;
    case 'too old':
      return 'Older than the days set in Log Import.';
    case 'unnamed':
      return 'The robot hasn\'t named it: it never saw a Driver Station, or is still writing it.';
    case 'elsewhere':
      return `Coming from ${message} instead.`;
    case 'busy':
      return 'Waiting for the other copy to or from USB.';
    case 'failed':
      return `Didn\'t copy: ${message}`;
  }
}

// Every log, by its hash (or where it is, until that's known), with a path
// or ID for each store that has it.
export function recordsOf(state: SyncState): Map<string, RecordFile> {
  const records = new Map<string, RecordFile>();
  const byStore: Record<Source, Copy[]> = { local: [], usb: [], robot: [], drive: [] };
  for (const copy of state.copies.values()) byStore[copy.store].push(copy);
  const entry = (copy: Copy) => ({ name: copy.name, bytes: copy.bytes, robot: copy.robot, recorded: copy.recorded, hash: copy.hash });
  for (const copy of byStore.local) {
    const file = addFile(records, 'local', copy.ref, { ...entry(copy), session: copy.session });
    file.session ??= copy.session;
    file.live = state.robot.live.get(copy.ref) ?? file.live;
  }
  // Of several the same, the last one's kept: one in the chosen folder.
  byStore.usb.sort((a, b) => Number(!!a.inFolder) - Number(!!b.inFolder));
  for (const copy of byStore.usb) addFile(records, 'usb', copy.ref, entry(copy));
  // The robot's have no hash: by name and size, near enough to show.
  const alike = new Map([...records.values()].map((file) => [`${file.name}|${file.bytes}`, file]));
  for (const copy of state.wanted.robot ? byStore.robot : []) {
    const prior = alike.get(`${copy.name}|${copy.bytes}`);
    addFile(records, 'robot', copy.ref, { ...entry(copy), hash: prior?.robot === copy.robot ? prior.hash : undefined });
  }
  for (const copy of byStore.drive) addFile(records, 'drive', copy.ref, entry(copy)).driveFolders = copy.folders;
  linkVersions(records, state.compared);
  return records;
}

const keyOf = (copy: Copy) => copy.hash ?? `${copy.store}:${copy.ref}`;

export function rowsOf(state: SyncState, plan: Plan, records = recordsOf(state)): LogEntry[] {
  const waiting = new Map<string, Partial<Record<Source, string>>>();
  for (const each of plan.held) {
    const copy = state.copies.get(each.id);
    const text = heldText(each);
    if (!copy || !text) continue;
    waiting.set(keyOf(copy), { ...waiting.get(keyOf(copy)), [each.to]: text });
  }
  const pending = pendingOf(state, plan);
  const held = heldOf(state, plan);
  return publicEntries(records).map((row) => {
    const sync = { ...pending.get(row.key) };
    for (const [store, how] of Object.entries(held.get(row.key) ?? {}) as [Source, RowSync][]) {
      // In both already: only the look at a store that was to confirm it is
      // waiting.
      if (!(row.copies.includes('local') && row.copies.includes(store))) sync[store] ??= how;
    }
    // It's there already, whatever's holding up looking again.
    const why = Object.fromEntries(Object.entries(waiting.get(row.key) ?? {}).filter(([store]) => !row.copies.includes(store as Source)));
    return {
      ...row,
      ...(Object.keys(why).length && { waiting: why }),
      ...(Object.keys(sync).length && { sync })
    };
  });
}

// How each log stands with each store, by the row's key.
type Standing = Map<string, Partial<Record<Source, RowSync>>>;
const stand = (all: Standing, key: string, store: Source, how: RowSync) => {
  all.set(key, { ...all.get(key), [store]: how });
};

function pendingOf(state: SyncState, plan: Plan): Standing {
  const all: Standing = new Map();
  for (const { id, to } of plan.pending) {
    const copy = state.copies.get(id);
    if (copy) stand(all, keyOf(copy), to === 'local' ? copy.store : to, { status: to === 'local' ? 'pull' : 'push' });
  }
  return all;
}

function heldOf(state: SyncState, plan: Plan): Standing {
  const all: Standing = new Map();
  // Not read yet: it may be the same as one that's in another store.
  for (const copy of state.copies.values()) {
    if (copy.hash || copy.store === 'robot' || copy.store === 'drive') continue;
    const id = copyId(copy.store, copy.ref);
    if (!plan.hashing.has(id) && !state.running.has(`hash|${id}|${stampOf(copy)}`)) continue;
    for (const store of copy.store === 'local' ? (['usb', 'drive'] as const) : [copy.store]) stand(all, keyOf(copy), store, { status: 'checking' });
  }
  for (const each of plan.held) {
    const copy = state.copies.get(each.id);
    // With the chosen stick away, what's on it isn't known.
    if (!copy || each.reason === 'disconnected') continue;
    stand(all, keyOf(copy), each.to === 'local' ? copy.store : each.to, standingOf(each));
  }
  return all;
}

function standingOf(held: Held): RowSync {
  const { reason, to, message, later } = held;
  if (reason === 'checking') return { status: 'checking' };
  if (reason === 'failed' && !later) return { status: 'stuck', why: message };
  const why = reason === 'busy' ? undefined : heldText(held);
  if (reason === 'too old' || reason === 'unnamed') return { status: 'left', why };
  return { status: to === 'local' ? 'pull' : 'push', why };
}
