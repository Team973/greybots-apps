import { promises as fs } from 'node:fs';
import { extname, join } from 'node:path';

import type { OffloadedFiles, OffloadedFilesQuery } from '@shared/ipc';
import {
  driverStationExtensions,
  driverStationLogDirectory,
  isUnnamedLog,
  parseLogName,
  robotFolderName,
  type ClearSummary,
  type OffloadedFile,
  type OffloadRunSummary,
  type OffloadStatus,
  type RobotLogLocation
} from '@shared/offload';
import type { IoArea } from '@shared/io-log';
import { controllersAt, robotAddresses } from '@shared/robot-address';
import { controllerProfiles, type ControllerProfile, type RobotController } from '@shared/robot-controller';
import type { Settings } from '@shared/settings';
import type { TurboState } from '@shared/turbo';
import { ioLog } from './io-log';
import { clearableExtensions, clearLogs, type ClearCandidate } from './offload/clear';
import { findRobot } from './offload/find-robot';
import { loadIndex, openIndexStore } from './offload/offload-index';
import { offloadLogs, type MatchDone, type OffloadIo, type OffloadResult } from './offload/offload';
import { connectToRobot, LocalReader, SftpReader, type FoundFile } from './offload/readers';
import { LiveWatch, listLogs, liveIn, markLive } from './offload/live-logs';
import { fetchRefusal, pauseRefusal, pauseRobotCode, resumeRobotCode } from './offload/turbo';
import { dispatch, sync } from './sync/engine';
import type { Plan, Task } from './sync/planner';
import { copyId, originOf, stampOf, storeKey } from './sync/state';
import { stateChanged, watched } from './sync/publisher';
import { afterMatchDownloaded, afterNewLogs, logIdsNow } from './reports';
import { loadSettings } from './settings-store';
import { dataDirectory, ensureStorageLayout } from './storage';

// How often to look for the robot. Each look is one SSH port check per
// address, at once, so it costs at most the connection timeout.
const watchIntervalMs = 10_000;

const driverStationLocations: RobotLogLocation[] = [
  {
    source: 'driver-station',
    label: 'Driver Station logs',
    directories: [driverStationLogDirectory],
    extensions: driverStationExtensions,
    depth: 1
  }
];

const status = watched<OffloadStatus>('robot', {
  running: false,
  runStartedAt: null,
  runAutomatic: false,
  waiting: '',
  scannedAt: null,
  autoOffload: true,
  robotHost: null,
  controller: null,
  stage: 'idle',
  looking: [],
  jobs: [],
  lastRun: null,
  clearable: null,
  clearing: false,
  lastClear: null,
  turbo: null
});

// Where the robot is now. Which controller it is stands only while it stays
// there.
export function setRobotHost(host: string | null) {
  if (host !== status.robotHost) status.controller = null;
  if (status.robotHost === host) return;
  const at = Date.now();
  if (status.robotHost) dispatch({ type: 'gone', store: 'robot', at });
  status.robotHost = host;
  if (host) dispatch({ type: 'connected', store: 'robot', at });
  stateChanged('robot', true);
}

// Logs in to the robot at `host`, whichever controller it is, and notes
// which for the window.
export async function logInToRobot(settings: Settings, host: string): Promise<{ reader: SftpReader; profile: ControllerProfile }> {
  const robot = await connectToRobot(host, controllersAt(settings, host));
  if (status.robotHost === host) status.controller = robot.profile.controller;
  return robot;
}

// --- Logs the robot is still writing (live-logs.ts) ---

const liveWatch = new LiveWatch();

// All of the robot's logs, as they are now, and which it's still writing.
function report(settings: Settings, generation: number, files: FoundFile[], writing: Set<string>) {
  const at = Date.now();
  const robot = robotFolderName(settings);
  dispatch({ type: 'writing', paths: writing }, {
    type: 'listed', store: 'robot', generation, at,
    copies: files.filter((file) => clearableExtensions.includes(extname(file.name).toLowerCase())).map((file) => ({
      store: 'robot', ref: file.path, name: file.name, bytes: file.size, robot,
      modified: file.modified.toISOString(), recorded: file.modified.toISOString()
    }))
  });
  status.scannedAt = new Date(at).toISOString();
}

