import { promises as fs } from 'node:fs';
import { join, resolve } from 'node:path';

import type { OffloadedFile } from '@shared/offload';

// index/offloaded.json: every file offloaded so far, and any download that
// was cut off, so the next run can skip the first and finish the second.
//
// This module is its only owner. Downloads, imports and deletions can go on
// at once, so they all change the one copy kept in memory here, and it's
// written in order. Nobody else reads or writes the file.
export interface PartialDownload {
  size: number;
  modified: string;
}

export interface OffloadIndex {
  version: 1;
  files: Record<string, OffloadedFile>;
  partials: Record<string, PartialDownload>;
}

// One key per copy: where it came from, and where it was put (which says
// which robot, and which day).
export function indexKey(origin: OffloadedFile['origin'], originPath: string, localPath: string): string {
  return `${origin}|${originPath}|${localPath}`;
}

const emptyIndex = (): OffloadIndex => ({ version: 1, files: {}, partials: {} });

const indexPath = (dataDirectory: string) => join(dataDirectory, 'index', 'offloaded.json');

// Written at most this often while changes keep coming, and once at the end.
// Rewriting it after every file got slow with hundreds of files. If the app
// stops in between, the next run finds the files on disk by size, and
// restarts any download it can't tell was in progress.
const writeIntervalMs = 1000;

async function readIndex(path: string): Promise<OffloadIndex> {
  let text: string;
  try {
    text = await fs.readFile(path, 'utf-8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return emptyIndex();
  }

  try {
    const raw = JSON.parse(text);
    if (raw && raw.version === 1 && typeof raw.files === 'object' && typeof raw.partials === 'object') return raw;
  } catch {
    // Falls through to starting over.
  }
  // Unreadable, or from a newer version of the app: kept aside, and a new
  // one started. Nothing is lost: files already in logs/ are recognized by
  // their size and not pulled again.
  await fs.rename(path, `${path}.${Date.now()}.unreadable`).catch(() => {});
  return emptyIndex();
}

// Which version of the file this is: each write is a new file, renamed over.
async function stampOf(path: string): Promise<string> {
  try {
    const stat = await fs.stat(path);
    return [stat.ino, stat.size, stat.mtimeMs].join('/');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return 'none';
  }
}

// The index of one data folder. Everyone gets the same `index`. Change it in
// place and call `writer.changed()` before any await, and `writer.flush()`
// when done: it resolves once every change so far is on disk, or throws.
export interface IndexStore {
  readonly index: OffloadIndex;
  readonly writer: { changed(): void; flush(): Promise<void> };
}

function createStore(dataDirectory: string) {
  const path = indexPath(dataDirectory);
  const index = emptyIndex();
  let dirty = false;
  let lastWrite = 0;
  // The version of the file that `index` matches, if nothing's changed since.
  let stamp = '';
  // Reads and writes of the file, one at a time.
  let queue: Promise<unknown> = Promise.resolve();
  const inTurn = (work: () => Promise<void>): Promise<void> => {
    const done = queue.then(work);
    queue = done.catch(() => {});
    return done;
  };

  // The file can change without the app: a data folder restored from a
  // backup, or moved away. Changes not written yet win over that.
  const refresh = () => inTurn(async () => {
    if (dirty) return;
    const now = await stampOf(path);
    if (now === stamp) return;
    const read = await readIndex(path);
    if (dirty) return;
    Object.assign(index, read);
    stamp = now;
  });

  const flush = () => inTurn(async () => {
    if (!dirty) return;
    dirty = false;
    lastWrite = Date.now();
    try {
      // Written aside and renamed over, like the settings, so a crash can't
      // leave half an index.
      const text = JSON.stringify(index, null, 2);
      await fs.mkdir(join(dataDirectory, 'index'), { recursive: true });
      await fs.writeFile(`${path}.tmp`, text, 'utf-8');
      const written = await stampOf(`${path}.tmp`);
      await fs.rename(`${path}.tmp`, path);
      stamp = written;
    } catch (error) {
      // Still to be written, by the next flush.
      dirty = true;
      throw error;
    }
  });

  const changed = () => {
    dirty = true;
    // A failed write here shows up in the final flush.
    if (Date.now() - lastWrite >= writeIntervalMs) flush().catch(() => {});
  };

  const store: IndexStore = { index, writer: { changed, flush } };
  return { store, refresh };
}

const stores = new Map<string, ReturnType<typeof createStore>>();

export async function openIndexStore(dataDirectory: string): Promise<IndexStore> {
  const key = resolve(dataDirectory);
  let entry = stores.get(key);
  if (!entry) stores.set(key, (entry = createStore(key)));
  await entry.refresh();
  return entry.store;
}

// To look at, not to change.
export const loadIndex = async (dataDirectory: string): Promise<OffloadIndex> => (await openIndexStore(dataDirectory)).index;
