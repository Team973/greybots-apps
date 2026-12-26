// Versions of one log: a log downloaded while the robot was still writing it
// is the start of the finished one. Two people (or one, twice) can have
// different lengths of the same log, and each is archived, since they're
// different bytes. The longest is the one to keep: this finds which copies
// are only the start of a longer one.
//
// A name isn't proof (a Hoot log named by a robot's unset clock can share
// one), so a shorter copy only counts as an earlier version when its bytes
// are the start of the longer one's. Nothing is deleted from Drive.

import { createHash } from 'node:crypto';
import { createReadStream, promises as fs } from 'node:fs';
import type { Source } from '@shared/log-library';
import { publicEntry, type RecordFile } from './files';

const plainName = (name: string) => name.replace(/^(Copy of )+/i, '').toLowerCase();

export async function prefixDigest(path: string, bytes: number, signal?: AbortSignal) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path, { signal, end: bytes - 1 })) hash.update(chunk);
  return hash.digest('hex');
}

// With the longer copy only on Drive, this much of the shorter one's start
// and end is compared, rather than downloading it all to look. Replacing a
// file on this computer always checks every byte (receiveFile).
export const sampleBytes = 64 * 1024;

export interface VersionReaders {
  // Where a copy on this computer or a USB drive is, or null.
  path(file: RecordFile): string | null;
  // `length` bytes at `start` of a copy on Drive.
  range(id: string, start: number, length: number): Promise<Buffer>;
}

async function readAt(path: string, start: number, length: number) {
  const file = await fs.open(path, 'r');
  try {
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await file.read(buffer, 0, length, start);
    return buffer.subarray(0, bytesRead);
  } finally {
    await file.close();
  }
}

async function isStartOf(shorter: RecordFile, longer: RecordFile, readers: VersionReaders, signal: AbortSignal, compared: Map<string, boolean>) {
  const key = shorter.hash + '|' + longer.hash;
  const known = compared.get(key);
  if (known !== undefined) return known;
  let same: boolean;
  const path = readers.path(longer);
  if (path) {
    same = (await prefixDigest(path, shorter.bytes, signal)) === shorter.hash;
  } else {
    const read = (file: RecordFile, start: number, length: number) => {
      const local = readers.path(file);
      return local ? readAt(local, start, length) : readers.range(file.drive!, start, length);
    };
    const length = Math.min(sampleBytes, shorter.bytes);
    same = true;
    // The end first: it's what tells two logs with the same header apart.
    for (const start of new Set([shorter.bytes - length, 0])) {
      const [a, b] = await Promise.all([read(shorter, start, length), read(longer, start, length)]);
      if (a.length !== length || !a.equals(b)) {
        same = false;
        break;
      }
    }
  }
  if (compared.size > 20000) compared.clear();
  compared.set(key, same);
  return same;
}

// Marks each copy that's only the start of a longer one with the longest it's
// the start of (`longer`). One that can't be compared now is left as a log
// of its own, and tried again next time. `compared` is what's been found
// before, by the two files' contents, so it never goes stale (hashes.ts).
export async function findVersions(
  records: Map<string, RecordFile>,
  readers: VersionReaders,
  signal: AbortSignal,
  compared = new Map<string, boolean>()
) {
  const byName = new Map<string, RecordFile[]>();
  for (const file of records.values()) {
    delete file.longer;
    // The robot's listing has no checksum: nothing to compare.
    if (!file.hash || !file.bytes || !(file.local || file.usb || file.drive)) continue;
    const name = plainName(file.name);
    byName.set(name, [...(byName.get(name) ?? []), file]);
  }
  for (const files of byName.values()) {
    files.sort((a, b) => b.bytes - a.bytes);
    for (const [i, shorter] of files.entries()) {
      for (const longer of files.slice(0, i)) {
        if (longer.bytes === shorter.bytes) continue;
        signal.throwIfAborted();
        const same = await isStartOf(shorter, longer, readers, signal, compared).catch(() => false);
        signal.throwIfAborted();
        if (same) {
          shorter.longer = longer.key;
          break;
        }
      }
    }
  }
}

// The table's rows: each log once, as its longest version, noting which
// stores only have a shorter one. `without` leaves a store out.
export function publicEntries(records: Map<string, RecordFile>, without?: Source) {
  const copies = (file: RecordFile) => (without ? file.copies.filter((c) => c !== without) : file.copies);
  const shown = (file: RecordFile | undefined) => !!file && copies(file).length > 0;
  const older = new Map<string, RecordFile[]>();
  const rows: RecordFile[] = [];
  for (const file of records.values()) {
    if (!shown(file)) continue;
    if (file.longer && shown(records.get(file.longer))) older.set(file.longer, [...(older.get(file.longer) ?? []), file]);
    else rows.push(file);
  }
  return rows.map((file) => {
    const entry = { ...publicEntry(file), copies: copies(file) };
    const shorter = older.get(file.key);
    if (!shorter) return entry;
    return {
      ...entry,
      // Until the longest is here, Signals opens the one that is.
      session: file.session ?? shorter.find((f) => f.session)?.session,
      older: [...new Set(shorter.flatMap(copies))].filter((c) => !entry.copies.includes(c))
    };
  });
}
