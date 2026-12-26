// The USB folder last chosen in the Log Library and whether logs are pushed
// to it, remembered so that plugging the same stick back in carries on.
//
// The stick is known by an ID in a small hidden file in that folder, not by
// where it's mounted or its name: those change, and two sticks can share
// them. Another stick is never written to in its place.

import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';

export interface UsbMemory {
  id: string;
  // Where the folder was, and where it is on its drive.
  path: string;
  inside: string;
  push: boolean;
  // The data folder it goes with: another one's logs aren't pushed to it.
  directory: string;
}

const markerName = '.greybots-diagnostics-usb.json';

// A folder's ID, or '' if it has none.
export async function readId(folder: string): Promise<string> {
  try {
    const marker = join(folder, markerName);
    if (!(await fs.lstat(marker)).isFile()) return '';
    const { id } = JSON.parse(await fs.readFile(marker, 'utf-8')) as { id?: unknown };
    return typeof id === 'string' && /^[\w-]{8,64}$/.test(id) ? id : '';
  } catch {
    return '';
  }
}

// The folder's ID, given one if it has none. Throws if it can't be written.
export async function markFolder(folder: string): Promise<string> {
  const known = await readId(folder);
  if (known) return known;
  const id = randomUUID();
  await fs.writeFile(join(folder, markerName), JSON.stringify({ id }) + '\n', 'utf-8');
  return id;
}

// Where a folder is on its drive ('' for the drive itself, or none of them).
export function insideDrive(folder: string, roots: string[]): string {
  const root = roots.find((r) => folder === r || folder.startsWith(r.endsWith(sep) ? r : r + sep));
  return root ? relative(root, folder) : '';
}

// The remembered folder, if it's here now.
export async function findFolder(memory: UsbMemory, roots: string[]): Promise<string | null> {
  for (const folder of new Set([memory.path, ...roots.map((root) => join(root, memory.inside))])) {
    if ((await readId(folder)) === memory.id) return fs.realpath(folder).catch(() => null);
  }
  return null;
}

export async function loadUsbMemory(file: string): Promise<UsbMemory | null> {
  try {
    const m = JSON.parse(await fs.readFile(file, 'utf-8')) as Record<string, unknown>;
    if (![m.id, m.path, m.inside, m.directory].every((value) => typeof value === 'string') || !m.id) return null;
    return { id: m.id, path: m.path, inside: m.inside, directory: m.directory, push: m.push === true } as UsbMemory;
  } catch {
    return null;
  }
}

export async function saveUsbMemory(file: string, memory: UsbMemory): Promise<void> {
  await fs.mkdir(dirname(file), { recursive: true });
  await fs.writeFile(file + '.tmp', JSON.stringify(memory, null, 2), 'utf-8');
  await fs.rename(file + '.tmp', file);
}
