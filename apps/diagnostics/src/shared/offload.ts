// Log offload: where logs are found on the robot and this computer, what the
// index of offloaded files looks like, and the status the window shows.
// Used by both sides, so nothing here may touch Node or the DOM.

import type { RobotController } from './robot-controller';
import type { LogSource } from './storage-layout';
import type { Settings } from './settings';
import type { TurboState } from './turbo';

// A place on the robot that logs are pulled from (robot-controller.ts lists
// each controller's).
export interface RobotLogLocation {
  source: LogSource;
  label: string;
  // Folders searched, `depth` levels down, for files with these extensions.
  directories: string[];
  extensions: string[];
  depth: number;
}

// The Driver Station writes its logs here when this computer is the driver
// station. Only on Windows, the only system the Driver Station runs on.
export const driverStationLogDirectory = 'C:\\Users\\Public\\Documents\\FRC\\Log Files';
export const driverStationExtensions = ['.dslog', '.dsevents'];

// The folder under logs/ that a robot's files go in.
export function robotFolderName(settings: Settings): string {
  return settings.addressMode === 'manual' ? settings.manualAddress.trim() : `frc${settings.teamNumber}`;
}

export type MatchType = 'practice' | 'qualification' | 'elimination';

export interface MatchInfo {
  // The event name FMS gave the robot (e.g. CASJ), not a TBA key.
  event: string;
  type: MatchType;
  number: number;
  // WPILib adds .N to a log's name (Q27.2) when a log by that name is
  // already there: the robot rebooted, or the log was deleted and started
  // again, during the match. Not a replay. Missing when there's none.
  suffix?: number;
}

export interface LogNameInfo {
  // When recording started, if the name says.
  recorded: Date | null;
  match: MatchInfo | null;
}

const matchTypes: Record<string, MatchType> = { P: 'practice', Q: 'qualification', E: 'elimination' };

function matchFrom(event: string, type: string, number: string, suffix: string | undefined): MatchInfo {
  const match: MatchInfo = { event, type: matchTypes[type.toUpperCase()], number: Number(number) };
  if (suffix !== undefined && Number(suffix) > 0) match.suffix = Number(suffix);
  return match;
}

// DataLogManager names its files FRC_<yyyyMMdd>_<HHmmss>.wpilog, in UTC, once
// the Driver Station has set the robot's clock, and adds _<event>_<Q42> once
// FMS has said which match it is (and .N if that name is taken). Before the clock is
// set it's FRC_TBD_<id>. From 2027 (SystemCore) they start WPILIB_ instead,
// and a match of a type WPILib doesn't know is T<number>: no match to file
// it with.
//
// CTRE's SignalLogger names Hoot logs <event>_<Q42>_<CAN bus>_<date>_<time>.hoot
// (the bus: rio, or a CANivore's name or id)
// in a match, which gives the match but not a time zone, so not the time.
export function parseLogName(fileName: string): LogNameInfo {
  const data = /^(?:FRC|WPILIB)_(\d{4})(\d{2})(\d{2})_(\d{2})(\d{2})(\d{2})(?:_(.+)_([PQET])(\d+)(?:\.(\d+))?)?\.wpilog$/i.exec(fileName);
  if (data) {
    const [year, month, day, hour, minute, second] = data.slice(1, 7).map(Number);
    const recorded = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
    const match = data[7] && data[8].toUpperCase() !== 'T' ? matchFrom(data[7], data[8], data[9], data[10]) : null;
    return { recorded, match };
  }

  const hoot = /^(.+)_([PQE])(\d+)(?:\.(\d+))?_[^_]+_\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}\.hoot$/i.exec(fileName);
  if (hoot) return { recorded: null, match: matchFrom(hoot[1], hoot[2], hoot[3], hoot[4]) };

  return { recorded: null, match: null };
}

// How far a file's name time can be from the robot's time for the file
// before the name is taken to be wrong.
const nameTimeSlackMs = 2 * 24 * 60 * 60 * 1000;

// When a log was recorded, for ordering. A Hoot log is named with the
// robot's clock when it started, which isn't always set yet: logs from a
// 2026 event can be named 2024-12-18. When the name is days away from the
// file's time on the robot (kept in the index when it was pulled), the
// robot's time is the one to go by. With neither, the file's own time.
export function trustedTime(nameTime: Date | null, robotModified: Date | null, fileModified: Date): Date {
  if (nameTime && (!robotModified || Math.abs(nameTime.getTime() - robotModified.getTime()) <= nameTimeSlackMs)) return nameTime;
  return robotModified ?? fileModified;
}

