// The library's table, from the sync state: each log once, with where it is
// and what it's waiting for.

import type { LogEntry, Source } from '@shared/log-library';
import type { Held } from '../sync/planner';
import type { Copy, SyncState } from '../sync/state';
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
      return 'The robot is still writing it.';
    case 'downloading':
      return 'Waiting for the download from the robot to finish.';
    case 'robot':
      return `Fetched once that changes: ${message}.`;
    case 'too old':
      return 'Older than the days set in Log Import.';
    case 'unnamed':
      return 'The robot hasn\'t named it: it never saw a Driver Station, or is still writing it.';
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

export function rowsOf(state: SyncState, held: Held[], records = recordsOf(state)): LogEntry[] {
  const waiting = new Map<string, Partial<Record<Source, string>>>();
  for (const each of held) {
    const copy = state.copies.get(each.id);
    const text = heldText(each);
    if (!copy || !text) continue;
    const key = copy.hash ?? `${copy.store}:${copy.ref}`;
    waiting.set(key, { ...waiting.get(key), [each.to]: text });
  }
  return publicEntries(records).map((row) => (waiting.has(row.key) ? { ...row, waiting: waiting.get(row.key) } : row));
}
