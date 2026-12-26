import { app, safeStorage } from 'electron';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { join } from 'node:path';

// Encrypts the saved Google sign-in.
//
// Windows does it for this user (DPAPI), which never asks for anything. On a
// Mac or Linux that would take the system's keyring, which can ask for a
// password: again after each update, for an app that isn't signed. There it's
// a random key made on this computer and kept in a file beside it. That only
// helps when the sign-in's file gets out without the key's: any program run
// as this user can read both. See "Where the sign-in is kept" in
// docs/log-library.md.
const system = process.platform === 'win32';
export const keyPath = () => join(app.getPath('userData'), 'drive-session.key');
const cipher = 'aes-256-gcm';
const [keyBytes, ivBytes, tagBytes] = [32, 12, 16];

export const canSeal = () => !system || safeStorage.isEncryptionAvailable();

async function newKey() {
  const key = randomBytes(keyBytes);
  // One that's there is no good, and would keep its own permissions.
  await fs.rm(keyPath(), { force: true });
  await fs.writeFile(keyPath(), key, { mode: 0o600, flag: 'wx' });
  return key;
}

export async function seal(text: string): Promise<Buffer> {
  if (system) return safeStorage.encryptString(text);
  const saved = await fs.readFile(keyPath()).catch(() => undefined);
  const key = saved?.length === keyBytes ? saved : await newKey();
  const iv = randomBytes(ivBytes);
  const c = createCipheriv(cipher, key, iv, { authTagLength: tagBytes });
  const body = Buffer.concat([c.update(text, 'utf-8'), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), body]);
}

export async function unseal(bytes: Buffer): Promise<string> {
  if (system) return safeStorage.decryptString(bytes);
  const d = createDecipheriv(cipher, await fs.readFile(keyPath()), bytes.subarray(0, ivBytes), { authTagLength: tagBytes });
  d.setAuthTag(bytes.subarray(ivBytes, ivBytes + tagBytes));
  return Buffer.concat([d.update(bytes.subarray(ivBytes + tagBytes)), d.final()]).toString('utf-8');
}

export const forgetKey = () => fs.rm(keyPath(), { force: true });
