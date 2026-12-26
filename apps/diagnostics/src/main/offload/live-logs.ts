// Which of the robot's logs are still being written. Those are fetched only
// when the robot connects or someone asks, and aren't pushed to Drive by
// themselves: each push would be another, slightly longer, copy.
//
// A log is taken to be finished once a newer one has taken its place (the
// robot's code or the robot restarted), or once it's stopped growing. A
// robot that's gone away settles it too (offload-service.ts): what's here is
// then the best there is.

import { extname, posix } from 'node:path';

import { clearableExtensions } from './clear';
import type { OffloadIndex } from './offload-index';
import type { FileReader, FoundFile } from './readers';

// A log that hasn't changed for this long, while watched, isn't being written.
export const settledMs = 2 * 60 * 1000;

const isLog = (name: string) => clearableExtensions.includes(extname(name).toLowerCase());
export const stampOf = (file: FoundFile) => `${file.size}|${file.modified.getTime()}`;

export class LiveWatch {
  private seen = new Map<string, { stamp: string; since: number; grew: boolean }>();

  // The robot went away: it may be another one, or have restarted, next time.
  reset() {
    this.seen.clear();
  }

  // The paths of the logs still being written, of every log the robot has
  // now. `roots` are its log folders.
  look(files: FoundFile[], roots: string[], now = Date.now()): Set<string> {
    const logs = files.filter((file) => isLog(file.name));
    const before = this.seen;
    this.seen = new Map(logs.map((file) => {
      const stamp = stampOf(file);
      const last = before.get(file.path);
      return [file.path, last?.stamp === stamp ? { ...last, grew: false } : { stamp, since: now, grew: !!last }];
    }));

    // The newest data log, and the newest Hoot session (its logs are written
    // together, one for each bus), are the ones that could be.
    const newest = new Set<string>();
    for (const extension of clearableExtensions) {
      const kind = logs.filter((file) => extname(file.name).toLowerCase() === extension);
      const latest = Math.max(...kind.map((file) => file.modified.getTime()));
      for (const file of kind.filter((f) => f.modified.getTime() === latest)) {
        newest.add(file.path);
        const folder = posix.dirname(file.path);
        if (extension === '.hoot' && !roots.includes(folder)) {
          for (const other of kind) if (posix.dirname(other.path) === folder) newest.add(other.path);
        }
      }
    }
    // One that's grown since the last look is too, whatever the times say:
    // the robot's clock may not be set. But not if another data log or Hoot
    // session has started since that look: it grew before the restart, and
    // is finished.
    const started = (file: FoundFile) => {
      const extension = extname(file.name).toLowerCase();
      const writtenWith = (other: FoundFile) => other.path === file.path ||
        (extension === '.hoot' && posix.dirname(other.path) === posix.dirname(file.path));
      return logs.some((other) => !before.has(other.path) && extname(other.name).toLowerCase() === extension && !writtenWith(other));
    };
    return new Set(logs.filter((file) => {
      const { since, grew } = this.seen.get(file.path)!;
      return (newest.has(file.path) && now - since < settledMs) || (grew && !started(file));
    }).map((file) => file.path));
  }
}

// Every log on the robot, once each (/u can be a link to another of its folders).
export async function listLogs(reader: FileReader, roots: string[]): Promise<FoundFile[]> {
  const files: FoundFile[] = [];
  const seen = new Set<string>();
  for (const root of roots) {
    const real = await reader.realpath(root);
    if (real === null || seen.has(real)) continue;
    seen.add(real);
    await reader.walk(root, clearableExtensions, 2, (found) => { files.push(...found); });
  }
  if (!reader.connected) throw new Error('Lost the connection to the robot.');
  return files;
}

// Notes in the index which fetched logs are still being written. `complete`
// is whether all of the robot's logs were seen: if so, a log that isn't one
// of `live` is finished, unless it's one of `more`: the robot has more of it
// than was fetched, so what's here isn't worth pushing yet. Says whether anything changed, and whether any is
// now finished.
export function markLive(index: OffloadIndex, robot: string, live: Set<string>, complete: boolean, more = new Set<string>()): { changed: boolean; finished: boolean } {
  let changed = false;
  let finished = false;
  for (const file of Object.values(index.files)) {
    if (file.origin !== 'robot') continue;
    if (file.robot === robot && live.has(file.originPath)) {
      if (!file.live) changed = file.live = true;
    } else if (file.live && complete && !(file.robot === robot && more.has(file.originPath))) {
      delete file.live;
      changed = finished = true;
    }
  }
  return { changed, finished };
}

// The fetched logs still being written: where each is, and when it was
// last fetched.
export function liveIn(index: OffloadIndex): Map<string, string> {
  return new Map(Object.values(index.files).filter((file) => file.live).map((file) => [file.localPath, file.offloadedAt]));
}
