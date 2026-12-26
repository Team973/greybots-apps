// What the window can ask the main process to do. The preload script exposes
// one function per entry as `window.diagnostics`; the main process handles
// each on the channel of the same name.

import type { AccountStatus } from './account';
import type { HootLogStatus, HootProgress, OwletStatus } from './hoot';
import type { ImportSummary } from './import';
import type { Annotation, SessionEvents } from './events';
import type { EventZipOptions, EventZipSummary } from './event-zip';
import type { IoLogPage } from './io-log';
import type { LibraryItem, LibraryItemOf, LibraryKind, Report, ReportSummary } from './library';
import type { EarlierRun, LiveStatus } from './live';
import type { MatchInfo, OffloadedFile } from './offload';
import type { RobotModel, SignalRecords } from './plots';
import type { PipelineRun, PipelineStatus } from './reports';
import type { ReportExport, ReportImport } from './report-files';
import type { Settings, SettingsErrors } from './settings';
import type { GroupedSignals, SignalInfo, SignalRange, SignalSeries, SignalValue } from './signals';
import type { ExportedLog, UsbExportSummary } from './usb';

export interface AppInfo {
  version: string;
  // 'win32', 'linux', 'darwin'
  platform: string;
}

export interface SaveSettingsResult {
  // The settings now in effect: the new ones, or the old ones if there were errors.
  settings: Settings;
  errors: SettingsErrors;
}

export interface StorageFolderInfo {
  name: string;
  purpose: string;
  files: number;
  bytes: number;
}

export interface StorageInfo {
  // The data folder in use, as a full path.
  directory: string;
  // Whether that's the default folder rather than one picked in Settings.
  isDefault: boolean;
  folders: StorageFolderInfo[];
  // Why the folder couldn't be created or read, or '' when all is well.
  error: string;
}

export interface PortCheck {
  port: number;
  // What listens there on a robot.
  service: string;
  open: boolean;
  // How long the connection took, when it worked.
  milliseconds: number | null;
  // Why it failed, when it didn't.
  error: string;
}

export interface AddressCheck {
  label: string;
  host: string;
  ports: PortCheck[];
}

export interface ConnectionReport {
  checkedAt: string;
  // True when any address answered on any port.
  reachable: boolean;
  addresses: AddressCheck[];
}

// The offloaded and imported files list, a page at a time.
export type OffloadedSort = 'changed' | 'match';

export interface OffloadedFilesQuery {
  // From 0.
  page: number;
  pageSize: number;
  sort: OffloadedSort;
  // Newest (or latest match) first when true.
  descending: boolean;
}

export interface OffloadedFiles {
  total: number;
  // The page asked for, sorted.
  files: OffloadedFile[];
}

export interface SessionHoot {
  localPath: string;
  name: string;
  bus: string;
  label: string;
  size: number;
}

// A Driver Station log (.dslog), and the .dsevents beside it if there is one.
export interface SessionDsLog {
  localPath: string;
  eventsPath: string | null;
  name: string;
  // "DS log", or "DS log 2" when a session has more than one.
  label: string;
  size: number;
}

// How a Driver Station log was put on the session's timeline: it is the
// timeline (on its own), by the first enable in both, or by the clock.
export type DsAlignment = 'base' | 'enable' | 'clock';

export interface DsLogStatus {
  localPath: string;
  label: string;
  size: number;
  alignment: DsAlignment;
  // Seconds added to its times.
  offset: number;
  // "Qualification 12", when the FMS was connected.
  match: string | null;
  truncated: boolean;
}

// One recording to read signals from: a WPILib data log with the CTRE Hoot
// logs and Driver Station logs from the same match or time, or Hoot logs
// or a Driver Station log on their own.
export interface SignalLogFile {
  // Names the session: its data log's path, or its first Hoot log's or its
  // Driver Station log's.
  id: string;
  // The data log, below the data folder; null without one.
  localPath: string | null;
  name: string;
  robot: string;
  // Of all its files.
  size: number;
  // When recording started (ISO), as near as is known.
  recorded: string;
  match: MatchInfo | null;
  hoots: SessionHoot[];
  dsLogs: SessionDsLog[];
}

