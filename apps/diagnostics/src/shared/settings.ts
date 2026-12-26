// The app's settings: how to reach the robot, and where offloaded data
// lives. Used by both the main process (which stores them) and the window
// (which edits them), so nothing here may touch Node or the DOM.

import { defaultShortcuts, normalizeShortcuts, shortcutErrors, type Shortcuts } from './shortcuts';

// 'team' works the robot's addresses out from the team number; 'manual' uses
// the address typed in (a robot on a bench network, a simulator, ...).
export type AddressMode = 'team' | 'manual';

export const maxDriveWorkers = 4;
export function driveWorkerCount(value: unknown): number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= maxDriveWorkers ? value : 1;
}

export interface Settings {
  driveUploadWorkers: number;
  robotLibrary: boolean;
  usbLibrary: boolean;
  // Google Drive's on. Kept here rather than with the sign-in, which is
  // encrypted: with Drive off, the system's keyring is never touched.
  driveLibrary: boolean;
  // An AI assistant on this computer can use the app (main/mcp/).
  mcpServer: boolean;
  teamNumber: number;
  addressMode: AddressMode;
  // An IP address or hostname. Only used in manual mode.
  manualAddress: string;
  // Whether to look for the robot by its mDNS name. Finding coprocessors by
  // mDNS comes later (issue #91).
  mdnsEnabled: boolean;
  // Whether to pull the robot's logs as soon as it shows up on the network.
  autoOffload: boolean;
  // Only logs recorded in this many days are pulled; 0 pulls everything. A
  // robot can hold gigabytes of old logs, which shouldn't hold up today's.
  offloadDays: number;
  // Whether to import logs from a USB drive as soon as it's plugged in (its
  // GreybotsDiagnostics-logs or logs folder; see usb.ts).
  usbAutoImport: boolean;
  // Whether the person accepted CTRE's licence, which owlet (the tool that
  // reads Hoot logs) comes under. Owlet isn't downloaded until they do.
  ctreLicenseAccepted: boolean;
  // Where logs and results are kept. Empty means the default folder, which
  // only the main process can name (it depends on the operating system).
  dataDirectory: string;
  // Keyboard shortcuts that work anywhere in the app (shortcuts.ts).
  shortcuts: Shortcuts;
}

export const defaultSettings: Settings = {
  driveUploadWorkers: 1,
  robotLibrary: true,
  usbLibrary: true,
  driveLibrary: false,
  mcpServer: false,
  teamNumber: 973,
  addressMode: 'team',
  manualAddress: '',
  mdnsEnabled: true,
  autoOffload: true,
  offloadDays: 7,
  usbAutoImport: true,
  ctreLicenseAccepted: false,
  dataDirectory: '',
  shortcuts: { ...defaultShortcuts }
};

export const maxTeamNumber = 99999;

export const maxOffloadDays = 3650;

export type SettingsErrors = Partial<Record<keyof Settings, string>>;

// What's wrong with a set of settings, by field. Empty when they're fine.
export function settingsErrors(settings: Settings): SettingsErrors {
  const errors: SettingsErrors = {};

  if (!Number.isInteger(settings.teamNumber) || settings.teamNumber < 1 || settings.teamNumber > maxTeamNumber) {
    errors.teamNumber = `Enter a team number from 1 to ${maxTeamNumber}.`;
  }

  if (!Number.isInteger(settings.offloadDays) || settings.offloadDays < 0 || settings.offloadDays > maxOffloadDays) {
    errors.offloadDays = `Enter a number of days from 0 to ${maxOffloadDays}, or 0 for all logs.`;
  }

  if (settings.addressMode === 'manual') {
    const address = settings.manualAddress.trim();
    if (address === '') errors.manualAddress = 'Enter an IP address or hostname.';
    else if (!/^[A-Za-z0-9.:_-]+$/.test(address)) errors.manualAddress = "That doesn't look like an IP address or hostname.";
  }

  const shortcuts = shortcutErrors(settings.shortcuts);
  if (shortcuts) errors.shortcuts = shortcuts;

  return errors;
}

// Settings read from disk or sent from the window can't be trusted to have
// the right shape (an older version, a hand-edited file). Anything missing or
// of the wrong type falls back to its default.
export function normalizeSettings(raw: unknown): Settings {
  const input = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;

  return {
    driveUploadWorkers: driveWorkerCount(input.driveUploadWorkers),
    robotLibrary: input.robotLibrary !== false,
    usbLibrary: input.usbLibrary !== false,
    driveLibrary: input.driveLibrary === true,
    mcpServer: input.mcpServer === true,
    teamNumber: typeof input.teamNumber === 'number' && Number.isFinite(input.teamNumber)
      ? Math.trunc(input.teamNumber)
      : defaultSettings.teamNumber,
    addressMode: input.addressMode === 'manual' ? 'manual' : 'team',
    manualAddress: typeof input.manualAddress === 'string' ? input.manualAddress.trim() : defaultSettings.manualAddress,
    mdnsEnabled: typeof input.mdnsEnabled === 'boolean' ? input.mdnsEnabled : defaultSettings.mdnsEnabled,
    autoOffload: typeof input.autoOffload === 'boolean' ? input.autoOffload : defaultSettings.autoOffload,
    ctreLicenseAccepted: input.ctreLicenseAccepted === true,
    offloadDays: typeof input.offloadDays === 'number' && Number.isFinite(input.offloadDays)
      ? Math.trunc(input.offloadDays)
      : defaultSettings.offloadDays,
    usbAutoImport: typeof input.usbAutoImport === 'boolean' ? input.usbAutoImport : defaultSettings.usbAutoImport,
    dataDirectory: typeof input.dataDirectory === 'string' ? input.dataDirectory.trim() : defaultSettings.dataDirectory,
    shortcuts: normalizeShortcuts(input.shortcuts)
  };
}
