// A roboRIO or a SystemCore: which login is tried where, that a login turned
// down (or hung up on) says so, log names from both, a SystemCore's logs
// downloaded and cleared, and that nothing on one is ever paused.

import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import { Readable } from 'node:stream';
import { Server } from 'ssh2';

import { clearLogs, type ClearCandidate, type RobotEntry, type RobotFiles } from '@main/offload/clear';
import { offloadLogs } from '@main/offload/offload';
import { connectToRobot, LoginError, SftpReader, type FileReader, type OnFiles } from '@main/offload/readers';
import { pauseRefusal, pauseRobotCode } from '@main/offload/turbo';
import { isUnnamedLog, parseLogName } from '@shared/offload';
import { controllersAt, robotAddresses } from '@shared/robot-address';
import { controllerProfiles, type ControllerProfile, type RobotController } from '@shared/robot-controller';
import { defaultSettings } from '@shared/settings';
import { controlWord } from '@shared/turbo';

const team = { ...defaultSettings, teamNumber: 973, addressMode: 'team' as const, mdnsEnabled: true };
const { roborio, systemcore } = controllerProfiles;

function addresses() {
  const by = Object.fromEntries(robotAddresses(team).map((a) => [a.host, a.controllers]));
  assert.deepEqual(by, {
    '10.9.73.2': ['systemcore', 'roborio'],
    'roboRIO-973-FRC.local': ['roborio'],
    'robot.local': ['systemcore'],
    '172.22.11.2': ['roborio'],
    '172.27.0.1': ['systemcore'],
    '172.26.0.1': ['systemcore'],
    '172.30.0.1': ['systemcore']
  });
  assert.equal(robotAddresses(team)[0].host, '10.9.73.2');
  assert.ok(!robotAddresses({ ...team, mdnsEnabled: false }).some((a) => a.host.endsWith('.local')));
  assert.deepEqual(controllersAt({ ...team, addressMode: 'manual', manualAddress: 'bench' }, 'bench'), ['systemcore', 'roborio']);
  assert.deepEqual(controllersAt(team, 'somewhere-else'), ['systemcore', 'roborio']);
}

async function choosingALogin() {
  const either: RobotController[] = ['systemcore', 'roborio'];
  const reader = {} as SftpReader;
  // A robot that takes `accepts`, and turns the rest down as `error` says.
  const robot = (accepts: RobotController | null, error: () => Error = () => new LoginError('no', true)) => {
    const tried: string[] = [];
    const connect = async (_host: string, profile: ControllerProfile) => {
      tried.push(profile.username);
      if (profile.controller !== accepts) throw error();
      return reader;
    };
    return { tried, connect };
  };

  const core = robot('systemcore');
  assert.equal((await connectToRobot('10.0.0.1', either, core.connect)).profile, systemcore);
  assert.deepEqual(core.tried, ['systemcore']);

  const rio = robot('roborio');
  assert.equal((await connectToRobot('10.9.73.2', either, rio.connect)).profile, roborio);
  assert.deepEqual(rio.tried, ['systemcore', 'lvuser'], 'a refused login falls through');
  await connectToRobot('10.9.73.2', either, rio.connect);
  assert.deepEqual(rio.tried.slice(2), ['lvuser'], 'then the one that worked there comes first');
  // The robot was swapped for the other kind.
  assert.equal((await connectToRobot('10.9.73.2', either, robot('systemcore').connect)).profile, systemcore);

  // Not reached, or too slow: no use trying another login.
  for (const error of [() => new LoginError('Timed out while waiting for handshake', false), () => new Error('odd')]) {
    const slow = robot('roborio', error);
    await assert.rejects(connectToRobot('10.0.0.2', either, slow.connect), /Timed out|odd/);
    assert.deepEqual(slow.tried, ['systemcore']);
  }

  // Only the logins the address could have (and, clearing, only the one
  // the logs came from).
  const other = robot('roborio');
  await assert.rejects(connectToRobot('172.27.0.1', ['systemcore'], other.connect), /refused/);
  assert.deepEqual(other.tried, ['systemcore']);

  await assert.rejects(connectToRobot('10.0.0.3', either, robot(null).connect), (error: Error) => {
    assert.match(error.message, /systemcore \(SystemCore\), lvuser \(roboRIO\)/);
    assert.doesNotMatch(error.message, /password|systemcore.*systemcore.*systemcore/i, 'no passwords');
    return true;
  });
}

const within = <T>(promise: Promise<T>, ms = 3000) => {
  let timer: ReturnType<typeof setTimeout>;
  const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('it hung')), ms); });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
};

