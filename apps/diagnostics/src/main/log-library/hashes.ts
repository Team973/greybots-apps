// index/hashes.json: the SHA-256 of each log on this computer and on the USB
// folders it's been used with, so they aren't all read again every launch.
//
// A log is known by where it is, its size and its modified time. On this
// computer that's its path in the data folder; on USB, its folder's ID
// (usb-memory.ts) and the path inside, since where a stick is mounted
// changes. This only decides what to copy: each copy is checked against its
// hash as it's made, so a wrong one here fails a copy, and is forgotten.

import { promises as fs, type Stats } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { digest } from './files';

interface Known {
  bytes: number;
  modified: number;
  hash: string;
}

const sha256 = /^[a-f0-9]{64}$/;
const isKnown = (value: unknown): value is Known => {
  const known = value as Known | null;
  return !!known && typeof known.bytes === 'number' && typeof known.modified === 'number' && sha256.test(known.hash);
};

export const localPlace = 'local|';
export const usbPlace = (folderId: string) => `usb:${folderId}|`;

// During a scan, saved this often: a first one can take minutes, and quitting
// part way shouldn't mean starting over.
const saveIntervalMs = 5000;

const unplacedStamp = (stat: Stats) => [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join('/');

export class Hashes {
  // By place and path.
  private files = new Map<string, Known>();
  // Whether one log is the start of another (versions.ts), by their hashes.
  // That takes reading them too, and is as true next launch.
  readonly compared = new Map<string, boolean>();
  // Logs on a drive without an ID: only while the app's open, and only if
  // nothing at all about the file has changed.
  private unplaced = new Map<string, { stamp: string; hash: string }>();
  // Which entry each file looked at has, by its full path.
  private keys = new Map<string, string>();
  private seen = new Set<string>();
  private dirty = false;
  private savedCompared = 0;
  private savedAt = Date.now();

  private constructor(readonly directory: string) {}

  static async load(dataDirectory: string): Promise<Hashes> {
    const hashes = new Hashes(dataDirectory);
    try {
      const raw = JSON.parse(await fs.readFile(hashes.path, 'utf-8'));
      if (raw?.version === 1) {
        for (const [key, value] of Object.entries(raw.files ?? {})) if (isKnown(value)) hashes.files.set(key, value);
        for (const [key, value] of Object.entries(raw.compared ?? {})) {
          if (typeof value === 'boolean') hashes.compared.set(key, value);
        }
      }
    } catch {
      // None yet, or unreadable: the logs are read again.
    }
    hashes.savedCompared = hashes.compared.size;
    return hashes;
  }

  private get path() {
    return join(this.directory, 'index', 'hashes.json');
  }

  // A log's details, read only if it isn't known as it is now. `place` is
  // null on a drive without an ID, and `inside` the log's path in the place.
  async details(path: string, place: string | null, inside: string, signal: AbortSignal) {
    const stat = await fs.lstat(path);
    if (!stat.isFile()) throw Error('Expected a regular file.');
    let hash: string;
    if (place === null) {
      const stamp = unplacedStamp(stat);
      const known = this.unplaced.get(path);
      hash = known?.stamp === stamp ? known.hash : await digest(path, signal);
      if (this.unplaced.size > 20000) this.unplaced.clear();
      this.unplaced.set(path, { stamp, hash });
    } else {
      const key = place + inside;
      this.keys.set(path, key);
      this.seen.add(key);
      const known = this.files.get(key);
      if (known && known.bytes === stat.size && known.modified === stat.mtimeMs) {
        hash = known.hash;
      } else {
        hash = await digest(path, signal);
        this.files.set(key, { bytes: stat.size, modified: stat.mtimeMs, hash });
        this.dirty = true;
        // One that fails is tried again at the end of the scan.
        if (Date.now() - this.savedAt >= saveIntervalMs) await this.save().catch(() => {});
      }
    }
    return { name: basename(path), bytes: stat.size, hash, recorded: stat.mtime.toISOString() };
  }

  // A log's hash if it's known as it is now, without reading it.
  known(path: string, place: string | null, inside: string, stat: Stats): string | undefined {
    if (place === null) {
      const known = this.unplaced.get(path);
      return known?.stamp === unplacedStamp(stat) ? known.hash : undefined;
    }
    const key = place + inside;
    this.keys.set(path, key);
    this.seen.add(key);
    const known = this.files.get(key);
    return known && known.bytes === stat.size && known.modified === stat.mtimeMs ? known.hash : undefined;
  }

  // One just written, whose hash was checked as it was.
  learned(path: string, place: string | null, inside: string, stat: Stats, hash: string) {
    if (place === null) {
      this.unplaced.set(path, { stamp: unplacedStamp(stat), hash });
      return;
    }
    const key = place + inside;
    this.keys.set(path, key);
    this.seen.add(key);
    this.files.set(key, { bytes: stat.size, modified: stat.mtimeMs, hash });
    this.dirty = true;
  }

  // A scan of this place is starting.
  startScan(place: string) {
    for (const key of this.seen) if (key.startsWith(place)) this.seen.delete(key);
  }

  // All of a place has been scanned: what wasn't there is gone.
  scanned(place: string) {
    for (const key of this.files.keys()) {
      if (key.startsWith(place) && !this.seen.has(key)) {
        this.files.delete(key);
        this.dirty = true;
      }
    }
  }

  // A copy of this file didn't match its hash: read it next time.
  forget(path: string) {
    this.unplaced.delete(path);
    const key = this.keys.get(path);
    if (key && this.files.delete(key)) this.dirty = true;
  }

  async save(): Promise<void> {
    if (!this.dirty && this.compared.size === this.savedCompared) return;
    this.savedAt = Date.now();
    const compared = this.compared.size;
    const text = JSON.stringify({ version: 1, files: Object.fromEntries(this.files), compared: Object.fromEntries(this.compared) }, null, 1);
    this.dirty = false;
    try {
      // Not the data folder itself: it may be on a disk that isn't connected.
      await fs.mkdir(dirname(this.path)).catch((e: NodeJS.ErrnoException) => {
        if (e.code !== 'EEXIST') throw e;
      });
      await fs.writeFile(`${this.path}.tmp`, text, 'utf-8');
      await fs.rename(`${this.path}.tmp`, this.path);
      this.savedCompared = compared;
    } catch (error) {
      this.dirty = true;
      throw error;
    }
  }
}
