import { app, dialog, safeStorage, shell } from 'electron';
import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { authorize, desktopClient, token, type DesktopClient } from './oauth';
import { Drive, type DriveIndex } from './drive';
import { publishFile } from '../staged-file';

type Connection = {
  client: DesktopClient;
  refresh: string;
  email: string;
  folder?: Awaited<ReturnType<Drive['folder']>>;
  directory?: string;
  pull: boolean;
  push: boolean;
};
const path = () => join(app.getPath('userData'), 'drive-session.bin');
let session: Connection | undefined;
let access = '',
  expires = 0;
// Status polling must never probe the OS keychain. Report whether this
// connection was actually saved or restored.
let persistent = false;
export const isGoogleSaved = () => persistent;
const canRemember = () =>
  safeStorage.isEncryptionAvailable() &&
  (process.platform !== 'linux' || safeStorage.getSelectedStorageBackend() !== 'basic_text');
export const connection = () => session;

// Reads the saved sign-in, if there is one: only once Drive's been turned on,
// since the system may ask for a password.
let restoring: Promise<void> | undefined;
export const restoreGoogle = () => (restoring ??= restore().finally(() => { restoring = undefined; }));
async function restore() {
  if (session) return;
  try {
    const encrypted = await fs.readFile(path());
    if (!encrypted.length || !canRemember()) return;
    session = JSON.parse(safeStorage.decryptString(encrypted));
    persistent = true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw Error('Could not unlock Drive. Sign in again.');
  }
}
export async function saveGoogle(next?: Connection) {
  // Only a new sign-in can opt a session into persistent storage. A
  // memory-only connection stays that way when sync preferences change.
  const remember = !!next && (session ? persistent : canRemember());
  if (remember) {
    const tmp = path() + '.part';
    await fs.writeFile(tmp, safeStorage.encryptString(JSON.stringify(next)), { mode: 0o600 });
    await publishFile(tmp, path());
  } else await fs.rm(path(), { force: true });
  persistent = remember;
  session = next;
  if (!next) {
    access = '';
    expires = 0;
  }
}
export async function signIn(signal: AbortSignal) {
  const choice = await dialog.showOpenDialog({
    title: 'Google Desktop OAuth client JSON',
    properties: ['openFile'],
    filters: [{ name: 'Desktop OAuth client', extensions: ['json'] }]
  });
  if (choice.canceled) return;
  const path = choice.filePaths[0];
  if ((await fs.stat(path)).size > 65536) throw Error('Choose a Google OAuth Desktop app JSON file.');
  const client = desktopClient(await fs.readFile(path, 'utf8'));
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
