import type { LibraryAction } from '@shared/log-library';
import type { Settings } from '@shared/settings';

const storeLabels = { local: 'Local', usb: 'USB', robot: 'Robot', drive: 'Drive' };

// These messages survive redaction. Never include arbitrary IPC values,
// folder URLs, selected file keys or a serialized settings object.
export function libraryRequest(action: LibraryAction): string | undefined {
  switch (action.kind) {
    case 'option': {
      const labels = {
        robot: 'Robot',
        usb: 'USB',
        drive: 'Drive',
        drivePull: 'Drive Pull',
        drivePush: 'Drive Push',
        usbPush: 'USB Push'
      };
      if (
        typeof action.key !== 'string' ||
        !Object.hasOwn(labels, action.key) ||
        typeof action.value !== 'boolean'
      )
        return;
      return labels[action.key] + (action.value ? ' on' : ' off');
    }
    case 'cancel':
      return 'Stop transfer';
    case 'refresh':
      if (action.store === undefined) return 'Refresh library';
      if (!Object.hasOwn(storeLabels, action.store)) return;
      return 'Rescan ' + storeLabels[action.store];
    case 'transfer':
      if (
        (action.store === 'drive' || action.store === 'usb') &&
        (action.direction === 'push' || action.direction === 'pull') &&
        Array.isArray(action.keys)
      )
        return (
          (action.store === 'drive' ? 'Drive' : 'USB') +
          ' manual ' +
          action.direction +
          ' (' +
          action.keys.length +
          ' selected)'
        );
  }
}

export function syncSettingsChanges(before: Settings, after: Settings): string[] {
  const changes: string[] = [];
  for (const [key, label] of [
    ['robotLibrary', 'Robot'],
    ['usbLibrary', 'USB'],
    ['driveLibrary', 'Drive'],
    ['autoOffload', 'Robot Pull'],
    ['usbAutoImport', 'USB Pull']
  ] as const) {
    if (before[key] !== after[key]) changes.push(label + (after[key] ? ' on' : ' off'));
  }
  if (before.driveUploadWorkers !== after.driveUploadWorkers && Number.isInteger(after.driveUploadWorkers))
    changes.push('Drive upload workers ' + after.driveUploadWorkers);
  return changes;
}
