// The latest transfer each way between this computer and USB or Drive, for
// the window.

import type { TransferProgress } from '@shared/log-library';
import { stateChanged } from '../sync/publisher';

let transfers: TransferProgress[] = [];
export const libraryTransfers = () => transfers;

export function showTransfer(progress: TransferProgress) {
  if (transfers[0] !== progress) {
    transfers = [progress, ...transfers.filter((p) => p.store !== progress.store || p.direction !== progress.direction)];
  }
  stateChanged('library');
}

export function forgetTransfers(store?: TransferProgress['store']) {
  transfers = store ? transfers.filter((p) => p.store !== store) : [];
  stateChanged('library');
}

// One that had nothing to copy.
export const emptyTransfer = (
  store: TransferProgress['store'],
  direction: TransferProgress['direction'],
  counts: Partial<TransferProgress>
): TransferProgress => ({
  store,
  direction,
  automatic: false,
  status: 'completed',
  total: 0,
  completed: 0,
  skipped: 0,
  unavailable: 0,
  held: 0,
  failed: 0,
  errors: [],
  active: [],
  started: Date.now(),
  completedBytes: 0,
  elapsedMs: 0,
  updated: new Date().toISOString(),
  ...counts
});
