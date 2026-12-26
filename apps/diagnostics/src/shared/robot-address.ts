import type { RobotController } from './robot-controller';
import type { Settings } from './settings';

export interface RobotAddress {
  // What this address is, for the person reading the screen.
  label: string;
  host: string;
  // Which controllers could be there, the likelier first.
  controllers: RobotController[];
}

const either: RobotController[] = ['systemcore', 'roborio'];

// The controller's static address on the robot radio's network: 10.TE.AM.2,
// where TE.AM is the team number split before its last two digits
// (973 -> 10.9.73.2, 10973 -> 10.109.73.2). The same for both controllers.
export function teamIpAddress(teamNumber: number): string {
  return `10.${Math.floor(teamNumber / 100)}.${teamNumber % 100}.2`;
}

// The name the roboRIO announces over mDNS.
export function teamMdnsHost(teamNumber: number): string {
  return `roboRIO-${teamNumber}-FRC.local`;
}

// The name a SystemCore announces, the same for every team.
export const systemcoreMdnsHost = 'robot.local';

// The controllers' addresses when they're plugged in by USB, the same for
// every team. A SystemCore has one for macOS and Linux and another for
// Windows; both are tried everywhere, since they're checked at once anyway.
const usb: RobotAddress[] = [
  { label: 'roboRIO USB', host: '172.22.11.2', controllers: ['roborio'] },
  { label: 'SystemCore USB', host: '172.27.0.1', controllers: ['systemcore'] },
  { label: 'SystemCore USB (Windows)', host: '172.26.0.1', controllers: ['systemcore'] }
];
export const usbAddresses = usb.map(({ host }) => host);

// Every address worth trying for the robot, most likely first.
export function robotAddresses(settings: Settings): RobotAddress[] {
  if (settings.addressMode === 'manual') {
    return [{ label: 'Manual address', host: settings.manualAddress.trim(), controllers: either }];
  }

  const addresses: RobotAddress[] = [{ label: 'Robot network', host: teamIpAddress(settings.teamNumber), controllers: either }];
  if (settings.mdnsEnabled) {
    addresses.push(
      { label: 'roboRIO mDNS name', host: teamMdnsHost(settings.teamNumber), controllers: ['roborio'] },
      { label: 'SystemCore mDNS name', host: systemcoreMdnsHost, controllers: ['systemcore'] }
    );
  }
  addresses.push(...usb, { label: 'SystemCore Wi-Fi', host: '172.30.0.1', controllers: ['systemcore'] });
  return addresses;
}

// Which controllers could be at `host`: either, if it isn't one of the
// addresses above (the settings changed since the robot was found).
export function controllersAt(settings: Settings, host: string): RobotController[] {
  return robotAddresses(settings).find((address) => address.host === host)?.controllers ?? either;
}
