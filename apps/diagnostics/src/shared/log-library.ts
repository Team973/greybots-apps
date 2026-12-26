import { parseLogName } from './offload';

export type Source = 'local' | 'drive' | 'robot' | 'usb';
export type Destination = 'drive' | 'usb';
export interface StoreOptions {
  robot: boolean;
  usb: boolean;
  drive: boolean;
  drivePull: boolean;
  drivePush: boolean;
  usbPush: boolean;
}
export const defaults: StoreOptions = {
  robot: true,
  usb: true,
  drive: false,
  drivePull: false,
  drivePush: false,
  usbPush: false
};
export interface LogEntry {
  key: string;
  name: string;
  bytes: number;
  robot: string;
  recorded: string;
  session?: string;
  copies: Source[];
  // Stores that only have a shorter version of it: downloaded while the
  // robot was still writing it.
  older?: Source[];
  // When it was last fetched, if the robot is still writing it.
  live?: string;
  hash?: string;
  // Why it isn't being copied to a store that should have it, by store.
  waiting?: Partial<Record<Source, string>>;
  // How it stands with each store but this computer. None if it's in both,
  // or in one and not wanted in the other.
  sync?: Partial<Record<Source, RowSync>>;
}
export interface RowSync {
  // To be copied from there or to there, now or once `why` is over; not yet
  // known; stuck until someone does something about `why`; or left on the
  // robot (too old, or not named).
  status: 'pull' | 'push' | 'checking' | 'stuck' | 'left';
  why?: string;
}

// A store's card in the library: each log counted once.
export interface StoreCounts {
  inSync: number;
  pull: number;
  push: number;
  checking: number;
  left: number;
  // Not being copied: that direction's off, or it was deleted on purpose.
  onlyHere: number;
  onlyThere: number;
  stuck: LogEntry[];
  // Why some of what's pending is waiting, and which.
  waiting: { why: string; names: string[] }[];
}
export function storeCounts(files: LogEntry[], store: Source): StoreCounts {
  const counts: StoreCounts = { inSync: 0, pull: 0, push: 0, checking: 0, left: 0, onlyHere: 0, onlyThere: 0, stuck: [], waiting: [] };
  for (const file of files) {
    const sync = file.sync?.[store];
    const [here, there] = [file.copies.includes('local'), file.copies.includes(store)];
    if (sync?.status === 'stuck') counts.stuck.push(file);
    else if (sync) {
      counts[sync.status] += 1;
      if (!sync.why || sync.status === 'left') continue;
      const same = counts.waiting.find((w) => w.why === sync.why);
      if (same) same.names.push(file.name);
      else counts.waiting.push({ why: sync.why, names: [file.name] });
    } else if (here && there) counts.inSync += 1;
    else if (here) counts.onlyHere += 1;
    else if (there) counts.onlyThere += 1;
  }
  return counts;
}
export type TransferIndicator = 'idle' | 'running' | 'complete' | 'attention' | 'cancelled';
export const transferIcons: Record<TransferIndicator, string> = {
  idle: '',
  running: '⏳',
  complete: '✅',
  attention: '⚠️',
  cancelled: '⏹️'
};
export function batchIndicator(p: TransferProgress): TransferIndicator {
  if (p.status === 'running') return 'running';
  if (p.failed || p.unavailable || p.status === 'stopped') return 'attention';
  return p.status === 'cancelled' ? 'cancelled' : 'complete';
}
export interface ActiveFile {
  index: number;
  name: string;
  stage: string;
  bytes: number;
  size: number;
}
export interface TransferProgress {
  store: Destination;
  direction: 'pull' | 'push';
  automatic: boolean;
  status: 'running' | 'completed' | 'cancelled' | 'stopped';
  total: number;
  completed: number;
  skipped: number;
  unavailable: number;
  // Left for now: the robot is still writing them.
  held: number;
  failed: number;
  errors: string[];
  active: ActiveFile[];
  started: number;
  completedBytes: number;
  elapsedMs: number;
  updated: string;
}
export interface LibraryState {
  transfers: TransferProgress[];
  files: LogEntry[];
  options: StoreOptions;
  directory: string;
  usbFolder: string;
  robotHost: string;
  account: string;
  persistent: boolean;
  folder: string;
  writable: boolean;
  busy: string;
  driveActivity?: 'scan' | 'pull' | 'push';
  errors: Partial<Record<Source, string>>;
  checked: Partial<Record<Source, string>>;
  connected: Partial<Record<Source, boolean>>;
  // Being listed now.
  scanning: Partial<Record<Source, ScanProgress>>;
}
// How far a scan's got, for a store that's read a folder at a time.
export interface ScanProgress {
  folder?: number;
  folders?: number;
  logs?: number;
}
export type LibraryAction =
  // Whether to stay signed in after the app closes.
  | { kind: 'signIn'; stay: boolean }
  | { kind: 'signOut' | 'usbFolder' | 'open' }
  // Looks in one store again, or all of them.
  | { kind: 'refresh'; store?: Source }
  // One store's transfers, or everything that's going.
  | { kind: 'cancel'; store?: Destination }
  | { kind: 'folder'; value: string }
  | { kind: 'option'; key: keyof StoreOptions; value: boolean }
  | { kind: 'transfer'; store: Destination; direction: 'pull' | 'push'; keys: string[] };

export const logPattern = /\.(wpilog|hoot|dslog|dsevents)$/i;
export function groupInfo(file: LogEntry) {
  const name = file.name.replace(/^(Copy of )+/i, '');
  const { match, recorded } = parseLogName(name);
  const date =
    recorded?.toISOString().slice(0, 10) ?? name.match(/\d{4}-\d\d-\d\d/)?.[0] ?? file.recorded.slice(0, 10);
  const year = date.slice(0, 4);
  const event = match?.event.toUpperCase() || 'Other logs';
  const label = match ? match.type[0].toUpperCase() + match.type.slice(1) + ' ' + match.number : name;
  const key = JSON.stringify([year, event, file.robot, match ? label : file.session || file.key]);
  return { key, year, event, label, date };
}
