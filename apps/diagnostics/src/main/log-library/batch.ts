import type { TransferProgress } from '@shared/log-library';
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
  copy: (file: RecordFile, update: Update) => Promise<void>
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
    current: '',
    bytes: 0,
    size: 0,
    updated: new Date().toISOString()
  };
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
      ' unavailable'
  });
  try {
    for (const [i, f] of batch.entries()) {
      signal.throwIfAborted();
      p.current = f.name;
      p.size = f.bytes;
      p.bytes = 0;
      const started = Date.now();
      const label = op + ' ' + (i + 1) + '/' + batch.length;
      let stage = 'prepare';
      p.stage = stage;
      log({ area: 'library', op: label, outcome: 'ok', message: 'started', bytes: f.bytes });
      try {
        await copy(f, (bytes, next) => {
          p.bytes = bytes;
          if (next && stage !== next) {
            stage = next;
            p.stage = stage;
            log({ area: 'library', op: label, outcome: 'ok', message: stage, bytes });
          } else if (!next && stage === 'upload chunk') {
            log({ area: 'library', op: label, outcome: 'ok', message: 'chunk acknowledged', bytes });
          }
        });
        p.completed++;
        log({
          area: 'library',
          op: label,
          outcome: 'ok',
          bytes: f.bytes,
          ms: Date.now() - started,
          message: 'published'
        });
      } catch (e) {
        signal.throwIfAborted();
        p.failed++;
        const failure = f.name + ' · ' + (e as Error).message;
        if (p.errors.length < 5) p.errors.push(failure);
        else p.errors[4] = failure;
        log({
          area: 'library',
          op: label,
          outcome: 'fail',
          bytes: p.bytes,
          ms: Date.now() - started,
          message: stage + ' · ' + failureCode(e)
        });
        // Continue on file-specific failures. Don't hammer a full disk or a
        // rate-limited service with every remaining file in a large archive.
        if (
          !(e instanceof LogFileError) &&
          !['ENOENT', 'EISDIR'].includes((e as NodeJS.ErrnoException).code ?? '')
        ) {
          p.status = 'stopped';
          break;
        }
      }
    }
    if (p.status === 'running') p.status = 'completed';
  } finally {
    if (signal.aborted) p.status = 'cancelled';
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
