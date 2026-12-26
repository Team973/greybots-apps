import { recording } from '../performance/recorder';
import type { Work } from '../sync/engine';
import type { Task } from '../sync/planner';

// Keep the synchronous claim loop identical in the worker and the saturation fixture.
export function claimUsbFiles<T extends { key: string }>(all: T[], wanted: Map<string, Task>, work: Work) {
  const finish = recording?.batch(all.length);
  const files = all.filter(({ key }) => work.claim(wanted.get(key)!));
  finish?.(files.length);
  return files;
}
