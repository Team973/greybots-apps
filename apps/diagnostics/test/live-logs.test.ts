// Fetching logs as they finish while the robot stays connected, and holding
// back those it's still writing: none is pushed again and again as it grows.

import { app } from 'electron';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { join, posix } from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';

import { nothingListening } from '@main/connection-check';
import { offloadStatus, runOffload, setMayFetch, setRobotHost } from '@main/offload-service';
import { LiveWatch, settledMs } from '@main/offload/live-logs';
import { SftpReader, type FoundFile } from '@main/offload/readers';
import { fetchRefusal } from '@main/offload/turbo';
import { startLibrary } from '@main/log-library/service';
import { dispatch, sync } from '@main/sync/engine';
import { goneMs, listEveryMs, refusedMs } from '@main/sync/planner';
import { systemcoreControlWord } from '@shared/turbo';

const root = '/home/systemcore/logs';
const at = (minutes: number) => new Date(Date.now() - 3_600_000 + minutes * 60_000);
const found = (path: string, size: number, minutes: number): FoundFile => ({ path: `${root}/${path}`, name: posix.basename(path), size, modified: at(minutes) });
const names = (paths: Iterable<string>) => [...paths].map((p) => posix.relative(root, p)).sort();

test('the newest log and Hoot session are live until they stop growing or are replaced', () => {
  const watch = new LiveWatch();
  const old = [found('WPILIB_1.wpilog', 10, 1), found('a/rio.hoot', 10, 1)];
  const now = [found('WPILIB_2.wpilog', 10, 5), found('b/rio.hoot', 10, 5), found('b/can.hoot', 10, 4)];
  const live = ['WPILIB_2.wpilog', 'b/can.hoot', 'b/rio.hoot'];
  assert.deepEqual(names(watch.look([...old, ...now], [root], 0)), live, 'the session is live whole');
  assert.deepEqual(names(watch.look([...old, ...now], [root], settledMs - 1)), live);
  assert.deepEqual(names(watch.look([...old, ...now], [root], settledMs)), [], 'not growing');
  const grown = found('WPILIB_2.wpilog', 20, 6);
  assert.deepEqual(names(watch.look([...old, grown, now[1], now[2]], [root], settledMs + 1)), ['WPILIB_2.wpilog'], 'growing again');
  // The robot restarted: a log not yet named takes its place.
  const next = new LiveWatch();
  next.look([...old, ...now], [root], 0);
  assert.deepEqual(names(next.look([...old, ...now, found('WPILIB_TBD_1.wpilog', 1, 9), found('c/rio.hoot', 1, 9)], [root], 1)), ['WPILIB_TBD_1.wpilog', 'c/rio.hoot']);
  // Even if they'd grown since the last look, before it restarted.
  const restarted = new LiveWatch();
  restarted.look([...old, ...now], [root], 0);
  const longer = now.map((file) => ({ ...file, size: 20, modified: at(8) }));
  const after = [found('WPILIB_3.wpilog', 1, 9), found('c/rio.hoot', 1, 9)];
  assert.deepEqual(names(restarted.look([...old, ...longer, ...after], [root], 1)), ['WPILIB_3.wpilog', 'c/rio.hoot'], 'finished at the first look');
  // Another bus's log in the same session, or a new log of the other kind,
  // doesn't finish one that's growing. Nor do old logs that turn up (a USB
  // drive plugged into the robot).
  const same = new LiveWatch();
  same.look([...old, ...now], [root], 0);
  assert.deepEqual(names(same.look([...old, ...longer, found('b/can2.hoot', 1, 9), found('WPILIB_0.wpilog', 10, 0)], [root], 1)),
    ['WPILIB_2.wpilog', 'b/can.hoot', 'b/can2.hoot', 'b/rio.hoot']);
  // Growing with an older time (its clock isn't set): live all the same.
  const unset = new LiveWatch();
  unset.look([found('a/x.hoot', 1, 1), found('b/y.hoot', 1, 5)], [root], 0);
  assert.ok(names(unset.look([found('a/x.hoot', 2, 2), found('b/y.hoot', 1, 5)], [root], 1)).includes('a/x.hoot'));
});