const refusal = (refused: boolean) => (error: unknown) => {
  assert.ok(error instanceof LoginError, String(error));
  assert.equal(error.refused, refused, error.message);
  return true;
};

// Over a real connection, to servers on this computer.
async function loggingIn() {
  // Closed before anything was said: not about the login.
  const closer = createServer((socket) => socket.end());
  await new Promise<void>((resolve) => closer.listen(0, '127.0.0.1', resolve));
  await assert.rejects(within(SftpReader.connect('127.0.0.1', systemcore, (closer.address() as AddressInfo).port)), refusal(false));
  closer.close();

  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs1', format: 'pem' }, publicKeyEncoding: { type: 'pkcs1', format: 'pem' } });
  // As a SystemCore does: hangs up on a user it doesn't have, says no to a
  // wrong password.
  const server = new Server({ hostKeys: [privateKey] }, (client) => {
    client.on('error', () => {});
    client.on('authentication', (ctx) => {
      if (ctx.username !== 'systemcore') client.end();
      else if (ctx.method === 'password' && ctx.password === 'systemcore') ctx.accept();
      else ctx.reject(['password']);
    });
    client.on('session', (accept) => accept().on('sftp', (acceptSftp) => { acceptSftp(); }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  await assert.rejects(within(SftpReader.connect('127.0.0.1', roborio, port)), refusal(true));
  await assert.rejects(within(SftpReader.connect('127.0.0.1', { username: 'systemcore', password: 'wrong' }, port)), refusal(true));
  const reader = await within(SftpReader.connect('127.0.0.1', systemcore, port));
  assert.equal(reader.connected, true);
  reader.close();
  server.close();
  // Nothing listening.
  await assert.rejects(within(SftpReader.connect('127.0.0.1', systemcore, port)), refusal(false));
}

function names() {
  const recorded = new Date('2026-12-24T03:07:37.000Z');
  for (const prefix of ['FRC', 'WPILIB']) {
    assert.deepEqual(parseLogName(`${prefix}_20261224_030737.wpilog`), { recorded, match: null });
    assert.deepEqual(parseLogName(`${prefix}_20261224_030737_CASJ_Q42.wpilog`), { recorded, match: { event: 'CASJ', type: 'qualification', number: 42 } });
    assert.deepEqual(parseLogName(`${prefix}_20261224_030737_CASJ_E3.2.wpilog`), { recorded, match: { event: 'CASJ', type: 'elimination', number: 3, suffix: 2 } });
    assert.deepEqual(parseLogName(`${prefix}_20261224_030737_CASJ_T5.wpilog`), { recorded, match: null }, 'a type WPILib does not know');
    assert.deepEqual(parseLogName(`${prefix}_TBD_cbd6c422583e0a1d.wpilog`), { recorded: null, match: null });
    assert.equal(isUnnamedLog(`${prefix}_TBD_cbd6c422583e0a1d.wpilog`), true);
    assert.equal(isUnnamedLog(`${prefix}_20261224_030737.wpilog`), false);
  }
  assert.equal(parseLogName('OTHER_20261224_030737.wpilog').recorded, null);
}

const logs = '/home/systemcore/logs';
const at = (minutes: number) => new Date(Date.UTC(2026, 11, 24, 3, 0) + minutes * 60_000);
const file = (name: string, size: number, minutes: number): RobotEntry => ({ name, folder: false, size, modified: at(minutes) });
const folder = (name: string): RobotEntry => ({ name, folder: true, size: 0, modified: at(0) });

// A SystemCore's files in memory, laid out as the team's is.
class FakeSystemCore implements FileReader, RobotFiles {
  readonly connected = true;
  tree: Record<string, RobotEntry[]> = {
    '/home/systemcore': [folder('logs'), file('robot.log', 5, 0)],
    [logs]: [
      file('WPILIB_20261224_025703.wpilog', 100, 7),
      file('WPILIB_20261224_030737_CASJ_Q1.wpilog', 100, 13),
      file('WPILIB_TBD_cbd6c422583e0a1d.wpilog', 100, 1),
      file('WPILIB_20261224_033000.wpilog', 100, 38),
      folder('2025-10-13_16-16-15'),
      folder('2026-12-23_19-07-25')
    ],
    [`${logs}/2025-10-13_16-16-15`]: [file('2026-12-23_18-57-03.hoot', 300, 7)],
    [`${logs}/2026-12-23_19-07-25`]: [file('2026-12-23_19-07-30.hoot', 200, 13)]
  };
  async walk(directory: string, extensions: string[], depth: number, onFiles: OnFiles): Promise<void> {
    const entries = this.tree[directory] ?? [];
    await onFiles(entries.filter((e) => !e.folder && extensions.includes(posix.extname(e.name)))
      .map(({ name, size, modified }) => ({ path: posix.join(directory, name), name, size, modified })));
    if (depth > 0) for (const e of entries.filter((x) => x.folder)) await this.walk(posix.join(directory, e.name), extensions, depth - 1, onFiles);
  }
  async realpath(directory: string) { return this.tree[directory] ? directory : null; }
  read(_path: string, start: number, end: number) { return Readable.from([Buffer.alloc(end - start, 7)]); }
  close() {}
  async list(path: string) { return this.tree[path]?.map((e) => ({ ...e })) ?? null; }
  async remove(path: string) {
    this.tree[posix.dirname(path)] = this.tree[posix.dirname(path)].filter((e) => e.name !== posix.basename(path));
  }
  async removeFolder(path: string) {
    delete this.tree[path];
    await this.remove(path);
  }
}

async function downloadAndClear() {
  const directory = await fs.mkdtemp(join(tmpdir(), 'diagnostics-systemcore-'));
  try {
    const robot = new FakeSystemCore();
    const job = { label: 'From the robot', reader: robot, origin: 'robot' as const, robot: 'frc973', locations: systemcore.locations, since: null };
    const result = await offloadLogs(directory, job, () => {});
    assert.deepEqual(result.errors, []);
    const where = Object.fromEntries(result.pulled.map((f) => [f.name, f.localPath.split('/').at(-2)]));
    assert.deepEqual(where, {
      'WPILIB_20261224_025703.wpilog': 'roborio',
      'WPILIB_20261224_030737_CASJ_Q1.wpilog': 'roborio',
      'WPILIB_20261224_033000.wpilog': 'roborio',
      '2026-12-23_18-57-03.hoot': 'ctre-hoot',
      '2026-12-23_19-07-30.hoot': 'ctre-hoot'
    }, 'WPILIB_TBD_ and the .log are left');
    const again = await offloadLogs(directory, job, () => {});
    assert.deepEqual([again.copied, again.skipped], [0, 5]);

    // Clearing, asked to delete the unnamed logs as well: every other check
    // would let them go (old, unchanged, the copy here whole).
    const unnamed = (name: string): ClearCandidate => ({ path: `${logs}/${name}`, name, size: 100, modified: at(1).toISOString(), localPath: name });
    robot.tree[logs].push(file('WPILIB_TBD_1.hoot', 100, 1), file('FRC_TBD_2.wpilog', 100, 1));
    const tbd = ['WPILIB_TBD_cbd6c422583e0a1d.wpilog', 'WPILIB_TBD_1.hoot', 'FRC_TBD_2.wpilog'];
    const sizes = new Map([...result.pulled, ...tbd.map(unnamed)].map((c) => [c.localPath, c.size]));
    const outcome = await clearLogs([...result.pulled, ...tbd.map(unnamed)], robot, async (p) => sizes.get(p) ?? null, systemcore.logDirectories);
    assert.deepEqual(outcome.errors, []);
    assert.deepEqual(outcome.deleted.sort(), ['2026-12-23_18-57-03.hoot', 'WPILIB_20261224_025703.wpilog', 'WPILIB_20261224_030737_CASJ_Q1.wpilog']);
    for (const name of tbd) {
      assert.ok(robot.tree[logs].some((e) => e.name === name), `${name} is still there`);
      assert.match(outcome.kept.find((k) => k.name === name)!.reason, /WPILIB_TBD_/);
    }
    assert.deepEqual(outcome.foldersRemoved, [`${logs}/2025-10-13_16-16-15`], 'an emptied session, never the logs folder');
    assert.ok(robot.tree[logs]);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
}

async function turbo() {
  let touched = 0;
  const read = async () => { touched += 1; return controlWord(0x20); };
  const reader = { exec: async () => { touched += 1; return { code: 0, stdout: '', stderr: '' }; } };
  assert.match(await pauseRefusal('systemcore', 'robot', read), /only for the roboRIO/);
  await assert.rejects(pauseRobotCode('systemcore', reader), /only for the roboRIO/);
  assert.equal(touched, 0, 'nothing read or run on a SystemCore');
  assert.equal(await pauseRefusal('roborio', 'robot', read), '');
  await assert.rejects(pauseRobotCode('roborio', reader), /No robot program/);
  assert.equal(touched, 2);
}

async function main() {
  addresses();
  names();
  await choosingALogin();
  await loggingIn();
  await downloadAndClear();
  await turbo();
  console.log('robot-controller: ok');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
