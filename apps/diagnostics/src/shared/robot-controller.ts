// The two controllers a robot can have: how to log in to each, and where its
// logs are. Which one a robot has isn't a setting: the login that works says
// (connectToRobot in main/offload/readers.ts). Nothing here may touch Node or
// the DOM.

import type { RobotLogLocation } from './offload';

export type RobotController = 'roborio' | 'systemcore';

export interface ControllerProfile {
  controller: RobotController;
  label: string;
  // The SSH login, the same on every one of them.
  username: string;
  password: string;
  // Where data logs and Hoot logs are: what's cleared is only ever in these.
  logDirectories: string[];
  // Pulled in this order (newest first within each).
  locations: RobotLogLocation[];
}

// WPILib's DataLogManager and CTRE's SignalLogger both write to a USB drive
// when one is plugged in (/u: a link to /media/sda1 on a roboRIO, to /U on a
// SystemCore) and to the user's own logs folder otherwise. Hoot files go in
// a folder per session, hence the depth.
const roborioLogs = ['/home/lvuser/logs', '/u/logs'];
const systemcoreLogs = ['/home/systemcore/logs', '/u/logs'];

export const controllerProfiles: Record<RobotController, ControllerProfile> = {
  roborio: {
    controller: 'roborio',
    label: 'roboRIO',
    username: 'lvuser',
    password: '',
    logDirectories: roborioLogs,
    // The small files with the most in them first, so they aren't stuck
    // behind Hoot logs, which can be hundreds of MB each.
    locations: [
      { source: 'roborio', label: 'WPILib data logs', directories: roborioLogs, extensions: ['.wpilog'], depth: 2 },
      // stdout and stderr of the robot program.
      { source: 'roborio', label: 'Robot program log', directories: ['/home/lvuser'], extensions: ['.log'], depth: 0 },
      { source: 'ctre-hoot', label: 'CTRE Hoot logs', directories: roborioLogs, extensions: ['.hoot'], depth: 2 }
    ]
  },
  systemcore: {
    controller: 'systemcore',
    label: 'SystemCore',
    // WPILib's public default.
    username: 'systemcore',
    password: 'systemcore',
    logDirectories: systemcoreLogs,
    // No program log: the robot program's output goes to the systemd
    // journal, not a file.
    locations: [
      // Filed under roborio like every other data log: the folder means "the
      // robot controller's data logs" to everything that reads the archive,
      // and a second one would split a team's logs in two.
      { source: 'roborio', label: 'WPILib data logs', directories: systemcoreLogs, extensions: ['.wpilog'], depth: 2 },
      { source: 'ctre-hoot', label: 'CTRE Hoot logs', directories: systemcoreLogs, extensions: ['.hoot'], depth: 2 }
    ]
  }
};
