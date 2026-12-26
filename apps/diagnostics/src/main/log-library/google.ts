import { app, shell } from 'electron';
import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { authorize, token, type DesktopClient } from './oauth';
import { Drive, type DriveIndex } from './drive';
import { canSeal, forgetKey, seal, unseal } from './sealed';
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
// Where the sign-in is remembered, encrypted (sealed.ts), for someone who
// chose to stay signed in.
const inData = (name: string) => join(app.getPath('userData'), name);
const windows = process.platform === 'win32';
export const sessionPath = () => inData(windows ? 'drive-session.bin' : 'drive-session.enc');
// Left on a Mac or Linux by earlier versions: one used the keyring, and one
// didn't encrypt it. Never read, only deleted.
const oldPaths = () => (windows ? [] : ['drive-session.bin', 'drive-session.json', 'drive-session.json.part'].map(inData));
// For someone who didn't: the folder and what was on, so signing in again is
// all there is to do. Nothing in it opens anything.
export const choicesPath = () => inData('drive-folder.json');
type Choices = Pick<Connection, 'folder' | 'directory' | 'pull' | 'push'>;
const remove = (paths: string[]) => Promise.all(paths.map((path) => fs.rm(path, { force: true })));
async function writePrivate(path: string, content: string | Buffer) {
  const tmp = path + '.part';
  // One left by a crash would keep its own permissions.
  await fs.rm(tmp, { force: true });
  await fs.writeFile(tmp, content, { mode: 0o600, flag: 'wx' });
  await publishFile(tmp, path);
}
let session: Connection | undefined;
let access = '',
  expires = 0;
// Whether this connection was actually saved or restored.
let persistent = false;
export const isGoogleSaved = () => persistent;
export const connection = () => session;

// Reads the saved sign-in, if there is one: only once Drive's been turned on.
let restoring: Promise<void> | undefined;
export const restoreGoogle = () => (restoring ??= restore().finally(() => { restoring = undefined; }));
async function restore() {
  if (session) return;
  await remove(oldPaths());
  try {
    const saved = await fs.readFile(sessionPath());
    if (!saved.length || !canSeal()) return;
    session = JSON.parse(await unseal(saved));
    persistent = true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw Error('Could not read the saved Google sign-in. Sign in again.');
  }
}
// Only signing in says whether to stay signed in. Later changes, such as to
// the folder, leave that as it is.
export async function saveGoogle(next?: Connection, stay = persistent) {
  const remember = !!next && stay && canSeal();
  if (remember) {
    await writePrivate(sessionPath(), await seal(JSON.stringify(next)));
    await remove([choicesPath()]);
  } else {
    await remove([sessionPath()]);
    await forgetKey();
    if (next) {
      const { folder, directory, pull, push } = next;
      await writePrivate(choicesPath(), JSON.stringify({ folder, directory, pull, push } satisfies Choices));
    } else await remove([choicesPath()]);
  }
  await remove(oldPaths());
  persistent = remember;
  session = next;
  if (!next) {
    access = '';
    expires = 0;
  }
}
// What was chosen last time, if this account can still open the folder.
async function lastChoices(google: Drive): Promise<Choices> {
  try {
    const last = JSON.parse(await fs.readFile(choicesPath(), 'utf-8')) as Choices;
    if (last.folder) {
      const folder = await google.folder(last.folder.id);
      return { folder, directory: last.directory, pull: last.pull === true, push: last.push === true && folder.writable };
    }
  } catch {
    // Chosen again instead.
  }
  return { pull: false, push: false };
}
export async function signIn(signal: AbortSignal, stay: boolean) {
  // Built in (electron.vite.config.ts). Not a secret: Google expects a desktop
  // app to carry its client, and PKCE protects the sign-in.
  const client = __GOOGLE_CLIENT__;
  if (!client) throw Error("This build of Diagnostics can't sign in to Google. Install a released version.");
  const auth = await authorize(client, (url) => shell.openExternal(url), signal);
  signal.throwIfAborted();
  if (!auth.refresh) throw Error('Google did not grant offline access. Try signing in again.');
  const google = new Drive(async () => auth.access, signal);
  const email = await google.user();
  if (!email) throw Error('No Google account returned.');
  const choices = await lastChoices(google);
  signal.throwIfAborted();
  await saveGoogle({ client, email, refresh: auth.refresh, ...choices }, stay);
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
