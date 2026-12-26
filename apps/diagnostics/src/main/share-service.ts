import { syncFile } from './staged-file';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, promises as fs } from 'node:fs';
import { join } from 'node:path';
import { dialog } from 'electron';
import { decodeShare, shareLink, type Snapshot } from '@shared/share';
import { loadSettings } from './settings-store';
import { signalLogs } from './signals-service';
import { dataDirectory } from './storage';

async function hash(path: string) {
  const h = createHash('sha256');
  for await (const chunk of createReadStream(path)) h.update(chunk);
  return h.digest('hex');
}

export async function createShare(snapshot: Snapshot) {
  const settings = await loadSettings();
  const log = (await signalLogs(settings)).find(log => log.localPath === snapshot.logId);
  if (!log?.localPath) throw Error('This WPILOG is no longer available.');
  const path = join(dataDirectory(settings), log.localPath);
  // Never put the local filename or its parent folders in a link.
  return shareLink({ ...snapshot, logId: await hash(path) }, (await fs.stat(path)).size);
}

export async function resolveShare(link: string, locate: boolean): Promise<Snapshot | null> {
  const { view, bytes } = await decodeShare(link);
  const settings = await loadSettings();
  const root = dataDirectory(settings);
  // A log's displayed size can include companion files. Check the WPILOG alone.
  for (const log of await signalLogs(settings)) {
    if (!log.localPath) continue;
    const file = join(root, log.localPath);
    if ((await fs.stat(file)).size === bytes && (await hash(file)) === view.logId)
      return { ...view, logId: log.localPath };
  }
  if (!locate) return null;
  const { filePaths } = await dialog.showOpenDialog({
    title: 'Locate shared WPILOG',
    properties: ['openFile'],
    filters: [{ name: 'WPILOG', extensions: ['wpilog'] }]
  });
  if (!filePaths.length) return null;
  if ((await fs.stat(filePaths[0])).size !== bytes) throw Error('Wrong WPILOG size.');
  const directory = ['logs', 'frc' + settings.teamNumber, 'shared', view.logId];
  const folder = join(root, ...directory);
  await fs.mkdir(folder, { recursive: true });
  const tmp = join(folder, randomUUID() + '.part');
  try {
    await fs.copyFile(filePaths[0], tmp);
    if ((await hash(tmp)) !== view.logId) throw Error('Wrong WPILOG checksum.');
    await syncFile(tmp, bytes);
    await fs.link(tmp, join(folder, 'shared.wpilog'));
  } finally {
    await fs.rm(tmp, { force: true });
  }
  return { ...view, logId: [...directory, 'shared.wpilog'].join('/') };
}