// A data log still named FRC_TBD_ (WPILIB_TBD_ from 2027) is either still being written (it's
// renamed once the Driver Station sets the clock) or from a boot that never
// saw a Driver Station, with no times and no match in it. Not worth pulling:
// the first would be pulled again under its new name.
export function isUnnamedLog(fileName: string): boolean {
  return /^(?:FRC|WPILIB)_TBD_.*\.wpilog$/i.test(fileName);
}

export function describeMatch(match: MatchInfo): string {
  const suffix = match.suffix ? ` (.${match.suffix})` : '';
  return `${match.event} ${match.type[0].toUpperCase()}${match.number}${suffix}`;
}

// One file that has been offloaded, as recorded in index/offloaded.json.
export interface OffloadedFile {
  robot: string;
  source: LogSource;
  // Where it came from: a path on the robot, on this computer for Driver
  // Station logs, or what was imported (a file, or a file in a zip).
  origin: 'robot' | 'local' | 'import';
  originPath: string;
  size: number;
  // When it last changed where it came from, as an ISO time.
  modified: string;
  // Where it is now, below the data folder, with / between folders.
  localPath: string;
  offloadedAt: string;
  match: MatchInfo | null;
  // The robot was still writing it when last looked at (live-logs.ts):
  // there's more of it to come, so it isn't pushed by itself yet.
  live?: boolean;
}

export interface OffloadRunSummary {
  startedAt: string;
  finishedAt: string;
  // The robot address used, or '' when only local files were looked at.
  host: string;
  // Whether this run started by itself when the robot appeared.
  automatic: boolean;
  copied: number;
  skipped: number;
  // Not pulled because they're older than the Settings limit.
  tooOld: number;
  bytes: number;
  errors: string[];
  // The robot went away part way through: the rest comes with the next
  // download. Missing from summaries made before it was kept.
  interrupted?: boolean;
}

// How one part of a download (the robot, or Driver Station logs) is going.
// Files are pulled as they're found, so while it's still searching the
// totals grow. The file and byte counts are only of files being pulled, not
// those already here.
export interface OffloadProgress {
  label: string;
  // Still listing folders.
  searching: boolean;
  foldersListed: number;
  // Log files found so far, here already or not.
  filesFound: number;
  filesDone: number;
  filesTotal: number;
  bytesDone: number;
  bytesTotal: number;
  // The names of the files being pulled right now.
  active: string[];
}

// What a download is doing: looking for the robot (at these addresses),
// then connected and pulling.
export type OffloadStage = 'idle' | 'connecting' | 'pulling';

export interface OffloadStatus {
  running: boolean;
  // When the download running now started.
  runStartedAt: string | null;
  // Whether it started by itself.
  runAutomatic: boolean;
  // Why logs that have finished since the robot connected aren't being
  // fetched yet (it's enabled, say), or ''.
  waiting: string;
  // When the robot's logs were last listed, or null if they haven't been.
  scannedAt: string | null;
  autoOffload: boolean;
  // Where the robot answered on its last check, or null if it didn't.
  robotHost: string | null;
  // Which controller that is; null until a login has said.
  controller: RobotController | null;
  stage: OffloadStage;
  // While connecting: the addresses being tried.
  looking: string[];
  // Each part under way (the robot and Driver Station logs go at once).
  jobs: OffloadProgress[];
  lastRun: OffloadRunSummary | null;
  // Logs the last download pulled from the robot, which may be cleared off
  // it (#139); null once cleared, after the next download, or after a while.
  clearable: ClearableLogs | null;
  clearing: boolean;
  lastClear: ClearSummary | null;
  // The latest turbo download's pause of the robot program (turbo.ts).
  turbo: TurboState | null;
}

export interface ClearableLogs {
  // The download they came from (its start), to name it when clearing.
  downloadedAt: string;
  host: string;
  files: { name: string; path: string; size: number }[];
  bytes: number;
}

export interface ClearSummary {
  finishedAt: string;
  host: string;
  deleted: number;
  foldersRemoved: number;
  // Left on the robot, and why.
  kept: { name: string; reason: string }[];
  errors: string[];
}

// macOS keeps a file's attributes beside it on a USB stick or in a zip, as
// `._` and its name: not a log, though it ends like one.
export const isMacCompanion = (path: string) => /(^|[\\/])\._[^\\/]*$/.test(path);
