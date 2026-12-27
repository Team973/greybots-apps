/// <reference types="vite/client" />

import type { DiagnosticsApi } from '@shared/ipc';
import type { SyncChange } from '@shared/sync';

declare global {
  // The app's version (package.json), put in by Vite (electron.vite.config.ts).
  const __APP_VERSION__: string;
  interface Window {
    // Put there by the preload script (src/preload/index.ts).
    recorder: import('@shared/performance').RecorderBridge;
    diagnostics: DiagnosticsApi;
    onSyncState: (receive: (change: SyncChange) => void) => () => void;
    onShareRequest: (receive: () => void) => () => void;
    onOpenRequest: (receive: () => void) => () => void;
    // The settings were saved, by this window or anything else.
    onSettingsChanged: (receive: () => void) => () => void;
    droppedFiles: { pathFor(file: File): string };
  }
}