// Lists them, and notes which of those here are still being written, or
// have finished: not one the robot has more of than was fetched, though, so
// what's here isn't pushed just before the rest comes.
async function listRobot() {
  const host = status.robotHost;
  if (!host) return;
  const settings = await loadSettings();
  const { generation } = sync.state.stores.robot;
  dispatch({ type: 'listing', store: 'robot' });
  try {
    const { reader, profile } = await logInToRobot(settings, host);
    try {
      const files = await listLogs(reader, profile.logDirectories);
      const writing = liveWatch.look(files, profile.logDirectories);
      report(settings, generation, files, writing);
      // A download started meanwhile does all this itself.
      if (status.running) return;
      const here = new Set([...sync.state.copies.values()].flatMap((copy) => (copy.store === 'local' ? copy.origins ?? [] : [])));
      const more = files.filter(({ path, name, size, modified }) => {
        const time = modified.toISOString();
        return !writing.has(path) && !isUnnamedLog(name) && !here.has(originOf(path, size, time)) &&
          sync.state.dealt.get(copyId('robot', path)) !== stampOf({ bytes: size, modified: time });
      });
      await noteLive(dataDirectory(settings), robotFolderName(settings), writing, true, new Set(more.map((file) => file.path)));
    } finally {
      reader.close();
    }
  } catch (error) {
    dispatch({ type: 'listFailed', store: 'robot', generation, message: (error as Error).message });
    throw error;
  }
}

async function noteLive(directory: string, robot: string, paths: Set<string>, complete: boolean, more?: Set<string>): Promise<void> {
  const { index, writer } = await openIndexStore(directory);
  const { changed } = markLive(index, robot, paths, complete, more);
  if (changed) {
    writer.changed();
    await writer.flush();
  }
  // Unless the data folder's been changed meanwhile.
  if (directory === dataDirectory(await loadSettings())) dispatch({ type: 'live', logs: liveIn(index) });
}

// Whether the robot's logs may be fetched without anyone asking.
let mayFetch: (host: string) => Promise<string> = fetchRefusal;
export const setMayFetch = (check: typeof mayFetch) => { mayFetch = check; };
async function askRobot() {
  if (!status.robotHost) return;
  dispatch({ type: 'refusal', reason: await mayFetch(status.robotHost), at: Date.now() });
}

// Fetches everything new, or just `only`.
async function fetchLogs(only: string[] | null) {
  if (!status.robotHost || status.running) return;
  reported = false;
  await runOffload(true, status.robotHost, false, only ? new Set(only) : undefined);
  // It couldn't be: not again straight away. If the robot's gone, it's
  // fetched when that's back.
  if (reported) dispatch({ type: 'done', keys: [storeKey('robot')] });
  else if (status.robotHost) dispatch({ type: 'failed', key: storeKey('robot'), message: status.lastRun?.errors[0] ?? 'The download failed.', retry: 'later', store: 'robot', at: Date.now() });
}
// The last download saw all of the robot's logs.
let reported = false;

export const robotWorkers = {
  'list|robot': listRobot,
  ask: askRobot,
  fetch: ([task]: Task[]) => fetchLogs(task.kind === 'fetch' ? task.only : null),
  settle: settleLive
};

// Why finished logs are left on the robot for now, for the window.
export function robotPlanned({ held }: Plan) {
  const waiting = held.find((h) => h.reason === 'robot')?.message ?? '';
  if (waiting === status.waiting) return;
  status.waiting = waiting;
  if (waiting) ioLog({ area: 'robot', op: 'fetch finished logs', outcome: 'skip', path: status.robotHost ?? undefined, message: `waiting: ${waiting}` });
}

// Each file operation, to the transfer log.
const logTo = (area: IoArea) => (entry: OffloadIo) => ioLog({ area, ...entry });

function setTurbo(state: TurboState['state'], message: string, from: Partial<TurboState> = {}) {
  const before = status.turbo;
  status.turbo = {
    state,
    host: from.host ?? before?.host ?? '',
    pids: from.pids ?? before?.pids ?? [],
    programs: from.programs ?? before?.programs ?? [],
    at: new Date().toISOString(),
    message
  };
}

