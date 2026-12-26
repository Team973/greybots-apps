// The sync for real, with the services and stores it runs: files in
// temporary folders (one standing in for a USB stick) and a Drive in memory.

import { app, dialog, safeStorage } from 'electron';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';

import { data as kept } from '@main/log-library/local-store';
import { sessionPath } from '@main/log-library/google';
import { seal, unseal } from '@main/log-library/sealed';
import { libraryAction, libraryFiles, libraryState } from '@main/log-library/service';
import { usbChanged } from '@main/log-library/usb-store';
import { loadSettings, storeSettings } from '@main/settings-store';
import { dispatch, sync } from '@main/sync/engine';
import { FakeDrive } from './fake-drive';

const home = app.getPath('userData');
const data = join(home, 'data');
const stick = join(home, 'STICK');
const drive = new FakeDrive();
const day = '2026-11-07';
const logName = (n: number, ext = 'wpilog') => `FRC_20261107_${String(100000 + n)}.${ext}`;
const localPath = (name: string, root = data) => join(root, 'logs', 'frc973', day, name.endsWith('.hoot') ? 'ctre-hoot' : 'roborio', name);
const stickPath = (name: string, root = stick) => localPath(name, join(root, 'GreybotsDiagnostics-logs'));
async function put(path: string, contents: string) {
  await fs.mkdir(dirname(path), { recursive: true });
  await fs.writeFile(path, contents);
}
// Every file below a folder, by name, with what's in it.
async function logs(root: string) {
  const found: string[] = [];
  for (const path of await fs.readdir(root, { recursive: true }).catch(() => [] as string[])) {
    const full = join(root, path);
    if (/\.(wpilog|hoot|partial|part)$/.test(path) && (await fs.stat(full)).isFile()) found.push(`${basename(path)}=${await fs.readFile(full, 'utf-8')}`);
  }
  return found.sort();
}
const idle = () => sync.until(() => sync.idle());
const localChanged = () => dispatch({ type: 'changed', store: 'local' });
const [a, b, c, d, e] = [1, 2, 3, 4, 5].map((n) => logName(n));
const option = (key: 'drive' | 'drivePull' | 'drivePush' | 'usbPush' | 'usb', value: boolean) => libraryAction({ kind: 'option', key, value });
const saved = async () => JSON.parse(await unseal(await fs.readFile(sessionPath()))) as { pull: boolean; push: boolean };
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test('logs moving between this computer, a stick and Drive', async (t) => {
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  t.mock.method(globalThis, 'fetch', drive.fetch);
  Object.assign(safeStorage, { isEncryptionAvailable: () => true, getSelectedStorageBackend: () => 'x', encryptString: (s: string) => Buffer.from(s), decryptString: (s: Buffer) => s.toString() });
  await fs.writeFile(join(home, 'settings.json'), JSON.stringify({ dataDirectory: data, teamNumber: 973, usbAutoImport: true, driveLibrary: true }));
  await fs.writeFile(sessionPath(), await seal(JSON.stringify({
    client: { client_id: 'x', client_secret: 'y' }, refresh: 'r', email: 'someone', directory: data, pull: true, push: true,
    folder: { id: 'root', name: 'Team', writable: true }
  })));
  await put(localPath(a), 'log a');
  await put(localPath(b), 'log b, cut');
  const driveLogs = drive.add('logs', null);
  const folder = ['frc973', day, 'roborio'].reduce((parent, name) => drive.add(name, null, parent), driveLogs);
  drive.add(b, 'log b, cut short when first pulled', folder);
  drive.add(c, 'log c', folder);
  await put(stickPath(d), 'log d');
  await fs.mkdir(join(home, 'empty'));

  await t.test('each goes everywhere it should, once', async () => {
    Object.assign(dialog, { showOpenDialog: async () => ({ filePaths: [stick] }) });
    await libraryAction({ kind: 'open' });
    await libraryAction({ kind: 'usbFolder' });
    await option('usbPush', true);
    await idle();
    const all = [`${a}=log a`, `${b}=log b, cut short when first pulled`, `${c}=log c`, `${d}=log d`];
    assert.deepEqual(await logs(data), all, 'the longer one replaced the one here');
    assert.deepEqual(await logs(stick), all);
    assert.deepEqual(drive.logs(), all);
    assert.equal(drive.uploads, 2);
    assert.deepEqual(libraryFiles().map((f) => [f.name, [...f.copies].sort().join(), f.waiting]).sort(), [a, b, c, d].map((name) => [name, 'drive,local,usb', undefined]));
    assert.ok(libraryFiles().every((f) => f.session), 'each opens in Signals');
    const { errors, busy } = await libraryState();
    assert.deepEqual([errors.local, errors.usb, errors.drive, busy], [undefined, undefined, undefined, '']);
    // Looked at again, there's nothing to do.
    drive.requests = [];
    // It says how far it's got: the second time, of as many folders as before.
    const scans: string[] = [];
    drive.onRequest = async () => {
      const { scanning, busy } = await libraryState();
      scans.push(`${scanning.drive?.folder}/${scanning.drive?.folders} ${busy}`);
    };
    await libraryAction({ kind: 'refresh' });
    await idle();
    assert.ok(drive.requests.every((r) => r === 'GET /drive/v3/files'), String(drive.requests));
    drive.onRequest = () => {};
    assert.deepEqual(scans, drive.requests.map((_, i, all) => `${i + 1}/${all.length} Scanning Drive…`));
    assert.equal((await libraryState()).scanning.drive, undefined);
  });

  await t.test('one deleted here comes back from Drive, but not from a stick', async () => {
    await option('drive', false);
    await fs.rm(localPath(d));
    await fs.rm(localPath(a));
    localChanged();
    await idle();
    assert.deepEqual((await logs(data)).map((x) => x.split('=')[0]), [b, c]);
    // Unless it's asked for.
    const row = libraryFiles().find((f) => f.name === a)!;
    await libraryAction({ kind: 'transfer', store: 'usb', direction: 'pull', keys: [row.key] });
    assert.ok((await logs(data)).includes(`${a}=log a`));
    await option('drive', true);
    await idle();
    assert.ok((await logs(data)).includes(`${d}=log d`));
  });

  await t.test('a stick pulled out during a copy carries on when it is back, under any name', async () => {
    await option('drive', false);
    for (let i = 10; i < 30; i++) await put(localPath(logName(i)), `log ${i} `.repeat(20_000));
    localChanged();
    await sync.until(() => sync.doing('usb')?.kind === 'copy' && [...sync.state.copies.values()].filter((x) => x.store === 'usb').length > 8);
    const away = join(home, 'STICK 1');
    await fs.rename(stick, away);
    // Another one, at the same place, that nobody chose.
    await fs.mkdir(stick);
    await usbChanged();
    await idle();
    assert.deepEqual(await fs.readdir(stick), [], 'never written to');
    assert.equal((await libraryState()).errors.usb, 'USB folder disconnected.');
    assert.match(libraryFiles().find((f) => f.name === logName(10))!.waiting!.usb!, /plugged in/);
    const before = (await logs(away)).length;
    assert.ok(before < 24 && before > 8);
    await fs.rmdir(stick);
    await fs.rename(away, stick);
    await usbChanged();
    await idle();
    const there = await logs(stick);
    assert.equal(there.length, 24);
    assert.ok(there.every((x) => !x.includes('partial')), 'nothing half copied');
    assert.deepEqual(there, await logs(data));
  });

  await t.test('a Drive that refuses is left alone for a while, and asked again when someone does', async () => {
    drive.uploads = 0;
    drive.requests = [];
    drive.onRequest = (_method, url) => (url.pathname.startsWith('/upload/') ? Response.json({}, { status: 429 }) : undefined);
    await option('drive', true);
    await idle();
    await pause(300);
    assert.equal(drive.requests.filter((r) => r.startsWith('POST /upload/')).length, 1, 'one try, not one for each log');
    const row = libraryFiles().find((f) => f.name === logName(20))!;
    assert.match(row.waiting!.drive!, /429/);
    drive.onRequest = () => {};
    await libraryAction({ kind: 'transfer', store: 'drive', direction: 'push', keys: [row.key] });
    // It's working again, so the rest follow.
    await idle();
    assert.equal(drive.uploads, 20);
    assert.equal(drive.logs().length, 24);
    assert.ok(libraryFiles().every((f) => !f.waiting));
  });

  await t.test('with no internet, logs already in Drive are not said to be waiting', async () => {
    drive.onRequest = () => { throw new TypeError('fetch failed'); };
    await libraryAction({ kind: 'refresh', store: 'drive' });
    await sync.until(() => !!sync.state.stores.drive.error);
    assert.match((await libraryState()).errors.drive!, /Couldn't reach Google Drive/);
    assert.ok(libraryFiles().some((f) => f.copies.includes('drive')));
    assert.ok(libraryFiles().every((f) => !f.copies.includes('drive') || (!f.waiting && !f.sync)));
    drive.onRequest = () => {};
    await libraryAction({ kind: 'refresh', store: 'drive' });
    await idle();
    assert.equal((await libraryState()).errors.drive, undefined);
  });

  await t.test('stopping an upload stops it at once, and turns Push off', async () => {
    let reached = () => {};
    const uploading = new Promise<void>((resolve) => { reached = resolve; });
    let release = () => {};
    drive.onRequest = (method) => {
      if (method !== 'PUT') return;
      reached();
      return new Promise<void>((resolve) => { release = resolve; });
    };
    await put(localPath(e), 'log e');
    localChanged();
    await uploading;
    assert.equal((await libraryState()).driveActivity, 'push');
    await libraryAction({ kind: 'cancel', store: 'drive' });
    release();
    drive.onRequest = () => {};
    await idle();
    assert.equal((await libraryState()).options.drivePush, false);
    assert.equal((await libraryState()).options.usbPush, true);
    assert.deepEqual([(await saved()).push, (await saved()).pull], [false, true]);
    assert.ok(drive.logs().some((x) => x.startsWith(`${e}.partial=`)) && !drive.logs().some((x) => x.startsWith(`${e}=`)));
    assert.ok((await logs(stick)).includes(`${e}=log e`), 'USB carried on');
    await option('drivePush', true);
    await idle();
    assert.ok(drive.logs().includes(`${e}=log e`));
  });

  await t.test("a log the robot's writing waits, unless it is selected", async () => {
    const f = logName(6);
    const path = `logs/frc973/${day}/roborio/${f}`;
    dispatch({ type: 'live', logs: new Map([[path, new Date().toISOString()]]) });
    await put(localPath(f), 'log f');
    localChanged();
    await idle();
    const row = () => libraryFiles().find((x) => x.name === f)!;
    assert.deepEqual(row().copies, ['local']);
    assert.ok(row().live && /recorded by the robot/.test(row().waiting!.usb!));
    await libraryAction({ kind: 'transfer', store: 'usb', direction: 'push', keys: [row().key] });
    assert.deepEqual([...row().copies].sort(), ['local', 'usb']);
    dispatch({ type: 'live', logs: new Map() });
    await idle();
    assert.equal(row().copies.length, 3);
  });

  await t.test("two different logs by one name are both kept, and it isn't tried over and over", async () => {
    await put(localPath(logName(7)), 'one');
    await put(stickPath(logName(7)), 'another');
    dispatch({ type: 'changed', store: 'local' }, { type: 'changed', store: 'usb' });
    await idle();
    assert.equal(await fs.readFile(localPath(logName(7)), 'utf-8'), 'one');
    assert.equal(await fs.readFile(stickPath(logName(7)), 'utf-8'), 'another');
    const rows = libraryFiles().filter((x) => x.name === logName(7));
    assert.equal(rows.length, 2);
    assert.ok(rows.every((x) => /^Didn't copy/.test((x.waiting?.usb ?? x.waiting?.local)!)));
  });

  await t.test("another data folder starts over, and its logs aren't pushed to that stick", async () => {
    const other = join(home, 'other');
    await put(localPath(logName(8), other), 'log h');
    const [onStick, onDrive] = [await logs(stick), drive.logs()];
    await storeSettings({ ...(await loadSettings()), dataDirectory: other, usbAutoImport: false });
    await sync.until(() => kept.directory === other && sync.state.stores.local.known && sync.idle());
    assert.deepEqual(await logs(other), [`${logName(8)}=log h`]);
    assert.deepEqual([await logs(stick), drive.logs()], [onStick, onDrive]);
    assert.deepEqual(libraryFiles().filter((x) => x.copies.includes('local')).map((x) => x.name), [logName(8)]);
    // Back to the first: as it was.
    await storeSettings({ ...(await loadSettings()), dataDirectory: data });
    await sync.until(() => kept.directory === data && sync.state.wanted.usbPush && sync.state.stores.local.known && sync.idle());
    assert.equal((await libraryState()).options.usbPush, true);
    assert.equal((await libraryState()).options.drivePush, true);
  });
});
