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
  uploadWorkers = 1
) {
  const source = direction === 'pull' ? store : 'local';
  const target = direction === 'pull' ? 'local' : store;
  const batch: RecordFile[] = [];
  let skipped = 0,
    unavailable = 0;
  for (const key of keys ? new Set(keys) : records.keys()) {
    const file = records.get(key);
    if (!file?.[source] || !file.bytes) {
      if (keys) unavailable++;
      continue;
    }
    if (file[target]) skipped++;
    else batch.push(file);
  }
  if (!keys && !batch.length) return;
  const p: TransferProgress = {
    store,
    direction,
    automatic: !keys,
    status: 'running',
    total: batch.length,
    completed: 0,
    skipped,
    unavailable,
    failed: 0,
    errors: [],
    active: [],
    started: Date.now(),
    completedBytes: 0,
    elapsedMs: 0,
    updated: new Date().toISOString()
  };
  const workers = store === 'drive' && direction === 'push' ? driveWorkerCount(uploadWorkers) : 1;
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
      workers +
      ' worker(s)'
  });
  // Claim one file synchronously before each await. All workers share
  // cancellation and stop scheduling new files on a batch-wide error.
  let nextIndex = 0;
  let halted = false;
  async function worker() {
    while (!signal.aborted && !halted && nextIndex < batch.length) {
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
  try {
    // Keep the operation lock until every in-flight request has settled.
    await Promise.all(Array.from({ length: Math.min(workers, batch.length) }, worker));
    signal.throwIfAborted();
  } finally {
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