// Lets the robot program go again after a turbo download couldn't (the
// page's button). Resolves to why it didn't, or ''.
export async function resumeTurbo(): Promise<string> {
  const turbo = status.turbo;
  if (!turbo || (turbo.state !== 'resume-failed' && turbo.state !== 'paused') || status.running) return '';
  try {
    await resumeRobotCode(null, turbo.host, turbo.pids);
    setTurbo('resumed', 'Robot code resumed.');
    ioLog({ area: 'robot', op: 'resume robot code', outcome: 'ok', path: turbo.host, message: `pids ${turbo.pids.join(', ')}` });
    return '';
  } catch (error) {
    const message = (error as Error).message;
    setTurbo('resume-failed', `Couldn't resume robot code: ${message}. Restart robot code from the Driver Station.`);
    ioLog({ area: 'robot', op: 'resume robot code', outcome: 'fail', path: turbo.host, message });
    return message;
  }
}

// On quitting with the robot program paused: let it go first, if it can
// (the download's stopped anyway).
export async function resumeTurboOnQuit(): Promise<void> {
  const turbo = status.turbo;
  if (turbo?.state !== 'paused' && turbo?.state !== 'resume-failed') return;
  await Promise.race([resumeRobotCode(null, turbo.host, turbo.pids), new Promise((resolve) => setTimeout(resolve, 5000))]).catch(() => {});
}

// What may be cleared off the robot: the last download's files from it, as
// they were then (with where their copies are). Offered for this long.
let clearCandidates: ClearCandidate[] = [];
// The controller they're on: only its login is used to clear them, so if a
// different one answers there now, nothing is deleted.
let clearController: RobotController = 'roborio';
const clearableForMs = 2 * 60 * 60 * 1000;

// Where the robot last answered when the watcher looked, and when: a
// download asked for right after goes straight there.
let lastFound: { host: string; at: number } | null = null;
const lastFoundMs = 10_000;

export function offloadStatus(): OffloadStatus {
  if (status.clearable && Date.now() - Date.parse(status.clearable.downloadedAt) > clearableForMs) {
    status.clearable = null;
    clearCandidates = [];
  }
  return structuredClone({ ...status });
}

// Deletes from the robot the logs the last download pulled, those it's safe
// to (clear.ts), once someone has confirmed it twice on the Log Import page.
export async function clearRobotLogs(downloadedAt: string, count: number): Promise<string> {
  const clearable = offloadStatus().clearable;
  if (status.running) return 'Wait for the download to finish.';
  if (status.clearing) return 'Already clearing.';
  if (!clearable || clearable.downloadedAt !== downloadedAt || clearable.files.length !== count) {
    return 'Those logs are no longer the last ones downloaded. Nothing was deleted.';
  }
  status.clearing = true;
  // Nothing else goes on with the robot meanwhile.
  dispatch({ type: 'downloading', on: true });
  const summary: ClearSummary = { finishedAt: '', host: clearable.host, deleted: 0, foldersRemoved: 0, kept: [], errors: [] };
  let reader: SftpReader | null = null;
  try {
    const directory = dataDirectory(await loadSettings());
    const profile = controllerProfiles[clearController];
    const robot = (await connectToRobot(clearable.host, [clearController])).reader;
    reader = robot;
    const outcome = await clearLogs(clearCandidates, robot, async (localPath) => {
      try {
        return (await fs.stat(join(directory, ...localPath.split('/')))).size;
      } catch {
        return null;
      }
    }, profile.logDirectories);
    summary.deleted = outcome.deleted.length;
    summary.foldersRemoved = outcome.foldersRemoved.length;
    summary.kept = outcome.kept;
    summary.errors = outcome.errors;
    // Offered once: what's left stays on the robot.
    status.clearable = null;
    clearCandidates = [];
  } catch (error) {
    summary.errors.push(`${reader ? 'Clearing logs on' : "Couldn't log in to"} the robot at ${clearable.host}: ${(error as Error).message}`);
  } finally {
    reader?.close();
    summary.finishedAt = new Date().toISOString();
    status.lastClear = summary;
    status.clearing = false;
    dispatch({ type: 'changed', store: 'robot' }, { type: 'downloading', on: false });
  }
  return '';
}

