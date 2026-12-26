// Stands in for Electron where a test runs code from the main process that
// imports it (run.mjs): just the folders it asks for, in a temporary one.

import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const home = mkdtempSync(join(tmpdir(), 'diagnostics-app-'));

export const app = { getPath: () => home, getVersion: () => '0.0.0', isPackaged: false, on: () => {} };
export const shell = {};
export const dialog = {};
export const safeStorage = {};
export const nativeImage = {};
export const utilityProcess = {};
export class BrowserWindow {}
export class Notification {
  static isSupported = () => false;
}
