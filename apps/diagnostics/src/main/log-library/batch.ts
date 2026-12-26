import { driveWorkerCount } from '@shared/settings';
import type { ActiveFile, TransferProgress } from '@shared/log-library';
import type { IoLogInput } from '@shared/io-log';
import { LogFileError, type RecordFile } from './files';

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

type Update = (bytes: number, stage?: string) => void;
export async function runBatch(
  records: Map<string, RecordFile>,
  store: TransferProgress['store'],
  direction: TransferProgress['direction'],
  keys: string[] | undefined,
  signal: AbortSignal,
  publish: (progress: TransferProgress) => void,
  log: (entry: IoLogInput) => void,
  copy: (file: RecordFile, update: Update) => Promise<void>,
  uploadWorkers = 1,
  watchWorkers?: (resize: (count: number) => void) => () => void,
  // Whether a log's still being written, so not to be pushed by itself:
  // it would be again, slightly longer, each time. One selected is.
  writing?: (file: RecordFile) => boolean
) {
  const source = direction === 'pull' ? store : 'local';
  const target = direction === 'pull' ? 'local' : store;
  const batch: RecordFile[] = [];
  const shorterIn = (key: string) => !!keys && [...records.values()].some((f) => f.longer === key && f[source]);
  let skipped = 0,
    unavailable = 0,
    held = 0;
  for (const key of keys ? new Set(keys) : records.keys()) {
    const file = records.get(key);
    if (!file?.[source] || !file.bytes) {
      // Selected as its longest version, which is already where it's going:
      // the source only has a shorter one.
      if (file?.[target] && shorterIn(file.key)) skipped++;
      else if (keys) unavailable++;
      continue;
    }
    // The start of a longer version that's there already, or on its way.
    const longer = file.longer ? records.get(file.longer) : undefined;
    if (file[target] || longer?.[target] || longer?.[source]) skipped++;
    else if (!keys && direction === 'push' && writing?.(file)) held++;
    else batch.push(file);
  }
  const p: TransferProgress = {
    store,
    direction,
    automatic: !keys,
    status: 'running',
    total: batch.length,
    completed: 0,
    skipped,
    unavailable,
    held,
    failed: 0,
    errors: [],
    active: [],
    started: Date.now(),
    completedBytes: 0,
    elapsedMs: 0,
    updated: new Date().toISOString()
  };
  const uploading = store === 'drive' && direction === 'push';
  let workers = uploading ? driveWorkerCount(uploadWorkers) : 1;
  publish(p);
  const op = store + ' ' + direction;
  log({
    area: 'library',
    op: op + ' queue',
    outcome: batch.length ? 'ok' : 'skip',
    message:
      (keys ? 'manual' : 'automatic') +
      ', ' +
      batch.length +
      ' queued, ' +
      skipped +
      ' already present, ' +
      unavailable +
      ' unavailable, ' +
      (held ? held + ' still being written, ' : '') +
      workers +
      ' worker(s)'
  });
  // Claim one file synchronously before each await. All workers share
  // cancellation and stop scheduling new files on a batch-wide error.
  let nextIndex = 0;
  let halted = false;
  const canStart = () => !signal.aborted && !halted && nextIndex < batch.length && p.active.length < workers;
  async function worker() {
    // Reducing the limit retires excess workers at file boundaries.
    while (canStart()) {
      const i = nextIndex++;
      const f = batch[i];
      const active: ActiveFile = { index: i + 1, name: f.name, bytes: 0, size: f.bytes, stage: 'prepare' };
      p.active.push(active);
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
        const failure = f.name + ' · ' + (e as Error).message;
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
        if (
          !(e instanceof LogFileError) &&
          !['ENOENT', 'EISDIR'].includes((e as NodeJS.ErrnoException).code ?? '')
        ) {
          halted = true;
        }
      } finally {
        p.active.splice(p.active.indexOf(active), 1);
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
    uploading && watchWorkers
      ? watchWorkers((value) => {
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
    p.status = signal.aborted ? 'cancelled' : halted ? 'stopped' : 'completed';
    p.elapsedMs = Date.now() - p.started;
    p.updated = new Date().toISOString();
    log({
      area: 'library',
      op: op + ' ' + p.status,
      outcome: p.failed ? 'fail' : signal.aborted ? 'skip' : 'ok',
      message:
        p.completed + ' published, ' + p.failed + ' failed, ' + (p.total - p.completed - p.failed) + ' remaining'
    });
  }
}