function addResult(summary: OffloadRunSummary, result: OffloadResult, changed: string[]) {
  changed.push(...result.changed);
  summary.copied += result.copied;
  summary.skipped += result.skipped;
  summary.tooOld += result.tooOld;
  summary.bytes += result.bytes;
  summary.errors.push(...result.errors);
  summary.interrupted ||= result.interrupted;
}

// Offloads from the robot, if it can be found, and from the Driver Station's
// folder, if this computer has one. Resolves to why it didn't start, or ''.
// `host` skips looking for the robot when the caller just found it. `turbo`
// (someone pressed Turbo download, never an automatic one) pauses the robot
// program while its logs come, if it's disabled and not on a field. `only`
// fetches just those paths: logs that finished while the robot stayed
// connected.
export async function runOffload(automatic: boolean, host?: string | null, turbo = false, only?: Set<string>): Promise<string> {
  if (status.running) return 'A download is already running.';
  if (turbo && automatic) turbo = false;
  status.running = true;
  dispatch({ type: 'downloading', on: true });
  status.runStartedAt = new Date().toISOString();
  status.runAutomatic = automatic;
  status.stage = 'connecting';
  status.looking = [];
  status.jobs = [];
  // A new download: what the last one pulled is no longer what was just
  // downloaded. Logs fetched as they finish are added to it instead.
  if (!only) {
    status.clearable = null;
    clearCandidates = [];
  }

  const summary: OffloadRunSummary = {
    startedAt: new Date().toISOString(),
    finishedAt: '',
    host: '',
    automatic,
    copied: 0,
    skipped: 0,
    tooOld: 0,
    bytes: 0,
    errors: [],
    interrupted: false
  };
  // Each job's progress has its own row, in the order the jobs started.
  const onProgress = (progress: OffloadStatus['jobs'][number]) => {
    const at = status.jobs.findIndex((job) => job.label === progress.label);
    if (at === -1) status.jobs.push(progress);
    else status.jobs[at] = progress;
    stateChanged('robot');
  };
  // Files pulled again because they grew: their logs' reports run again.
  const changed: string[] = [];
  // The logs there before, so the pipelines run on the new ones after. A
  // scan of the whole data folder, so it goes on while the robot is found.
  let before: Promise<Set<string> | null> = Promise.resolve(null);
  // Logs whose reports were made as their match came in, while the download
  // went on: the end of the download leaves them out.
  const handled = new Set<string>();

  try {
    const settings = await loadSettings();
    before = logIdsNow(settings).catch(() => null);
    const directory = dataDirectory(settings);
    await ensureStorageLayout(directory);
    const robot = robotFolderName(settings);
    const since = settings.offloadDays > 0 ? new Date(Date.now() - settings.offloadDays * 24 * 60 * 60 * 1000) : null;
    // Written once at the end, for both jobs.
    const store = await openIndexStore(directory);

    // Driver Station logs are on this computer: they don't wait for the robot.
    const local = process.platform === 'win32'
      ? offloadLogs(directory, {
        label: 'Driver Station logs',
        reader: new LocalReader(),
        origin: 'local',
        robot,
        locations: driverStationLocations,
        since,
        onIo: logTo('driver-station')
      }, onProgress, new Date(), store)
        .then((result) => addResult(summary, result, changed), (error: Error) => { summary.errors.push(`Driver Station logs: ${error.message}`); })
      : Promise.resolve();

    const fromRobot = (async () => {
      const recent = lastFound && Date.now() - lastFound.at < lastFoundMs ? lastFound.host : undefined;
      status.looking = robotAddresses(settings).map((address) => address.host);
      const robotHost = host !== undefined ? host : recent ?? (await findRobot(settings));
      status.looking = [];
      setRobotHost(robotHost);
      if (!robotHost) {
        status.stage = 'pulling';
        if (!automatic) summary.errors.push('No robot found. Check connection on the Log Import page shows where it was looked for.');
        return;
      }
      summary.host = robotHost;
      let reader: SftpReader | null = null;
      // The robot program's processes, while paused for a turbo download.
      let paused: number[] = [];
      const loginStarted = performance.now();
      const listed: FoundFile[] = [];
      try {
        const loggedIn = await logInToRobot(settings, robotHost);
        reader = loggedIn.reader;
        const { controller, label, locations } = loggedIn.profile;
        ioLog({ area: 'robot', op: 'log in', outcome: 'ok', path: robotHost, ms: performance.now() - loginStarted, message: label });
        if (turbo) {
          setTurbo('checking', 'Checking the robot is disabled…', { host: robotHost, pids: [], programs: [] });
          const refusal = await pauseRefusal(controller, robotHost);
          if (refusal) {
            setTurbo('refused', refusal);
            ioLog({ area: 'robot', op: 'pause robot code', outcome: 'skip', path: robotHost, message: refusal });
          } else {
            try {
              const programs = await pauseRobotCode(controller, reader);
              paused = programs.map((p) => p.pid);
              setTurbo('paused', 'Robot code paused while downloading.', { pids: paused, programs: programs.map((p) => p.program) });
              ioLog({ area: 'robot', op: 'pause robot code', outcome: 'ok', path: robotHost, message: programs.map((p) => `${p.pid} ${p.program}`).join('; ') });
            } catch (error) {
              setTurbo('refused', `Not paused: ${(error as Error).message}`);
              ioLog({ area: 'robot', op: 'pause robot code', outcome: 'fail', path: robotHost, message: (error as Error).message });
            }
          }
        }
        status.stage = 'pulling';
        // Each match's reports as soon as its files are here (and the Driver
        // Station's, which are on this computer and come quickly), not after
        // every match's: the download goes on meanwhile.
        const onMatchDone = ({ localPaths, matches }: MatchDone) => {
          (async () => {
            const ids = await before;
            if (!ids) return;
            await local;
            await store.writer.flush();
            await afterMatchDownloaded(ids, handled, localPaths, matches);
          })().catch((error) => console.error(error));
        };
        const job = { label: 'From the robot', reader, origin: 'robot' as const, robot, locations, since, onMatchDone, onIo: logTo('robot'), only, onListed: (files: FoundFile[]) => { listed.push(...files); } };
        const result = await offloadLogs(directory, job, onProgress, new Date(), store);
        addResult(summary, result, changed);
        // Before this download is over, so none is pushed as if finished.
        const writing = liveWatch.look(listed, loggedIn.profile.logDirectories);
        markLive(store.index, robot, writing, !result.interrupted);
        dispatch({ type: 'live', logs: liveIn(store.index) });
        store.writer.changed();
        if (!result.interrupted) {
          // Fetched, here already, too old or failed: only what changes is
          // fetched while the robot stays connected.
          dispatch({ type: 'dealt', copies: listed.filter((file) => !only || only.has(file.path))
            .map((file) => [copyId('robot', file.path), stampOf({ bytes: file.size, modified: file.modified.toISOString() })]) });
          report(settings, sync.state.stores.robot.generation, listed, writing);
          reported = true;
        }
        // Logs only (not the robot program's own log): offered for clearing.
        const logs = result.pulled.filter((file) => clearableExtensions.includes(extname(file.name).toLowerCase()));
        if (logs.length) {
          const paths = new Set(logs.map((file) => file.path));
          const same = only && offloadStatus().clearable?.host === robotHost && clearController === controller;
          clearCandidates = [...(same ? clearCandidates.filter((file) => !paths.has(file.path)) : []), ...logs];
          clearController = controller;
          status.clearable = {
            downloadedAt: summary.startedAt,
            host: robotHost,
            files: clearCandidates.map(({ name, path, size }) => ({ name, path, size })),
            bytes: clearCandidates.reduce((total, file) => total + file.size, 0)
          };
          setTimeout(() => stateChanged('robot'), clearableForMs + 1000).unref();
        }
      } catch (error) {
        status.stage = 'pulling';
        if (reader && !reader.connected) summary.interrupted = true;
        summary.errors.push(`${reader ? 'Download from' : "Couldn't log in to"} the robot at ${robotHost}: ${(error as Error).message}`);
        if (!reader) ioLog({ area: 'robot', op: 'log in', outcome: 'fail', path: robotHost, ms: performance.now() - loginStarted, message: (error as Error).message });
      } finally {
        // Turbo: the robot program goes again however the download ended.
        if (paused.length) {
          try {
            await resumeRobotCode(reader, robotHost, paused);
            setTurbo('resumed', 'Robot code resumed after the download.');
            ioLog({ area: 'robot', op: 'resume robot code', outcome: 'ok', path: robotHost, message: `pids ${paused.join(', ')}` });
          } catch (error) {
            const message = (error as Error).message;
            setTurbo('resume-failed', `Couldn't resume robot code: ${message}. Resume it here, or restart robot code from the Driver Station.`);
            ioLog({ area: 'robot', op: 'resume robot code', outcome: 'fail', path: robotHost, message });
            summary.errors.push(`Robot code is still paused: ${message}`);
          }
        }
        reader?.close();
      }
    })();

    await Promise.all([fromRobot, local]);
    await store.writer.flush();
  } catch (error) {
    summary.errors.push((error as Error).message);
  } finally {
    summary.finishedAt = new Date().toISOString();
    status.lastRun = summary;
    status.stage = 'idle';
    status.looking = [];
    status.jobs = [];
    status.running = false;
    dispatch({ type: 'changed', store: 'local' }, { type: 'downloading', on: false });
    // The robot went away: it's looked for again, and a download starts by
    // itself when it's back (with automatic download on).
    if (summary.interrupted) setRobotHost(null);
    if (summary.copied > 0) {
      before.then((ids) => (ids ? afterNewLogs(ids, 'offload', changed, handled) : undefined)).catch(() => {});
    }
  }
  return '';
}