export interface HootSessionStatus {
  hoots: HootLogStatus[];
  progress: HootProgress | null;
  // The session's time span in seconds, which grows once Hoot logs are
  // lined up (they often start before the data log).
  start: number;
  end: number;
}

export interface SignalLogSummary {
  id: string;
  // Seconds from the first value to the last.
  duration: number;
  // Where the timeline starts, when not 0 (an earlier live run whose first
  // minutes were let go).
  start?: number;
  // When the log started, by the clock (ISO), if the log says.
  startedAt: string | null;
  // Whether the end of the file was cut off.
  truncated: boolean;
  signals: SignalInfo[];
  groups: GroupedSignals[];
  // Things about the log worth knowing before trusting it (values the
  // logger dropped, ...).
  warnings: string[];
  // Its Driver Station logs, and how they were lined up (none live).
  dsLogs?: DsLogStatus[];
}

export interface DiagnosticsApi {
  // Logs moving between the robot, this computer, USB and Drive (sync.ts).
  // Changes are sent after it (window.onSyncState).
  getSyncState(): Promise<import('./sync').SyncSnapshot>;
  libraryAction(action: import('./log-library').LibraryAction): Promise<void>;
  createShare(snapshot: import('./share').Snapshot): Promise<string>;
  resolveShare(link: string, locate: boolean): Promise<import('./share').Snapshot | null>;
  takeShare(): Promise<string | null>;
  // What an assistant, or one of its links, asked the window to show, once
  // (window.onOpenRequest says there's something), or null.
  takeOpenRequest(): Promise<import('./mcp').OpenRequest | null>;
  getMcpStatus(): Promise<import('./mcp').McpStatus>;
  // Turns the MCP server on or off. Resolves once it's started or stopped.
  setMcpServer(on: boolean): Promise<import('./mcp').McpStatus>;
  getAppInfo(): Promise<AppInfo>;
  getSettings(): Promise<Settings>;
  saveSettings(settings: Settings): Promise<SaveSettingsResult>;
  // Shows a folder picker. Resolves to the chosen folder, or null if cancelled.
  chooseDataDirectory(): Promise<string | null>;
  getStorageInfo(): Promise<StorageInfo>;
  // Opens the data folder in the file manager. Resolves to an error message, or ''.
  openDataDirectory(): Promise<string>;
  checkConnection(): Promise<ConnectionReport>;
  // Starts an offload and resolves when it's done, to why it didn't start or
  // ''. Turbo pauses the robot program while it downloads (turbo.ts).
  startOffload(turbo?: boolean): Promise<string>;
  // Lets the robot program go again after a turbo download couldn't.
  resumeRobotCode(): Promise<string>;
  // Deletes from the robot the logs the last download pulled (as
  // OffloadStatus.clearable has them, named by its downloadedAt and how many,
  // so a stale request does nothing). Resolves to why it didn't, or ''.
  clearRobotLogs(downloadedAt: string, count: number): Promise<string>;
  getOffloadedFiles(query: OffloadedFilesQuery): Promise<OffloadedFiles>;
  // Files a person dropped or picked (logs, folders, zip files), filed into
  // the archive. Resolves when done, to what happened or why it didn't start.
  importLogs(paths: string[], fallbackTeam: number): Promise<ImportSummary | string>;
  // A picker for logs and zip files, or for folders. [] if cancelled.
  chooseImport(folders: boolean): Promise<string[]>;
  // Copies the logs (ids, as getSignalLogs has them) into a
  // GreybotsDiagnostics-logs folder in `destination`. Resolves when done, to
  // what happened or why it didn't start.
  exportToUsb(logIds: string[], destination: string): Promise<UsbExportSummary | string>;
  // A folder picker for copying somewhere not listed. Null if cancelled.
  chooseUsbFolder(): Promise<string | null>;
  // Stops a copy to a drive part way; exportToUsb then resolves, cancelled.
  cancelUsbExport(): Promise<void>;
  // What's been copied to drives since the app opened, newest first.
  getRecentExports(): Promise<ExportedLog[]>;
  // Zips an event's logs (event-zip.ts) where the person picks: a save
  // dialog first. Resolves when done, to how it went, a reason it didn't
  // start, or null if the dialog was cancelled.
  saveEventZip(options: EventZipOptions): Promise<EventZipSummary | string | null>;
  // Stops a zip part way; what was written is removed.
  cancelEventZip(): Promise<void>;
  // Shows the last zip made in the file manager.
  showEventZip(): Promise<void>;
  // The transfer log's lines after `after` (0 for all kept), for the Debug page.
  getIoLog(after: number): Promise<IoLogPage>;
  // Shows the transfer log's file in the file manager.
  exportTransferLog(): Promise<boolean>;
  showIoLog(): Promise<void>;
  getSignalLogs(): Promise<SignalLogFile[]>;
  // Moves a log's files to the Recycle Bin and forgets its notes and
  // caches. Kept: Driver Station logs another log also has.
  deleteLog(id: string): Promise<{ removed: string[]; kept: string[] }>;
  // Opens a session for reading signals; rejects if it can't be read. A
  // live session's id (live.ts) connects to the robot or a simulator.
  openSignalLog(id: string): Promise<SignalLogSummary>;
  // Null if the session has no such signal. A Hoot signal not read before is
  // exported first, which can take a while for a big log.
  readSignal(id: string, key: string, range: SignalRange): Promise<SignalSeries | null>;
  // Each signal's value at one time (seconds, as in series), for the signal
  // list; null where there's none. Hoot signals not read yet are null.
  readValues(id: string, keys: string[], time: number): Promise<Record<string, SignalValue>>;
  // Every value of a signal over a range, decoded whole (structs, arrays),
  // for the field and the 3D robot (#144): at most `max`, the latest kept.
  // Null if the session has no such signal, or it's in a Hoot log or a
  // Driver Station log (those have none of these).
  readRecords(id: string, key: string, range: SignalRange, max: number): Promise<SignalRecords | null>;
  getHootStatus(id: string): Promise<HootSessionStatus>;
  // What happened in a log: events found in it, the match's phases, and
  // notes. `pending` says what's still being looked for; ask again.
  getEvents(id: string): Promise<SessionEvents>;
  // Adds a note to a log (no id) or changes one; blank text deletes it.
  // Resolves to the log's notes.
  saveNote(id: string, note: { id?: string; time: number; text: string }): Promise<Annotation[]>;
  deleteNote(id: string, noteId: string): Promise<Annotation[]>;
  // Puts a PNG on the clipboard. Resolves to an error message, or ''.
  copyImage(png: Uint8Array): Promise<string>;
  // A live session's connection, and how far its timeline goes. Asking keeps
  // it connected.
  getLiveStatus(id: string): Promise<LiveStatus>;
  // Runs recorded live and kept, newest first, to open like logs.
  getEarlierRuns(): Promise<EarlierRun[]>;
  getOwletStatus(): Promise<OwletStatus>;
  // Records that CTRE's licence was accepted, and gets owlet.
  acceptCtreLicense(): Promise<OwletStatus>;
  // Checks CTRE for owlet again.
  downloadOwlet(): Promise<OwletStatus>;
  // The library (#148): saved views, report templates, pipelines, robot
  // mappings. Saving one with no id (or an id not here) adds it.
  getLibrary<K extends LibraryKind>(kind: K): Promise<LibraryItemOf[K][]>;
  saveLibraryItem(item: LibraryItem): Promise<LibraryItem>;
  // Resolves to why it can't be deleted (someone else's in the cloud), or ''.
  deleteLibraryItem(kind: LibraryKind, id: string): Promise<string>;
  // Adds the starter views, templates and pipeline that aren't here yet.
  // Resolves to how many were added.
  addStarters(): Promise<number>;
  getReports(): Promise<ReportSummary[]>;
  getReport(id: string): Promise<Report | null>;
  // Makes a report from a template and a log, and keeps it.
  generateReport(templateId: string, logId: string): Promise<Report>;
  deleteReport(id: string): Promise<void>;
  // Runs a pipeline on logs by hand (whatever its triggers say).
  runPipeline(pipelineId: string, logIds: string[]): Promise<PipelineRun[]>;
  getPipelineStatus(): Promise<PipelineStatus>;
  // Saves a report as a PDF, asking where: the whole report, laid out for
  // Letter paper. Resolves to where it was saved, or '' if cancelled.
  savePdf(reportId: string): Promise<string>;
  // Every report, as PDFs and their JSON, into a new folder in one picked.
  // Null if no folder was picked.
  exportReports(): Promise<ReportExport | null>;
  // Stops every report being run or waiting to be (auto reports too): each
  // stops at its next step, and nothing of it is saved.
  cancelReports(): Promise<void>;
  // Reports from .json files picked (an export's, or another data folder's).
  // Null if none were picked.
  importReports(): Promise<ReportImport | null>;
  // The greybots-apps account the library's shared with the team through.
  getAccount(): Promise<AccountStatus>;
  signIn(email: string, password: string): Promise<AccountStatus>;
  signOut(): Promise<AccountStatus>;
  // Syncs the library with the team's now. Resolves when it's done.
  syncLibrary(): Promise<AccountStatus>;
  // Robot models for the 3D robot plot, in the data folder's models/.
  getRobotModels(): Promise<RobotModel[]>;
  // Asks for a model's folder (AdvantageScope's: config.json, model.glb,
  // ...) and copies it in. Resolves to the model, why it can't, or null if
  // cancelled.
  addRobotModel(): Promise<RobotModel | string | null>;
  removeRobotModel(id: string): Promise<void>;
  readModelFile(id: string, file: string): Promise<Uint8Array>;
}

