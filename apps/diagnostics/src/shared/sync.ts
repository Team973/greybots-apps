// What the window shows of logs moving between the robot, this computer, USB
// and Drive. The main process keeps it and sends each change (sync-state);
// the window never asks on a timer.

import type { EventZipStatus } from './event-zip';
import type { ImportStatus } from './import';
import type { LibraryState, LogEntry, TransferIndicator } from './log-library';
import type { OffloadStatus } from './offload';
import type { UsbStatus } from './usb';

export interface SyncView {
  library: LibraryState;
  // The library's table: big, so sent only when it's changed itself.
  files: LogEntry[];
  robot: OffloadStatus;
  usb: UsbStatus;
  imports: ImportStatus;
  zip: EventZipStatus;
  indicator: TransferIndicator;
}

export interface SyncSnapshot {
  version: number;
  view: SyncView;
}

// The parts that changed. Versions go up by one: after a gap, the window
// asks for the whole again.
export interface SyncChange {
  version: number;
  changes: Partial<SyncView>;
}