// The robot's been gone a while: the logs it was writing are finished as far
// as this computer can tell. If it comes back with more, that's fetched and
// pushed then.
export async function settleLive() {
  await noteLive(dataDirectory(await loadSettings()), '', new Set(), true);
}

// Whether logs are fetched without being asked for.
export function watchSettings(settings: Settings) {
  status.autoOffload = settings.robotLibrary && settings.autoOffload;
  dispatch({ type: 'wanted', wanted: { robotPull: status.autoOffload, robot: settings.robotLibrary, offloadDays: settings.offloadDays } });
}

// Looks for the robot every few seconds. What's fetched from it, and when,
// is the sync's to say: everything new when it appears, with automatic
// download on, and after that only logs that finish.
export function watchForRobot() {
  const look = async () => {
    const settings = await loadSettings();
    if (status.running || status.clearing) return;
    const host = await findRobot(settings);
    // A download that began meanwhile found it itself.
    if (status.running) return;
    setRobotHost(host);
    lastFound = host ? { host, at: Date.now() } : null;
    if (!host) liveWatch.reset();
  };

  const tick = () => look().catch((error) => console.error(error));
  tick();
  setInterval(tick, watchIntervalMs);
}

const matchTypeOrder = { practice: 0, qualification: 1, elimination: 2 };

