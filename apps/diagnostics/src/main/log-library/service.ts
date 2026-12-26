// The Log Library: what its page shows, and what someone does on it.
//
// Nothing here copies anything. What's wanted and what's found go to the sync
// (sync/engine.ts), which works out what to do and has the stores' workers
// (local-, usb- and drive-store.ts) do it.

import { defaults, type Destination, type LibraryAction, type LibraryState, type LogEntry, type Source, type StoreOptions } from '@shared/log-library';
import type { Settings } from '@shared/settings';
import { ioLog } from '../io-log';
import { offloadStatus, robotPlanned, robotWorkers, watchSettings } from '../offload-service';
import { loadSettings, onSettings, storeSettings } from '../settings-store';
import { dataDirectory } from '../storage';
import { dispatch, sync } from '../sync/engine';
import { stateChanged } from '../sync/publisher';
import { copyId } from '../sync/state';
import { onUsbLook } from '../usb-service';
import { failureCode } from './batch';
import { countWith, forgetCounts } from './copying';
import { driveChanged, driveDoing, driveOn, driveScan, driveWorkers, turnDrive } from './drive-store';
import { connection, drive, isGoogleSaved, restoreGoogle, saveGoogle, signIn } from './google';
import { data, localWorkers, openData } from './local-store';
import { recordsOf, rowsOf } from './rows';
import { emptyTransfer, forgetTransfers, libraryTransfers, showTransfer } from './transfers';
import { chooseFolder, loadUsbFolder, setUsbPush, usbChanged, usbChosen, usbFolder, usbPlanned, usbPushOn, usbWorkers } from './usb-store';

export { libraryTransfers };

let driveError = '';
// Something someone's doing that nothing else can start during: signing in,
// or changing the Drive folder.
let asking: { text: string; controller: AbortController } | undefined;

// --- What the page shows ---

const storeNames: Record<Source, string> = { local: 'local', usb: 'USB', robot: 'robot', drive: 'Drive' };

function busyText(): string {
  if (asking) return asking.text;
  for (const lane of ['drive', 'usb', 'local'] as const) {
    const task = sync.doing(lane);
    if (task?.kind === 'copy') {
      return (task.to === 'local' ? 'Pulling from ' : 'Pushing to ') + (lane === 'drive' ? 'Google Drive' : 'USB');
    }
  }
  for (const lane of ['drive', 'usb', 'local', 'robot'] as const) {
    const task = sync.doing(lane);
    if (task?.kind === 'list') return 'Scanning ' + storeNames[task.store] + '…';
    if (task?.kind === 'hash') return 'Reading ' + (lane === 'usb' ? 'USB' : 'local') + ' logs…';
    if (task?.kind === 'compare') return 'Comparing versions…';
  }
  return '';
}

export async function libraryState(): Promise<LibraryState> {
  const settings = await loadSettings();
  const session = driveOn() ? connection() : undefined;
  const { stores, wanted } = sync.state;
  const options: StoreOptions = {
    ...defaults,
    robot: settings.robotLibrary,
    usb: settings.usbLibrary,
    usbPush: usbPushOn(),
    drive: driveOn(),
    drivePull: wanted.drivePull,
    drivePush: wanted.drivePush
  };
  const errors: LibraryState['errors'] = {};
  const checked: LibraryState['checked'] = {};
  const connected: LibraryState['connected'] = {};
  const scanning: LibraryState['scanning'] = {};
  for (const store of ['local', 'usb', 'robot', 'drive'] as const) {
    const facts = stores[store];
    connected[store] = facts.here;
    if (sync.state.running.has(`list|${store}`)) scanning[store] = (store === 'drive' && driveScan()) || {};
    if (facts.error) errors[store] = facts.error;
    if (facts.known && facts.listedAt !== null) checked[store] = new Date(facts.listedAt).toISOString();
  }
  if (driveError) errors.drive = driveError;
  if (options.usb && !usbFolder() && usbChosen()) errors.usb = 'USB folder disconnected.';
  else if (options.usb && !stores.usb.here) errors.usb = 'No USB drive connected.';
  if (options.robot && !stores.robot.here) errors.robot = 'Robot disconnected.';
  if (options.drive && !session?.folder) errors.drive ??= session ? 'Configure a Drive folder.' : 'Sign in with Google.';
  return {
    files: [],
    transfers: libraryTransfers(),
    options,
    directory: data.directory || dataDirectory(settings),
    usbFolder: usbFolder(),
    robotHost: offloadStatus().robotHost || '',
    account: session?.email || '',
    persistent: isGoogleSaved(),
    folder: session?.folder?.name || '',
    writable: !!session?.folder?.writable,
    busy: busyText(),
    driveActivity: driveDoing(),
    errors,
    checked,
    connected,
    scanning
  };
}

export const libraryFiles = (): LogEntry[] => rowsOf(sync.state, sync.current);

