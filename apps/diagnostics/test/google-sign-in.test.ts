// Signing in to Google Drive with the client that's built into the app:
// nothing to choose, just the browser.

import { app, safeStorage, shell } from 'electron';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { get } from 'node:http';
import { join } from 'node:path';
import { test } from 'node:test';

import { sessionPath } from '@main/log-library/google';
import { libraryAction, libraryState } from '@main/log-library/service';

test('signing in uses the built-in client, and is remembered', async (t) => {
  const home = app.getPath('userData');
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  await fs.mkdir(join(home, 'data/logs'), { recursive: true });
  await fs.writeFile(join(home, 'settings.json'), JSON.stringify({ dataDirectory: join(home, 'data'), usbLibrary: false, robotLibrary: false }));
  const windows = process.platform === 'win32';
  const keyring = <T>(answer: T) => { assert.ok(windows, 'the keyring can ask for a password'); return answer; };
  Object.assign(safeStorage, {
    isEncryptionAvailable: () => keyring(true), encryptString: (s: string) => keyring(Buffer.from(s)), decryptString: (b: Buffer) => keyring(b.toString())
  });
  // From a version that used the keyring everywhere, and a crash while saving.
  const old = join(home, 'drive-session.bin');
  if (!windows) await fs.writeFile(old, 'encrypted');
  await fs.writeFile(sessionPath() + '.part', 'half', { mode: 0o644 });

  // The browser: Google sends whoever signed in back to the app.
  let asked = '';
  Object.assign(shell, {
    openExternal: async (url: string) => {
      const params = new URL(url).searchParams;
      asked = params.get('client_id')!;
      get(`${params.get('redirect_uri')}?state=${params.get('state')}&code=demo`).on('error', () => {});
    }
  });
  let exchanged: string | null = null;
  t.mock.method(globalThis, 'fetch', async (input: string | URL, init: RequestInit = {}) => {
    const url = new URL(String(input));
    if (url.origin === 'https://oauth2.googleapis.com') {
      exchanged = (init.body as URLSearchParams).get('client_secret');
      return Response.json({ access_token: 'access', refresh_token: 'refresh', expires_in: 3600 });
    }
    assert.equal(url.pathname, '/drive/v3/about');
    return Response.json({ user: { emailAddress: 'someone' } });
  });

  await libraryAction({ kind: 'signIn' });

  assert.deepEqual([asked, exchanged], ['demo.apps.googleusercontent.com', 'mock']);
  const state = await libraryState();
  assert.deepEqual([state.options.drive, state.account, state.persistent, state.errors.drive], [true, 'someone', true, 'Configure a Drive folder.']);
  const saved = JSON.parse(await fs.readFile(sessionPath(), 'utf-8'));
  assert.deepEqual([saved.client.client_id, saved.refresh], ['demo.apps.googleusercontent.com', 'refresh']);
  if (!windows) {
    assert.equal((await fs.stat(sessionPath())).mode & 0o777, 0o600, 'only this user can read it');
    await assert.rejects(fs.stat(old), /ENOENT/);
  }

  await libraryAction({ kind: 'signOut' });
  assert.deepEqual((await fs.readdir(home)).filter((file) => file.startsWith('drive-session')), []);
});