test("a SystemCore's control word, and when logs may be fetched unasked", async () => {
  const word = (flags: number) => systemcoreControlWord(Uint8Array.of(255, 255, 255, 255, 255, 255, 255, flags));
  assert.deepEqual(word(0x24 | 1), { enabled: true, autonomous: true, test: false, eStop: false, fmsAttached: false, dsAttached: true });
  assert.deepEqual(word(0x32), { enabled: false, autonomous: false, test: false, eStop: false, fmsAttached: true, dsAttached: true });
  assert.equal(systemcoreControlWord(new Uint8Array(4)), null);
  const port = (open: boolean, error = '') => async () => ({ port: 5810, service: '', open, milliseconds: null, error });
  const refusal = (flags: number | null) => fetchRefusal('robot', async () => (flags === null ? null : word(flags)), port(true));
  assert.equal(await refusal(0x20), '');
  assert.match(await refusal(0x24), /enabled/);
  assert.match(await refusal(0x30), /field/);
  assert.match(await refusal(null), /couldn't read/);
  assert.match(await fetchRefusal('robot', async () => null, port(false, 'No answer')), /couldn't read/);
  assert.equal(await fetchRefusal('robot', async () => null, port(false, nothingListening)), '', 'no robot code');
});

test('while connected, only finished logs are fetched; the last is settled when the robot goes', async (t) => {
  const home = app.getPath('userData');
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const data = join(home, 'data');
  const host = '127.0.0.1';
  await fs.writeFile(join(home, 'settings.json'), JSON.stringify({ addressMode: 'manual', manualAddress: host, dataDirectory: data, offloadDays: 0, usbLibrary: false }));

  let files = [found('WPILIB_20261225_010000.wpilog', 100, 1), found('WPILIB_20261225_020000.wpilog', 50, 5)];
  let reads: string[] = [];
  t.mock.method(SftpReader, 'connect', async () => ({
    connected: true,
    close() {},
    realpath: async (path: string) => (path === root ? path : null),
    walk: async (_root: string, _extensions: string[], _depth: number, onFiles: (files: FoundFile[]) => unknown) => { await onFiles(files.map((f) => ({ ...f }))); },
    read: (path: string, start: number, end: number) => { reads.push(posix.basename(path)); return Readable.from([Buffer.alloc(end - start, 7)]); }
  }) as unknown as SftpReader);
  // Why logs may not be fetched now: not asked of NetworkTables, where a
  // simulator on this computer could answer.
  let refusal = '';
  setMayFetch(async () => refusal);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const idle = () => sync.until(() => sync.idle());
  // That much later, everything that's due done.
  const later = async (ms: number) => {
    t.mock.timers.tick(ms);
    dispatch();
    await idle();
  };
  const look = () => later(listEveryMs.robot);
  await startLibrary();
  const [first, second] = files.map((f) => f.path);
  const here = (path: string) => fs.readdir(data, { recursive: true }).then((all) => all.find((p) => p.endsWith(posix.basename(path))));
  const isLive = async (path: string) => sync.state.robot.live.has((await here(path))!.split('\\').join('/'));

  // On connecting, everything's fetched.
  setRobotHost(host);
  await idle();
  assert.deepEqual(offloadStatus().lastRun?.errors, []);
  assert.deepEqual(reads.sort(), [first, second].map((p) => posix.basename(p)));
  assert.deepEqual([await isLive(first), await isLive(second)], [false, true]);

  // It grows: left alone, however often it's looked at. One deleted here
  // doesn't come back.
  reads = [];
  await fs.rm(join(data, (await here(first))!));
  const scanned = offloadStatus().scannedAt!;
  for (const size of [60, 70, 80]) {
    files = [files[0], { ...files[1], size, modified: at(size / 10) }];
    await look();
  }
  assert.deepEqual(reads, []);
  assert.ok(offloadStatus().scannedAt! > scanned, 'each look is a scan, though nothing was fetched');
  assert.deepEqual([...sync.state.copies.values()].filter((f) => f.store === 'robot').map((f) => f.bytes), [100, 80], 'the library sees them as they are now');
  assert.equal(await isLive(second), true);

  // Robot code restarts: the old log's finished, and is fetched whole, with
  // what it grew by since the last look. The new one isn't until it's
  // finished too.
  files = [files[0], { ...files[1], size: 90, modified: at(9) }, found('WPILIB_20261225_030000.wpilog', 5, 20)];
  // Not while it's being driven.
  refusal = 'the robot is enabled';
  await look();
  assert.deepEqual(reads, []);
  assert.equal(offloadStatus().waiting, refusal);
  assert.equal(await isLive(second), true, 'held until the rest is here');
  refusal = '';
  await later(refusedMs);
  assert.deepEqual(reads, [posix.basename(second)]);
  assert.equal(offloadStatus().waiting, '');
  assert.equal(await isLive(second), false);
  assert.equal((await fs.stat(join(data, (await here(second))!))).size, 90);
  assert.equal(offloadStatus().clearable?.files.length, 2, 'added to what may be cleared');
  files = [files[0], files[1], { ...files[2], size: 6, modified: at(21) }];
  await look();
  assert.equal(reads.length, 1, 'once');

  // Asked for: the one being written comes too, and is held until the
  // robot's gone. That's kept for the next launch.
  await runOffload(false, host);
  await idle();
  const third = files[2].path;
  assert.equal(await isLive(third), true);
  const index = async () => Object.values(JSON.parse(await fs.readFile(join(data, 'index', 'offloaded.json'), 'utf8')).files) as { originPath: string; live?: boolean }[];
  assert.deepEqual((await index()).filter((f) => f.live).map((f) => f.originPath), [third]);
  // Gone for a moment, then back: everything new is fetched again.
  await fs.rm(join(data, (await here(first))!));
  setRobotHost(null);
  await later(goneMs - 1);
  assert.equal(await isLive(third), true);
  reads = [];
  setRobotHost(host);
  await idle();
  assert.deepEqual(reads, [posix.basename(first)], 'the one deleted here');
  // A download that fails isn't tried again straight away.
  const connect = t.mock.method(SftpReader, 'connect', async () => { throw new Error('refused'); });
  files = [...files, found('WPILIB_20261225_040000.wpilog', 5, 30), found('WPILIB_20261225_050000.wpilog', 5, 40)];
  await look();
  const tries = connect.mock.callCount();
  assert.ok(tries >= 1 && tries <= 4, String(tries));
  await later(1000);
  assert.equal(connect.mock.callCount(), tries);
  setRobotHost(null);
  await later(goneMs);
  assert.equal(await isLive(third), false);
  assert.equal((await index()).some((f) => f.live), false);
});
