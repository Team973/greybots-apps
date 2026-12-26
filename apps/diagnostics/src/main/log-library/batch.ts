// Copies several files to or from one store, a few at a time, with their
// progress for the window and each step in the transfer log. What to copy is
// the planner's to say (sync/planner.ts).

import { driveWorkerCount } from '@shared/settings';
import type { ActiveFile, TransferProgress } from '@shared/log-library';
import type { IoLogInput } from '@shared/io-log';
import { LogFileError } from './files';

// Only report error codes from known sources. Never write raw network errors,
// response bodies, user filenames, local paths or upload session URLs.
export class DriveError extends Error {
  constructor(
    message: string,
    readonly diagnostic: string
  ) {
    super(message);
  }
}
export function failureCode(error: unknown) {
  if (error instanceof DriveError) return error.diagnostic;
  if (error instanceof LogFileError) return error.message;
  if (error instanceof Error) {
    const code = (error as NodeJS.ErrnoException).code ?? (error.cause as NodeJS.ErrnoException | undefined)?.code;
    if (typeof code === 'string' && /^(E[A-Z0-9_]+|UND_ERR_[A-Z_]+)$/.test(code)) return code;
    if (error.name === 'AbortError' || error.name === 'TimeoutError') return error.name;
    if (error.message === 'fetch failed') return 'Network request failed';
  }
  return 'Operation failed';
}
// What went wrong, for the window. Only Drive is reached over fetch, which
// says no more than that it failed.
export const problemText = (error: unknown) => {
  const { name, message } = error as Error;
  return message === 'fetch failed' || name === 'TimeoutError' ? "Couldn't reach Google Drive. Is this computer online?" : message;
};
// The next file may well be fine. Anything else (a full disk, a rate-limited
// service) would fail for each of them.
export const isFileFault = (error: unknown) =>
  error instanceof LogFileError || ['ENOENT', 'EISDIR'].includes((error as NodeJS.ErrnoException)?.code ?? '');

type Update = (bytes: number, stage?: string) => void;
export interface BatchOptions<T> {
  store: TransferProgress['store'];
  direction: TransferProgress['direction'];
  automatic: boolean;
  files: T[];
  // Logs left out of it, and why.
  skipped?: number;
  unavailable?: number;
  held?: number;
  signal: AbortSignal;
  publish(progress: TransferProgress): void;
  log(entry: IoLogInput): void;
  copy(file: T, update: Update): Promise<void>;
  // Uploads at once, and to be told when that's changed.
  uploadWorkers?: number;
  watchWorkers?(resize: (count: number) => void): () => void;
  // Whether a file's still to be copied, asked as it's about to be.
  claim?(file: T): boolean;
  // Whether to leave the rest for now: they're planned again.
  yields?(): boolean;
}

