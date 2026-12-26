import { robotAddresses, usbAddresses } from '@shared/robot-address';
import type { Settings } from '@shared/settings';
import { checkPort } from '../connection-check';

// Where the robot answers on the SSH port, or null. USB if it answers
// there: a cable is faster and steadier than the radio. Otherwise the first
// address, in the order they're listed. Every address is tried at once, and
// the answer comes as soon as it's known: a USB address answering doesn't
// wait for any other (the other controller's USB address included) to time
// out.
export async function findRobot(
  settings: Settings,
  check: (host: string) => Promise<boolean> = async (host) => (await checkPort(host, 22, 'SSH')).open
): Promise<string | null> {
  const hosts = robotAddresses(settings).map(({ host }) => host);
  const answers = new Map(hosts.map((host) => [host, check(host).catch(() => false)]));
  // A manual address is only ever itself, whatever it is.
  const usb = settings.addressMode === 'manual' ? [] : hosts.filter((host) => usbAddresses.includes(host));
  const overUsb = await Promise.any(
    usb.map(async (host) => {
      if (await answers.get(host)) return host;
      throw new Error('No answer');
    })
  ).catch(() => null);
  if (overUsb) return overUsb;
  for (const host of hosts) {
    if (await answers.get(host)) return host;
  }
  return null;
}
