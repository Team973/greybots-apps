import { app, safeStorage, shell } from 'electron';
import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { authorize, token, type DesktopClient } from './oauth';
import { Drive, type DriveIndex } from './drive';
import { publishFile } from '../staged-file';

type Connection = {
  // The one it signed in with, which its refresh token only works for.
  client: DesktopClient;
  refresh: string;
  email: string;
  folder?: Awaited<ReturnType<Drive['folder']>>;
  directory?: string;
  pull: boolean;
  push: boolean;
};
// Where the sign-in is remembered.
//
// Windows encrypts it for this user (DPAPI), which never asks for anything.
// On a Mac or Linux that would take the system's keyring, which can ask for a
// password: again after each update, for an app that isn't signed. There it's
// a file only this user can read. Any program run as this user could read it
// too, and with it everything the account can open in Drive; see "Where the
// sign-in is kept" in docs/log-library.md.
const encrypted = process.platform === 'win32';
const oldPath = () => join(app.getPath('userData'), 'drive-session.bin');
export const sessionPath = () => (encrypted ? oldPath() : join(app.getPath('userData'), 'drive-session.json'));
let session: Connection | undefined;
let access = '',
  expires = 0;
// Whether this connection was actually saved or restored.
let persistent = false;
export const isGoogleSaved = () => persistent;
const canRemember = () => !encrypted || safeStorage.isEncryptionAvailable();
export const connection = () => session;

// Reads the saved sign-in, if there is one: only once Drive's been turned on.
let restoring: Promise<void> | undefined;
export const restoreGoogle = () => (restoring ??= restore().finally(() => { restoring = undefined; }));
async function restore() {
  if (session) return;
  try {
    const saved = await fs.readFile(sessionPath());
    if (!saved.length || !canRemember()) return;
    session = JSON.parse(encrypted ? safeStorage.decryptString(saved) : saved.toString());
    persistent = true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw Error('Could not read the saved Google sign-in. Sign in again.');
  }
}
export async function saveGoogle(next?: Connection) {
  // Only a new sign-in can opt a session into persistent storage. A
  // memory-only connection stays that way when sync preferences change.
  const remember = !!next && (session ? persistent : canRemember());
  if (remember) {
    const text = JSON.stringify(next);
    const tmp = sessionPath() + '.part';
    // One left by a crash would keep its own permissions.
    await fs.rm(tmp, { force: true });
    await fs.writeFile(tmp, encrypted ? safeStorage.encryptString(text) : text, { mode: 0o600, flag: 'wx' });
    await publishFile(tmp, sessionPath());
  } else await fs.rm(sessionPath(), { force: true });
  // Left by a version that used the keyring here. Never read: that's what asks.
  if (!encrypted) await fs.rm(oldPath(), { force: true });
  persistent = remember;
  session = next;
  if (!next) {
    access = '';
    expires = 0;
  }
}
export async function signIn(signal: AbortSignal) {
  // Built in (electron.vite.config.ts). Not a secret: Google expects a desktop
  // app to carry its client, and PKCE protects the sign-in.
  const client = __GOOGLE_CLIENT__;
  if (!client) throw Error("This build of Diagnostics can't sign in to Google. Install a released version.");
  const auth = await authorize(client, (url) => shell.openExternal(url), signal);
  signal.throwIfAborted();
  if (!auth.refresh) throw Error('Google did not grant offline access. Try signing in again.');
  const email = await new Drive(async () => auth.access, signal).user();
  if (!email) throw Error('No Google account returned.');
  await saveGoogle({ client, email, refresh: auth.refresh, pull: false, push: false });
  access = auth.access;
  expires = auth.expires;
}
export function drive(signal: AbortSignal, index?: DriveIndex) {
  let refreshing: ReturnType<typeof token> | undefined;
  return new Drive(
    async () => {
      if (!session) throw Error('Sign in with Google first.');
      if (expires < Date.now() + 60000) {
        refreshing ??= token(
          session.client,
          { refresh_token: session.refresh, grant_type: 'refresh_token' },
          signal
        ).finally(() => {
          refreshing = undefined;
        });
        const auth = await refreshing;
        access = auth.access;
        expires = auth.expires;
      }
      return access;
    },
    signal,
    index
  );
}