// Logs are being copied: not the time to change where they're kept.
export function libraryBusy() {
  return sync.state.importing || (['usb', 'drive'] as const).some((lane) => sync.doing(lane)?.kind === 'copy');
}

// --- What someone does ---

// Off takes effect at once: a failed save can't leave a transfer going.
async function setDrive(key: 'drivePull' | 'drivePush', value: boolean) {
  const session = driveOn() ? connection() : undefined;
  if (!session) throw Error('Sign in first.');
  if (value && (!session.folder || (key === 'drivePush' && !session.folder.writable))) {
    throw Error('Check the Drive folder permissions.');
  }
  const mine = session.directory === data.directory;
  const next = {
    ...session,
    pull: mine && session.pull,
    push: mine && session.push,
    directory: data.directory,
    [key === 'drivePull' ? 'pull' : 'push']: value
  };
  if (!value) {
    Object.assign(session, next);
    driveChanged();
  }
  try {
    await saveGoogle(next);
  } catch (error) {
    throw value ? error : Error('Drive setting changed for this session only. Could not save it for the next launch.');
  }
  driveChanged();
}

// Turns Drive on, which is what allows its saved sign-in to be read, or off.
async function switchDrive(value: boolean) {
  if (!value) turnDrive(false);
  try {
    await inTurn(async () => storeSettings({ ...(await loadSettings()), driveLibrary: value }));
  } catch (error) {
    throw value ? error : Error('Drive is off for this session only. Could not save it for the next launch.');
  }
  await followDrive(value);
}
// What was last asked for: a setting saved about something else changes
// nothing here.
let driveWanted = false;
async function followDrive(value: boolean) {
  if (value !== driveWanted) {
    driveWanted = value;
    driveError = '';
    turnDrive(value);
  }
  if (!value || connection()) return;
  try {
    await restoreGoogle();
  } catch (error) {
    driveError = (error as Error).message;
  }
  driveChanged();
  stateChanged('library', true);
}

// One change to what's saved at a time, in the order they're clicked.
let saving: Promise<unknown> = Promise.resolve();
const inTurn = <T>(work: () => Promise<T>): Promise<T> => {
  const done = saving.then(work);
  saving = done.catch(() => {});
  return done;
};

async function setOption(key: keyof StoreOptions, value: boolean) {
  if (!Object.hasOwn(defaults, key) || typeof value !== 'boolean') throw Error('Invalid store option.');
  if (key === 'robot' || key === 'usb') {
    await inTurn(async () => storeSettings({ ...(await loadSettings()), [key + 'Library']: value }));
  } else if (key === 'usbPush') {
    await setUsbPush(value);
  } else if (key === 'drive') {
    await switchDrive(value);
  } else if (value) {
    await inTurn(() => setDrive(key, value));
  } else {
    await setDrive(key, value);
  }
  ioLog({ area: 'library', op: 'store option', outcome: 'ok', message: key + ' ' + (value ? 'on' : 'off') });
}

// Stops what's being copied. An automatic one would only start again, so its
// direction is turned off.
async function stop(store?: Destination) {
  if (!store) asking?.controller.abort();
  const lanes = (['drive', 'usb'] as const).filter((lane) => !store || lane === store);
  const running = lanes.map((lane) => sync.doing(lane));
  sync.cancelRequests((from, to) => lanes.some((lane) => lane === from || lane === to));
  for (const task of running) {
    if (task?.kind !== 'copy' || task.request !== undefined) continue;
    if (task.from === 'usb') await inTurn(async () => storeSettings({ ...(await loadSettings()), usbAutoImport: false }));
    else await setOption(task.to === 'usb' ? 'usbPush' : task.to === 'drive' ? 'drivePush' : 'drivePull', false);
  }
  ioLog({ area: 'library', op: 'cancel', outcome: 'skip', message: 'Cancelled by user' });
}

async function transfer(store: Destination, direction: 'pull' | 'push', keys: string[]) {
  if (!['drive', 'usb'].includes(store) || !['push', 'pull'].includes(direction) || !Array.isArray(keys)) throw Error('Invalid transfer.');
  const [from, to]: [Source, Source] = direction === 'pull' ? [store, 'local'] : ['local', store];
  const records = recordsOf(sync.state);
  const counts = { skipped: 0, unavailable: 0 };
  const copies: string[] = [];
  for (const key of new Set(keys)) {
    const file = records.get(key);
    const ref = file?.[from as 'local' | Destination];
    if (ref) copies.push(copyId(from, ref));
    // The table shows a log's longest version, which may be there already.
    else if (file?.copies.includes(to)) counts.skipped += 1;
    else counts.unavailable += 1;
  }
  const before = libraryTransfers()[0];
  const { id, done } = sync.request(from, to, copies);
  countWith(id, counts);
  const result = await done;
  forgetCounts(id);
  if (result.cancelled) return;
  // Nothing was copied, so nothing's said how it went.
  if (libraryTransfers()[0] === before) {
    showTransfer(emptyTransfer(store, direction, {
      skipped: counts.skipped + result.present,
      unavailable: counts.unavailable + result.unavailable,
      failed: result.failed,
      total: result.failed
    }));
  }
  if (!result.failed) return;
  const problem = (await libraryState()).errors;
  const message = problem[store] || problem.local;
  if (message) throw Error(message);
}

