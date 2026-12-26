import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, promises as fs } from 'node:fs';
import { dirname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { setTimeout as wait } from 'node:timers/promises';
import { logPattern, type LogEntry, type Source } from '@shared/log-library';
import { publishFile } from '../staged-file';

export class LogFileError extends Error {}
// A file isn't what its hash says it is: the hash may be out of date.
export class ChecksumError extends LogFileError {}

export interface RecordFile extends LogEntry {
  local?: string;
  drive?: string;
  driveFolders?: string[];
  usb?: string;
  // The key of the longest version of this log, when this copy is only the
  // start of it (versions.ts).
  longer?: string;
}
export const publicEntry = ({ local, drive, driveFolders, usb, longer, ...entry }: RecordFile) => entry;
export function addFile(
  map: Map<string, RecordFile>,
  source: Source,
  ref: string,
  entry: Omit<LogEntry, 'key' | 'copies'>
) {
  const key = entry.hash || source + ':' + ref;
  const file = map.get(key) ?? ({ ...entry, key, copies: [] as Source[] } as RecordFile);
  if (!file.copies.includes(source)) file.copies.push(source);
  if (source !== 'robot') file[source] = ref;
  map.set(key, file);
  return file;
}
export async function digest(path: string, signal?: AbortSignal) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path, { signal })) hash.update(chunk);
  return hash.digest('hex');
}
// Never trust a remote filename as a path, even on a different OS.
export function checkName(name: string) {
  if (
    !logPattern.test(name) ||
    name.length > 200 ||
    /[\\/:*?"<>|\x00-\x1f]/.test(name) ||
    /^(con|prn|aux|nul|com[1-9]|lpt[1-9])\./i.test(name)
  )
    throw new LogFileError('Unsupported log filename.');
}

// Never traverse links in a removable drive's destination tree.
export async function targetPath(root: string, segments: string[]) {
  let folder = root;
  for (const part of segments.slice(0, -1)) {
    if (!part || part === '.' || part === '..' || /[\\/:]/.test(part)) throw Error('Invalid log directory.');
    folder = join(folder, part);
    await fs.mkdir(folder).catch((e: NodeJS.ErrnoException) => {
      if (e.code !== 'EEXIST') throw e;
    });
    if (!(await fs.lstat(folder)).isDirectory()) throw Error('Unsafe log directory.');
  }
  const name = segments.at(-1)!;
  checkName(name);
  return join(folder, name);
}

// How long to wait between tries at replacing a file that's in use: about 5
// seconds in all.
const replaceWaits = [50, 100, 200, 400, 800, 1500, 2000];

export async function receiveFile(
  target: string,
  source: string | AsyncIterable<Uint8Array>,
  file: Pick<LogEntry, 'bytes' | 'hash'>,
  signal: AbortSignal,
  progress?: (bytes: number) => void,
  // The shorter version already at `target`, to replace: only once every
  // byte of it has been seen at the start of this one.
  replaces?: Pick<LogEntry, 'bytes' | 'hash'>
) {
  const tmp = join(dirname(target), randomUUID() + '.partial');
  const hash = createHash('sha256');
  const start = createHash('sha256');
  let size = 0;
  async function* verified() {
    // USB can take a while to open the destination. Open the local log only
    // when the iterator can catch ENOENT if it disappeared since the scan.
    const input = typeof source === 'string' ? createReadStream(source) : source;
    for await (const chunk of input) {
      if (replaces && size < replaces.bytes) start.update(chunk.subarray(0, replaces.bytes - size));
      size += chunk.length;
      if (size > file.bytes) throw new ChecksumError('File grew during transfer.');
      hash.update(chunk);
      yield chunk;
      progress?.(size);
    }
    if (size !== file.bytes || hash.digest('hex') !== file.hash)
      throw new ChecksumError('Incomplete file or checksum mismatch.');
  }
  // Opened first: a stream opens its file later, which could be after a
  // failure had already cleaned up.
  const out = await fs.open(tmp, 'wx');
  try {
    await pipeline(verified(), out.createWriteStream(), { signal });
    signal.throwIfAborted();
    if (replaces) {
      if (size <= replaces.bytes || start.digest('hex') !== replaces.hash)
        throw new ChecksumError('A different log by this name is already here. Both were kept.');
      // Windows won't replace a file that's open. It's usually only being
      // copied to another store or read for a report, so wait for that.
      for (const ms of [...replaceWaits, 0]) {
        // It may have been pulled again from the robot meanwhile.
        if ((await digest(target, signal).catch(() => '')) !== replaces.hash)
          throw new ChecksumError('The shorter copy changed during the transfer. Refresh the library.');
        try {
          return await publishFile(tmp, target, file.bytes);
        } catch (e) {
          if (!['EPERM', 'EBUSY', 'EACCES'].includes((e as NodeJS.ErrnoException).code ?? '')) throw e;
          if (!ms) throw new LogFileError('The shorter copy is in use. Close it and try again.');
        }
        await wait(ms, undefined, { signal });
      }
    }
    if (
      await fs.lstat(target).then(
        () => true,
        (e: NodeJS.ErrnoException) => {
          if (e.code === 'ENOENT') return false;
          throw e;
        }
      )
    ) {
      // The same log came another way meanwhile.
      if ((await digest(target, signal)) === file.hash) return;
      throw new LogFileError('A different file by this name already exists here. Both were kept.');
    }
    await publishFile(tmp, target, file.bytes);
  } finally {
    await out.close().catch(() => {});
    await fs.rm(tmp, { force: true }).catch(() => {});
  }
}
