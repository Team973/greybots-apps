// One import at a time, with its progress for the window to ask after.

import { BrowserWindow, dialog } from 'electron';

import type { ImportedFile, ImportProgress, ImportStatus, ImportSummary } from '@shared/import';
import type { IoArea } from '@shared/io-log';
import { ioLog } from './io-log';
import { importExtensions, importLogs } from './import/importer';
import { afterNewLogs, logIdsNow } from './reports';
import { loadSettings } from './settings-store';
import { dataDirectory } from './storage';
import { dispatch } from './sync/engine';
import { watched } from './sync/publisher';

const status = watched<ImportStatus>('imports', { running: false, progress: null, last: null });

const area = (options: ImportRun): IoArea => options.area ?? 'import';

export function importStatus(): ImportStatus {
  return { ...status };
}

export interface ImportRun {
  pathBase?: string;
  source?: string;
  area?: IoArea;
  signal?: AbortSignal;
  replacing?: Map<string, string>;
  onProgress?(progress: ImportProgress): void;
  onFile?(file: ImportedFile): void;
}

// Resolves when it's done, to what happened (or why it didn't start).
// `area` is where its lines go in the transfer log (a USB drive's, or a
// person's import).
export async function runImport(paths: string[], fallbackTeam: number,
  options: ImportRun = {}): Promise<ImportSummary | string> {
  if (status.running) return 'An import is already running.';
  if (!Number.isInteger(fallbackTeam) || fallbackTeam < 1 || fallbackTeam > 99999) return 'Enter a team number from 1 to 99999.';
  if (paths.length === 0) return 'Nothing to import.';
  status.running = true;
  // USB's own import is the sync's: one someone starts, it waits for.
  const byHand = area(options) !== 'usb-import';
  if (byHand) dispatch({ type: 'importing', on: true });
  const startedAt = new Date().toISOString();
  const logArea = area(options);
  try {
    const settings = await loadSettings();
    const directory = dataDirectory(settings);
    // The logs there before, so the pipelines run on the new ones after.
    const before = await logIdsNow(settings);
    const { files, problems } = await importLogs(directory, paths, {
      fallbackTeam,
      pathBase: options.pathBase,
      signal: options.signal,
      replacing: options.replacing,
      onProgress: (progress) => {
        status.progress = { ...progress };
        options.onProgress?.(progress);
      },
      onFile: (file) => {
        options.onFile?.(file);
        ioLog({
        area: logArea,
        op: 'import',
        outcome: file.outcome === 'copied' ? 'ok' : file.outcome === 'already-here' ? 'skip' : 'fail',
        path: file.from,
        message: [file.outcome === 'already-here' ? 'already here' : '', file.message, file.localPath ? `to ${file.localPath}` : ''].filter(Boolean).join(': ')
        });
      }
    });
    if (files.length === 0 && problems.length === 0) {
      problems.push(`No logs found. Logs are ${importExtensions.join(', ')} files, or zip files of them.`);
    }
    status.last = { startedAt, ...(options.source ? { source: options.source } : {}), finishedAt: new Date().toISOString(), files, problems };
    for (const problem of problems) ioLog({ area: logArea, op: 'import', outcome: 'fail', message: problem });
    afterNewLogs(before, 'import', files.flatMap((f) => (f.grew && f.localPath ? [f.localPath] : []))).catch(() => {});
    return status.last;
  } finally {
    status.running = false;
    status.progress = null;
    dispatch({ type: 'changed', store: 'local' });
    if (byHand) dispatch({ type: 'importing', on: false });
  }
}

// A file picker for logs and zips, or a folder picker. Resolves to what
// was picked, or [] if cancelled.
export async function chooseImport(folders: boolean): Promise<string[]> {
  const options: Electron.OpenDialogOptions = folders
    ? { title: 'Choose folders of logs to import', properties: ['openDirectory', 'multiSelections'] }
    : {
        title: 'Choose logs to import',
        properties: ['openFile', 'multiSelections'],
        filters: [
          { name: 'Logs and zip files', extensions: [...importExtensions.map((e) => e.slice(1)), 'zip'] },
          { name: 'All files', extensions: ['*'] }
        ]
      };
  const window = BrowserWindow.getFocusedWindow();
  const result = window ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options);
  return result.canceled ? [] : result.filePaths;
}