export const ipcChannels: (keyof DiagnosticsApi)[] = [
  'libraryAction', 'getSyncState',
  'createShare', 'resolveShare', 'takeShare',
  'takeOpenRequest', 'getMcpStatus', 'setMcpServer',
  'getAppInfo',
  'getSettings',
  'saveSettings',
  'chooseDataDirectory',
  'getStorageInfo',
  'openDataDirectory',
  'checkConnection',
  'startOffload',
  'resumeRobotCode',
  'clearRobotLogs',
  'getOffloadedFiles',
  'importLogs',
  'chooseImport',
  'exportToUsb',
  'chooseUsbFolder',
  'cancelUsbExport',
  'getRecentExports',
  'saveEventZip',
  'cancelEventZip',
  'showEventZip',
  'getIoLog',
  'showIoLog',
  'exportTransferLog',
  'getSignalLogs',
  'deleteLog',
  'openSignalLog',
  'readSignal',
  'readValues',
  'readRecords',
  'getHootStatus',
  'getEvents',
  'saveNote',
  'deleteNote',
  'copyImage',
  'getLiveStatus',
  'getEarlierRuns',
  'getOwletStatus',
  'acceptCtreLicense',
  'downloadOwlet',
  'getLibrary',
  'saveLibraryItem',
  'deleteLibraryItem',
  'addStarters',
  'getReports',
  'getReport',
  'generateReport',
  'deleteReport',
  'runPipeline',
  'getPipelineStatus',
  'savePdf',
  'exportReports',
  'cancelReports',
  'importReports',
  'getAccount',
  'signIn',
  'signOut',
  'syncLibrary',
  'getRobotModels',
  'addRobotModel',
  'removeRobotModel',
  'readModelFile'
];