export async function runBatch<T extends { name: string; bytes: number }>(options: BatchOptions<T>): Promise<TransferProgress> {
  const { store, direction, automatic, files: batch, signal, publish, log, copy } = options;
  const p: TransferProgress = {
    store,
    direction,
    automatic,
    status: 'running',
    total: batch.length,
    completed: 0,
    skipped: options.skipped ?? 0,
    unavailable: options.unavailable ?? 0,
    held: options.held ?? 0,
    failed: 0,
    errors: [],
    active: [],
    started: Date.now(),
    completedBytes: 0,
    elapsedMs: 0,
    updated: new Date().toISOString()
  };
  const uploading = store === 'drive' && direction === 'push';
  let workers = uploading ? driveWorkerCount(options.uploadWorkers) : 1;
  publish(p);
  const op = store + ' ' + direction;
  log({
    area: 'library',
    op: op + ' queue',
    outcome: batch.length ? 'ok' : 'skip',
    message:
      (automatic ? 'automatic' : 'manual') +
      ', ' +
      batch.length +
      ' queued, ' +
      p.skipped +
      ' already present, ' +
      p.unavailable +
      ' unavailable, ' +
      (p.held ? p.held + ' still being written, ' : '') +
      workers +
      ' worker(s)'
  });
  // Claim one file synchronously before each await. All workers share
  // cancellation and stop scheduling new files on a batch-wide error.
  let nextIndex = 0;
  let halted = false;
  let yielded = false;
  const canStart = () => {
    if (signal.aborted || halted || yielded || nextIndex >= batch.length || p.active.length >= workers) return false;
    if (nextIndex > 0 && options.yields?.()) yielded = true;
    return !yielded;
  };
  async function worker() {
    // Reducing the limit retires excess workers at file boundaries.
    while (canStart()) {
      const i = nextIndex++;
      const f = batch[i];
      if (options.claim && !options.claim(f)) {
        p.skipped++;
        p.total--;
        continue;
      }
      const active: ActiveFile = { index: i + 1, name: f.name, bytes: 0, size: f.bytes, stage: 'prepare' };
      p.active.push(active);
      publish(p);
      const started = Date.now();
      const label = op + ' ' + (i + 1) + '/' + batch.length;
      log({ area: 'library', op: label, outcome: 'ok', message: 'started', bytes: f.bytes });
      try {
        await copy(f, (bytes, next) => {
          active.bytes = bytes;
          if (next && active.stage !== next) {
            active.stage = next;
            log({ area: 'library', op: label, outcome: 'ok', message: active.stage, bytes });
          } else if (!next && active.stage === 'upload chunk') {
            log({ area: 'library', op: label, outcome: 'ok', message: 'chunk acknowledged', bytes });
          }
          publish(p);
        });
        p.completed++;
        p.completedBytes += f.bytes;
        log({
          area: 'library',
          op: label,
          outcome: 'ok',
          bytes: f.bytes,
          ms: Date.now() - started,
          message: 'published'
        });
      } catch (e) {
        if (signal.aborted) return;
        p.failed++;
        const failure = f.name + ' · ' + problemText(e);
        if (p.errors.length < 5) p.errors.push(failure);
        else p.errors[4] = failure;
        log({
          area: 'library',
          op: label,
          outcome: 'fail',
          bytes: active.bytes,
          ms: Date.now() - started,
          message: active.stage + ' · ' + failureCode(e)
        });
        // Continue on file-specific failures. Don't hammer a full disk or a
        // rate-limited service with every remaining file in a large archive.
        if (!isFileFault(e)) halted = true;
      } finally {
        p.active.splice(p.active.indexOf(active), 1);
        publish(p);
      }
    }
  }
  // Each worker claims a slot synchronously before it waits for network I/O.
  // An increase can therefore fill free slots even if all uploads are blocked.
  const pending: Promise<void>[] = [];
  function fillSlots() {
    while (canStart()) pending.push(worker());
  }
  const unsubscribe =
    uploading && options.watchWorkers
      ? options.watchWorkers((value) => {
          const limit = driveWorkerCount(value);
          if (limit === workers || signal.aborted || halted) return;
          workers = limit;
          log({ area: 'library', op: 'drive push workers', outcome: 'ok', message: String(workers) });
          fillSlots();
        })
      : undefined;
  try {
    fillSlots();
    // Include workers started while we were waiting on the previous group.
    while (pending.length) await Promise.all(pending.splice(0));
    signal.throwIfAborted();
  } finally {
    unsubscribe?.();
    // What's left goes in the next batch, which counts it.
    if (yielded) p.total = p.completed + p.failed;
    p.status = signal.aborted ? 'cancelled' : halted ? 'stopped' : 'completed';
    p.elapsedMs = Date.now() - p.started;
    p.updated = new Date().toISOString();
    publish(p);
    log({
      area: 'library',
      op: op + ' ' + p.status,
      outcome: p.failed ? 'fail' : signal.aborted ? 'skip' : 'ok',
      message:
        p.completed + ' published, ' + p.failed + ' failed, ' + (p.total - p.completed - p.failed) + ' remaining'
    });
  }
  return p;
}
