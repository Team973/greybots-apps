// Runs copies to or from Drive, or to USB, as one batch, and reports how
// each went to the sync.

import type { Destination, TransferProgress } from '@shared/log-library';
import { ioLog } from '../io-log';
import { loadSettings, watchUploadWorkers } from '../settings-store';
import { dispatch, sync, type Work } from '../sync/engine';
import type { CopyTask, Task } from '../sync/planner';
import { storeKey, type Copy, type SyncEvent } from '../sync/state';
import { isFileFault, problemText, runBatch } from './batch';
import { ChecksumError } from './files';
import { forgetHash, pathOf } from './local-store';
import { showTransfer } from './transfers';

export interface CopyJob {
  task: CopyTask;
  copy: Copy;
  // The shorter version there.
  shorter?: Copy;
  name: string;
  bytes: number;
}

// What a request found already there or missing, before anything's copied.
const extra = new Map<number, Partial<TransferProgress>>();
export const countWith = (request: number, counts: Partial<TransferProgress>) => { extra.set(request, counts); };
export const countsOf = (request?: number) => (request === undefined ? undefined : extra.get(request));
export const forgetCounts = (request: number) => { extra.delete(request); };

export async function copyAll(store: Destination, direction: 'pull' | 'push', tasks: Task[], work: Work,
  copyOne: (job: CopyJob, update: (bytes: number, stage?: string) => void) => Promise<void>) {
  const jobs = tasks.flatMap((task): CopyJob[] => {
    const copy = task.kind === 'copy' ? sync.state.copies.get(task.id) : undefined;
    if (task.kind !== 'copy' || !copy) return [];
    return [{ task, copy, name: copy.name, bytes: copy.bytes, shorter: task.replaces ? sync.state.copies.get(task.replaces) : undefined }];
  });
  if (!jobs.length) return;
  const { request } = jobs[0].task;
  const held = request === undefined
    ? sync.current.held.filter((h) => h.to === store && direction === 'push' && (h.reason === 'live' || h.reason === 'downloading')).length
    : 0;
  await runBatch({
    store,
    direction,
    automatic: request === undefined,
    files: jobs,
    held,
    ...countsOf(request),
    signal: work.signal,
    publish: showTransfer,
    log: ioLog,
    uploadWorkers: (await loadSettings()).driveUploadWorkers,
    watchWorkers: watchUploadWorkers,
    claim: (job) => work.claim(job.task),
    yields: work.yields,
    copy: async (job, update) => {
      try {
        await copyOne(job, update);
        // It's working: a wait after an earlier failure is over.
        dispatch({ type: 'done', keys: [job.task.key, storeKey(store)] });
      } catch (thrown) {
        // Its own file missing is that log's fault. Where it's going being
        // gone is the drive's, and it would be for every other log too.
        const { code, path } = thrown as NodeJS.ErrnoException;
        const source = pathOf(job.copy);
        const error = code === 'ENOENT' && path !== source ? Error("The drive or folder it goes to isn't there.", { cause: thrown }) : thrown;
        if (!work.signal.aborted) dispatch(...failed(job, store, error));
        throw error;
      }
    }
  });
}

function failed({ task, copy, shorter }: CopyJob, store: Destination, error: unknown): SyncEvent[] {
  const [message, at] = [problemText(error), Date.now()];
  if (error instanceof ChecksumError) for (const c of [copy, shorter]) if (c) forgetHash(c);
  if (!isFileFault(error)) return [{ type: 'failed', key: storeKey(store), message, retry: 'later', store, at }];
  const events: SyncEvent[] = [{ type: 'failed', key: task.key, message, retry: 'file', at }];
  if ((error as NodeJS.ErrnoException).code === 'ENOENT') events.push({ type: 'changed', store: copy.store });
  return events;
}
