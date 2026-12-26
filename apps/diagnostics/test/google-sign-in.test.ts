// Signing in to Google Drive with the client that's built into the app:
// just the browser, and whether to stay signed in.

import { app, safeStorage, shell } from 'electron';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { get } from 'node:http';
import { join } from 'node:path';
import { test } from 'node:test';

import { choicesPath, connection, restoreGoogle, saveGoogle, sessionPath } from '@main/log-library/google';
import { keyPath, seal, unseal } from '@main/log-library/sealed';
import { libraryAction, libraryState } from '@main/log-library/service';

test('signing in uses the built-in client, and is only saved if asked', async (t) => {
  const home = app.getPath('userData');
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  await fs.mkdir(join(home, 'data/logs'), { recursive: true });
  await fs.writeFile(join(home, 'settings.json'), JSON.stringify({ dataDirectory: join(home, 'data'), usbLibrary: false, robotLibrary: false }));
  const windows = process.platform === 'win32';
  const keyring = <T>(answer: T) => { assert.ok(windows, 'the keyring can ask for a password'); return answer; };
  Object.assign(safeStorage, {
    isEncryptionAvailable: () => keyring(true), encryptString: (s: string) => keyring(Buffer.from(s)), decryptString: (b: Buffer) => keyring(b.toString())
  });
  // From versions that used the keyring everywhere and didn't encrypt it, and
  // a crash while saving.
  const old = ['drive-session.bin', 'drive-session.json'].map((name) => join(home, name));
  if (!windows) for (const path of old) await fs.writeFile(path, 'refresh');
  await fs.writeFile(sessionPath() + '.part', 'half', { mode: 0o644 });
  const files = async () => (await fs.readdir(home)).filter((file) => file.startsWith('drive-')).sort();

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
  let writable = true;
  t.mock.method(globalThis, 'fetch', async (input: string | URL, init: RequestInit = {}) => {
    const url = new URL(String(input));
    if (url.origin === 'https://oauth2.googleapis.com') {
      exchanged = (init.body as URLSearchParams).get('client_secret');
      return Response.json({ access_token: 'access', refresh_token: 'refresh', expires_in: 3600 });
    }
    if (url.pathname === '/drive/v3/files/root') {
      return Response.json({ id: 'root', name: 'Team', mimeType: 'application/vnd.google-apps.folder', trashed: false, capabilities: { canAddChildren: writable } });
    }
    if (url.pathname !== '/drive/v3/about') return Response.json({ files: [] });
    return Response.json({ user: { emailAddress: 'someone' } });
  });

  // Not staying: nothing that opens anything is written down.
  await libraryAction({ kind: 'signIn', stay: false });
  assert.deepEqual([asked, exchanged], ['demo.apps.googleusercontent.com', 'mock']);
  const state = await libraryState();
  assert.deepEqual([state.options.drive, state.account, state.persistent, state.errors.drive], [true, 'someone', false, 'Configure a Drive folder.']);
  await libraryAction({ kind: 'folder', value: 'root' });
  await libraryAction({ kind: 'option', key: 'drivePull', value: true });
  await libraryAction({ kind: 'option', key: 'drivePush', value: true });
  assert.deepEqual((await files()).filter((file) => !file.endsWith('.part')), ['drive-folder.json']);
  assert.doesNotMatch(await fs.readFile(choicesPath(), 'utf-8'), /refresh|access|someone|client/);

  // The next launch: signed out, and signing in brings back the folder, but
  // not Push for an account that can't.
  const choices = await fs.readFile(choicesPath());
  await saveGoogle();
  await fs.writeFile(choicesPath(), choices);
  await restoreGoogle();
  assert.equal(connection(), undefined);
  writable = false;
  await libraryAction({ kind: 'signIn', stay: true });
  const again = await libraryState();
  assert.deepEqual([again.folder, again.options.drivePull, again.options.drivePush, again.persistent], ['Team', true, false, true]);

  // Staying: encrypted, with this computer's own key.
  const bytes = await fs.readFile(sessionPath());
  const saved = JSON.parse(await unseal(bytes));
  assert.deepEqual([saved.client.client_id, saved.refresh], ['demo.apps.googleusercontent.com', 'refresh']);
  if (!windows) {
    assert.deepEqual(await files(), ['drive-session.enc', 'drive-session.key'], 'earlier versions\' are gone');
    assert.ok(!bytes.includes('refresh') && !bytes.includes('someone'));
    for (const path of [sessionPath(), keyPath()]) assert.equal((await fs.stat(path)).mode & 0o777, 0o600, 'only this user can read it');
    assert.notDeepEqual(await seal('same'), await seal('same'));
    // Another computer's key, or a changed file, opens nothing.
    const key = await fs.readFile(keyPath());
    await fs.writeFile(keyPath(), Buffer.alloc(32, 1));
    await assert.rejects(unseal(bytes));
    await fs.writeFile(keyPath(), key);
    await assert.rejects(unseal(Buffer.concat([bytes.subarray(0, -1), Buffer.from([bytes.at(-1)! ^ 1])])));
  }

  await libraryAction({ kind: 'signOut' });
  assert.deepEqual(await files(), []);
});
