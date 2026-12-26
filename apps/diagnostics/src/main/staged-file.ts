import { promises as fs } from 'node:fs';
import { dirname } from 'node:path';

// Flush just this file before making its final name visible. On filesystems
// that support it, also persist the directory entry after the rename.
export async function syncFile(part: string, expected?: number) {
  const file = await fs.open(part, 'r+');
  try {
    if (expected !== undefined && (await file.stat()).size !== expected)
      throw Error('Incomplete file, size mismatch.');
    await file.sync();
  } finally {
    await file.close();
  }
}

export async function publishFile(part: string, target: string, expected?: number) {
  await syncFile(part, expected);
  await fs.rename(part, target);
  if (process.platform === 'win32') return;
  const directory = await fs.open(dirname(target), 'r').catch(() => null);
  if (!directory) return;
  try {
    await directory.sync().catch((e: NodeJS.ErrnoException) => {
      if (!['EINVAL', 'ENOTSUP', 'ENOSYS'].includes(e.code ?? '')) throw e;
    });
  } finally {
    await directory.close();
  }
}
