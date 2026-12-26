// Logs' hashes are kept between launches, so only logs that are new or have
// changed are read. Each launch here is a process of its own (this file, run
// again), with nothing in memory from the last.

import { app } from 'electron';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import nodeFs from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { test } from 'node:test';

import { ioLogSince } from '@main/io-log';
import { saveHashes } from '@main/log-library/local-store';
import { libraryAction, libraryFiles, libraryState } from '@main/log-library/service';
import { sync } from '@main/sync/engine';
import type { LibraryAction } from '@shared/log-library';

const isLog = /\.(wpilog|hoot|dslog|dsevents)$/;

// One launch: what the library read, what it shows, and any error.
async function launch(home: string, pushTo: string) {
  Object.assign(app, { getPath: () => home });
  const reads: string[] = [];
  const count = (path: unknown) => { if (isLog.test(String(path))) reads.push(basename(String(path))); };
  const { createReadStream } = nodeFs;
  const { open } = fs;
  nodeFs.createReadStream = ((...args: Parameters<typeof createReadStream>) => { count(args[0]); return createReadStream(...args); }) as typeof createReadStream;
  fs.open = (...args) => { if (args[1] === 'r') count(args[0]); return open.apply(fs, args); };
  const settled = () => sync.until(() => sync.idle());
  const act = (action: LibraryAction) => libraryAction(action).then(() => '', (e: Error) => e.message);
  await act({ kind: 'refresh' });
  await settled();
  const scanned = reads.splice(0).sort();
  const files = libraryFiles();
  const rows = files.map((f) => `${f.name} ${f.bytes} ${[...f.copies].sort()}${f.older?.length ? ` older:${f.older}` : ''}`).sort();
  const keys = files.filter((f) => f.name === pushTo).map((f) => f.key);
  if (pushTo) await act({ kind: 'transfer', store: 'usb', direction: 'push', keys });
  await settled();
  await saveHashes();
  const state = await libraryState();
  const failed = state.transfers.flatMap((p) => p.errors);
  const mismatches = ioLogSince(0).entries.filter((e) => /checksum mismatch/.test(e.message ?? '')).length;
  return { scanned, rows, failed, mismatches, errors: { local: state.errors.local, usb: state.errors.usb } };
}

if (process.env.HASHES_HOME) {
  launch(process.env.HASHES_HOME, process.env.HASHES_PUSH ?? '').then((result) => {
    process.stdout.write('\nRESULT' + JSON.stringify(result) + '\n', () => process.exit(0));
  });
} else {
  const relaunch = (home: string, push = '') => {
    const run = spawnSync(process.execPath, [process.argv[1]], { env: { ...process.env, NODE_TEST_CONTEXT: undefined, HASHES_HOME: home, HASHES_PUSH: push }, encoding: 'utf-8' });
    const line = run.stdout.split('\n').find((l) => l.startsWith('RESULT'));
    assert.ok(line, run.stdout + run.stderr);
    const result = JSON.parse(line.slice(6)) as Awaited<ReturnType<typeof launch>>;
    assert.deepEqual(result.errors, {});
    return result;
  };

  test('a second launch reads no log that has not changed', async (t) => {
    const home = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'diagnostics-hashes-')));
    t.after(() => fs.rm(home, { recursive: true, force: true }));
    const data = join(home, 'data');
    const day = join(data, 'logs', 'frc973', '2026-11-07', 'roborio');
    const stick = join(home, 'STICK');
    const onStick = join(stick, 'logs');
    await fs.mkdir(day, { recursive: true });
    await fs.mkdir(onStick, { recursive: true });
    const [a, b, c] = [1, 2, 3].map((n) => `FRC_20261107_1${n}0000.wpilog`);
    await fs.writeFile(join(day, a), 'log a');
    await fs.writeFile(join(day, b), 'log b, longer than on the stick');
    await fs.writeFile(join(onStick, b), 'log b');
    await fs.writeFile(join(onStick, c), 'log c');
    await fs.writeFile(join(stick, '.greybots-diagnostics-usb.json'), JSON.stringify({ id: 'stick-id-1' }));
    await fs.writeFile(join(home, 'settings.json'), JSON.stringify({ dataDirectory: data, teamNumber: 973, usbAutoImport: false }));
    await fs.writeFile(join(home, 'usb-folder.json'), JSON.stringify({ id: 'stick-id-1', path: stick, inside: '', push: false, directory: data }));
    const saved = async () => JSON.parse(await fs.readFile(join(data, 'index', 'hashes.json'), 'utf-8')) as { files: Record<string, { hash: string }> };

    // Each once, and the longer b again to compare it with the shorter.
    const first = relaunch(home);
    assert.deepEqual(first.scanned, [a, b, b, b, c]);
    assert.deepEqual(first.rows, [`${a} 5 local`, `${b} 31 local older:usb`, `${c} 5 usb`]);

    const second = relaunch(home);
    assert.deepEqual(second.scanned, []);
    assert.deepEqual(second.rows, first.rows);

    // The stick under another name, and its logs are still known.
    const memory = JSON.parse(await fs.readFile(join(home, 'usb-folder.json'), 'utf-8'));
    await fs.rename(stick, join(home, 'STICK 1'));
    await fs.writeFile(join(home, 'usb-folder.json'), JSON.stringify({ ...memory, path: join(home, 'STICK 1') }));
    assert.deepEqual(relaunch(home).scanned, []);

    // One changed, one deleted, one new: only what's changed or new is read.
    const d = 'FRC_20261107_140000.wpilog';
    await fs.writeFile(join(day, a), 'log a, grown');
    await fs.writeFile(join(day, d), 'log d');
    await fs.rm(join(home, 'STICK 1', 'logs', c));
    assert.deepEqual(relaunch(home).scanned, [a, d]);
    const { files } = await saved();
    assert.deepEqual(Object.keys(files).map((key) => basename(key)).sort(), [a, b, b, d], 'the deleted one is forgotten');

    // A wrong hash: the copy fails and nothing's written, so the log is read
    // again, and copied.
    const index = await saved();
    const key = Object.keys(index.files).find((k) => k.endsWith(d))!;
    const right = index.files[key].hash;
    index.files[key].hash = 'f'.repeat(64);
    await fs.writeFile(join(data, 'index', 'hashes.json'), JSON.stringify(index));
    const wrong = relaunch(home, d);
    assert.deepEqual(wrong.scanned, []);
    const copies = async () => (await fs.readdir(join(home, 'STICK 1'), { recursive: true })).filter((p) => p.includes(d) || p.endsWith('.partial'));
    assert.equal(wrong.mismatches, 1);
    assert.deepEqual(wrong.failed, []);
    assert.equal((await saved()).files[key].hash, right);
    assert.equal((await copies()).length, 1);

    // Unreadable: everything's read again, and it's replaced.
    await fs.writeFile(join(data, 'index', 'hashes.json'), '{"version":1,"files":{"loc');
    assert.ok(relaunch(home).scanned.length > 0);
    assert.deepEqual(relaunch(home).scanned, []);
  });
}