async function refresh(only?: Source) {
  if (!only || only === 'drive') driveError = '';
  dispatch({ type: 'refresh', store: only });
  if (!only || only === 'usb') await usbChanged();
  const listed = (store: Source) => {
    const facts = sync.state.stores[store];
    return !facts.here || (store === 'robot' && sync.state.robot.downloading) || (!facts.due && facts.touched === null);
  };
  await sync.until(() => (only ? [only] : (['local', 'usb', 'drive', 'robot'] as const)).every(listed));
}

// Signing in and choosing a folder: one at a time, and can be cancelled.
async function ask(text: string, work: (signal: AbortSignal) => Promise<void>) {
  if (asking) throw Error('Finish or cancel the sign-in first.');
  asking = { text, controller: new AbortController() };
  stateChanged('library', true);
  const { signal } = asking.controller;
  try {
    await work(signal);
    driveError = '';
    forgetTransfers('drive');
  } catch (error) {
    if (!signal.aborted) throw error;
  } finally {
    asking = undefined;
    driveChanged();
    stateChanged('library', true);
  }
}

export async function libraryAction(action: LibraryAction) {
  await startLibrary();
  try {
    switch (action.kind) {
      case 'open':
        return dispatch({ type: 'wanted', wanted: { shown: true } });
      case 'refresh':
        dispatch({ type: 'wanted', wanted: { shown: true } });
        return await refresh(action.store);
      case 'cancel':
        return await stop(action.store);
      case 'transfer':
        return await transfer(action.store, action.direction, action.keys);
      case 'option':
        return await setOption(action.key, action.value);
      case 'usbFolder':
        return await chooseFolder();
      case 'signIn':
        await switchDrive(true);
        return await ask('Waiting for Google sign-in…', (signal) => signIn(signal, action.stay === true));
      case 'signOut':
        // Off again too, as it was before anyone signed in.
        await switchDrive(false);
        return await ask('Signing out…', () => saveGoogle());
      case 'folder':
        return await ask('Checking the Drive folder…', async (signal) => {
          const session = connection();
          if (!session) throw Error('Sign in first.');
          const folder = await drive(signal).folder(action.value);
          await saveGoogle({ ...session, folder, pull: false, push: false, directory: data.directory });
        });
    }
  } catch (error) {
    const known = ['signIn', 'signOut', 'folder', 'refresh', 'transfer', 'option', 'usbFolder', 'cancel'].includes(action.kind);
    ioLog({ area: 'library', op: known ? action.kind : 'action', outcome: 'fail', message: failureCode(error) });
    throw error;
  }
}

// --- Starting ---

async function followSettings(settings: Settings) {
  watchSettings(settings);
  const directory = dataDirectory(settings);
  if (directory !== data.directory) {
    forgetTransfers();
    await openData(directory);
    driveChanged();
  }
  await usbChanged();
  await followDrive(settings.driveLibrary);
}

// Why logs are waiting, to the transfer log: how many for each reason, and
// only when that changes.
let lastWaiting = '';
function logWaiting() {
  const counts = new Map<string, number>();
  for (const { to, reason } of sync.current.held) {
    if (reason !== 'checking') counts.set(`${to}: ${reason}`, (counts.get(`${to}: ${reason}`) ?? 0) + 1);
  }
  const waiting = [...counts].map(([reason, count]) => `${count} for ${reason}`).sort().join(', ');
  if (waiting === lastWaiting) return;
  lastWaiting = waiting;
  ioLog({ area: 'library', op: 'waiting', outcome: 'ok', message: waiting || 'nothing' });
}

let started: Promise<void> | undefined;
export function startLibrary(): Promise<void> {
  return (started ??= (async () => {
    sync.register({
      ...localWorkers,
      ...usbWorkers,
      ...driveWorkers,
      ...robotWorkers
    });
    sync.onPlan((events) => {
      usbPlanned(sync.current);
      robotPlanned(sync.current);
      logWaiting();
      stateChanged('library');
      if (events.length) stateChanged('files');
    });
    await loadUsbFolder();
    await followSettings(await loadSettings());
    onSettings((settings) => void followSettings(settings).catch((error) => console.error(error)));
    onUsbLook((appeared, gone) => void usbChanged(appeared, gone).catch((error) => console.error(error)));
  })());
}
