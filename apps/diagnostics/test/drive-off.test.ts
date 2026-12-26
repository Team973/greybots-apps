// With Google Drive off, which it is until someone turns it on, its saved
// sign-in is never read. On a Mac or Linux the system's keyring isn't used at
// all: that can ask for a password.

import { app, safeStorage } from 'electron';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import { sessionPath } from '@main/log-library/google';
import { libraryAction, libraryState } from '@main/log-library/service';
import { seal } from '@main/log-library/sealed';
import { loadSettings, storeSettings } from '@main/settings-store';
import { sync } from '@main/sync/engine';
import { defaultSettings, normalizeSettings } from '@shared/settings';
import { FakeDrive } from './fake-drive';

test('the sign-in is only read once Drive is turned on, and that is remembered', async (t) => {
  const home = app.getPath('userData');
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const data = join(home, 'data');
  const session = sessionPath();
  await fs.mkdir(join(data, 'logs'), { recursive: true });
  await fs.writeFile(join(home, 'settings.json'), JSON.stringify({ dataDirectory: data, usbLibrary: false }));

  // Windows encrypts it, without asking for anything.
  const windows = process.platform === 'win32';
  const uses: string[] = [];
  const use = <T>(name: string, value: (arg: never) => T) => (arg: never) => { uses.push(name); return value(arg); };
  Object.assign(safeStorage, {
    isEncryptionAvailable: use('available', () => true), getSelectedStorageBackend: use('backend', () => 'x'),
    encryptString: use('encrypt', (s: string) => Buffer.from(s)), decryptString: use('decrypt', (b: Buffer) => b.toString())
  });
  // Signed in before, by a version that kept whether it's on in there.
  await fs.writeFile(session, await seal(JSON.stringify({
    client: { client_id: 'x', client_secret: 'y' }, refresh: 'r', email: 'someone', enabled: true, directory: data, pull: true, push: true,
    folder: { id: 'root', name: 'Team', writable: true }
  })));
  uses.length = 0;
  const drive = new FakeDrive();
  t.mock.method(globalThis, 'fetch', drive.fetch);
  const idle = () => sync.until(() => sync.idle());
  const savedOn = async () => JSON.parse(await fs.readFile(join(home, 'settings.json'), 'utf-8')).driveLibrary;

  assert.equal(defaultSettings.driveLibrary, false);
  assert.equal(normalizeSettings({ driveLibrary: 'yes' }).driveLibrary, false);

  // Everything else goes on without it.
  await libraryAction({ kind: 'open' });
  await libraryAction({ kind: 'refresh' });
  await libraryAction({ kind: 'refresh', store: 'drive' });
  await storeSettings({ ...(await loadSettings()), offloadDays: 3 });
  await assert.rejects(libraryAction({ kind: 'option', key: 'drivePush', value: true }), /Sign in/);
  await idle();
  const off = await libraryState();
  assert.deepEqual([off.options.drive, off.account, off.errors.drive], [false, '', undefined]);
  assert.deepEqual([uses, drive.requests], [[], []]);

  // Turned on, it's as it was left.
  await libraryAction({ kind: 'option', key: 'drive', value: true });
  await idle();
  const on = await libraryState();
  assert.deepEqual([on.options.drive, on.options.drivePull, on.options.drivePush, on.account], [true, true, true, 'someone']);
  assert.ok(drive.requests.length > 0);
  assert.equal(uses.includes('decrypt'), windows, String(uses));
  assert.equal(await savedOn(), true);

  // And off again, without a word to either.
  uses.length = 0;
  drive.requests = [];
  await libraryAction({ kind: 'option', key: 'drive', value: false });
  await libraryAction({ kind: 'refresh' });
  await idle();
  assert.equal(await savedOn(), false);
  assert.equal((await libraryState()).account, '');
  assert.deepEqual([uses, drive.requests], [[], []]);

  // Signing out forgets it, and leaves Drive off.
  await libraryAction({ kind: 'option', key: 'drive', value: true });
  uses.length = 0;
  await libraryAction({ kind: 'signOut' });
  assert.equal(await savedOn(), false);
  await assert.rejects(fs.stat(session), /ENOENT/);
  assert.deepEqual(uses, []);
  // On with nobody signed in: still nothing to unlock.
  await libraryAction({ kind: 'option', key: 'drive', value: true });
  assert.equal((await libraryState()).errors.drive, 'Sign in with Google.');
  assert.deepEqual(uses, []);
});