// By match: event, then practice, qualification, elimination, then number
// and .N; files from no match after all of those. Then by time.
function byMatch(a: OffloadedFile, b: OffloadedFile): number {
  if (!a.match || !b.match) return (a.match ? 0 : 1) - (b.match ? 0 : 1);
  return a.match.event.localeCompare(b.match.event) ||
    matchTypeOrder[a.match.type] - matchTypeOrder[b.match.type] ||
    a.match.number - b.match.number ||
    (a.match.suffix ?? 0) - (b.match.suffix ?? 0);
}

export async function offloadedFiles(settings: Settings, query: OffloadedFilesQuery): Promise<OffloadedFiles> {
  // One row per file here: a file offloaded and also imported is one file.
  const byPath = new Map<string, OffloadedFile>();
  for (const file of Object.values((await loadIndex(dataDirectory(settings))).files)) {
    if (byPath.has(file.localPath)) continue;
    byPath.set(file.localPath, {
      ...file,
      // Files offloaded before the app could read their match from the name.
      match: file.match ?? parseLogName(file.localPath.slice(file.localPath.lastIndexOf('/') + 1)).match
    });
  }
  const files = [...byPath.values()];
  const direction = query.descending ? -1 : 1;
  files.sort((a, b) => {
    const order = query.sort === 'match' ? byMatch(a, b) : 0;
    // Files from no match stay last either way.
    if (order !== 0 && (!a.match || !b.match)) return order;
    return direction * (order || a.modified.localeCompare(b.modified));
  });
  const pageSize = Math.max(1, Math.min(100, Math.trunc(query.pageSize) || 10));
  const page = Math.max(0, Math.trunc(query.page) || 0);
  return { total: files.length, files: files.slice(page * pageSize, (page + 1) * pageSize) };
}
