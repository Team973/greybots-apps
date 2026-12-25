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
  hash?: string;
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
  failed: number;
  errors: string[];
  stage?: string;
  current: string;
  bytes: number;
  size: number;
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
}
export type LibraryAction =
  | { kind: 'signIn' | 'signOut' | 'usbFolder' | 'refresh' | 'cancel' }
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
