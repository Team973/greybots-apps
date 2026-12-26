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
import { pairKey, plainName } from '../sync/planner';
import { publicEntry, type RecordFile } from './files';

export async function prefixDigest(path: string, bytes: number, signal?: AbortSignal) {
  const hash = createHash('sha256');
  if (bytes) for await (const chunk of createReadStream(path, { signal, end: bytes - 1 })) hash.update(chunk);
  return hash.digest('hex');
}

// With the longer copy only on Drive, this much of the shorter one's start
// and end is compared, rather than downloading it all to look. Replacing a
// file on this computer always checks every byte (receiveFile).
export const sampleBytes = 64 * 1024;

// One copy to compare: a file here or on USB, or on Drive.
export interface Version {
  hash: string;
  bytes: number;
  path?: string;
  drive?: string;
}
// `length` bytes at `start` of a copy on Drive.
export type ReadRange = (id: string, start: number, length: number) => Promise<Buffer>;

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

// Whether one log is the start of a longer one.
export async function isStartOf(shorter: Version, longer: Version, range: ReadRange, signal?: AbortSignal) {
  if (longer.path) return (await prefixDigest(longer.path, shorter.bytes, signal)) === shorter.hash;
  const read = (file: Version, start: number, length: number) =>
    file.path ? readAt(file.path, start, length) : range(file.drive!, start, length);
  const length = Math.min(sampleBytes, shorter.bytes);
  // The end first: it's what tells two logs with the same header apart.
  for (const start of new Set([shorter.bytes - length, 0])) {
    signal?.throwIfAborted();
    const [a, b] = await Promise.all([read(shorter, start, length), read(longer, start, length)]);
    if (a.length !== length || !a.equals(b)) return false;
  }
  return true;
}

// Marks each copy that's only the start of a longer one with the longest it's
// the start of (`longer`), of those `compared` so far (by pairKey: it's by the
// two files' contents, so it never goes stale). The rest are logs of their own.
export function linkVersions(records: Map<string, RecordFile>, compared: Map<string, boolean>) {
  const byName = new Map<string, RecordFile[]>();
  for (const file of records.values()) {
    delete file.longer;
    // The robot's listing has no checksum: nothing to compare.
    if (!file.hash || !file.bytes || !(file.local || file.usb || file.drive)) continue;
    const name = plainName(file.name);
    const files = byName.get(name);
    if (files) files.push(file);
    else byName.set(name, [file]);
  }
  for (const files of byName.values()) {
    files.sort((a, b) => b.bytes - a.bytes);
    for (const [i, shorter] of files.entries()) {
      shorter.longer = files.slice(0, i).find((longer) => longer.bytes > shorter.bytes && compared.get(pairKey(shorter.hash!, longer.hash!)))?.key;
      if (!shorter.longer) delete shorter.longer;
    }
  }
}

// The table's rows: each log once, as its longest version, noting which
// stores only have a shorter one.
export function publicEntries(records: Map<string, RecordFile>) {
  const older = new Map<string, RecordFile[]>();
  const rows: RecordFile[] = [];
  for (const file of records.values()) {
    if (file.longer && records.has(file.longer)) older.set(file.longer, [...(older.get(file.longer) ?? []), file]);
    else rows.push(file);
  }
  return rows.map((file) => {
    const entry = publicEntry(file);
    const shorter = older.get(file.key);
    if (!shorter) return entry;
    return {
      ...entry,
      // Until the longest is here, Signals opens the one that is.
      session: file.session ?? shorter.find((f) => f.session)?.session,
      older: [...new Set(shorter.flatMap((f) => f.copies))].filter((c) => !entry.copies.includes(c))
    };
  });
}
