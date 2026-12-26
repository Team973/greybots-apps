// Different lengths of the same log: one downloaded while the robot was
// still writing it is the start of the finished one. The longest is kept.

import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { runBatch } from '@main/log-library/batch';
import { Drive } from '@main/log-library/drive';
import { addFile, receiveFile, type RecordFile } from '@main/log-library/files';
import { findVersions, publicEntries, sampleBytes, type VersionReaders } from '@main/log-library/versions';
import type { Source, TransferProgress } from '@shared/log-library';

const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const signal = new AbortController().signal;
const name = 'WPILIB_20261225_231816.wpilog';
const finished = randomBytes(400_000);
const partial = finished.subarray(0, 200_000);

// Stores in memory (Drive) and on disk (the rest).
async function library(t: { after(fn: () => unknown): void }) {
  const dir = await fs.mkdtemp(join(tmpdir(), 'library-versions-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const records = new Map<string, RecordFile>();
  const drive = new Map<string, Buffer>();
  let ranged = 0;
  const readers: VersionReaders = {
    path: (f) => f.local ?? f.usb ?? null,
    range: async (id, start, length) => {
      ranged += length;
      return drive.get(id)!.subarray(start, start + length);
    }
  };
  const add = async (source: Source, bytes: Buffer, file = name) => {
    const ref = source === 'drive' ? 'id' + drive.size : join(dir, source + '-' + records.size + '-' + file);
    if (source === 'drive') drive.set(ref, bytes);
    else await fs.writeFile(ref, bytes);
    return addFile(records, source, ref, {
      name: file, bytes: bytes.length, hash: hash(bytes), robot: 'frc973', recorded: '2026-12-25T23:18:16.000Z',
      ...(source === 'local' ? { session: 'session-' + bytes.length } : {})
    });
  };
  const batch = async (direction: 'pull' | 'push', keys?: string[]) => {
    const copied: string[] = [];
    let last!: TransferProgress;
    await runBatch(records, 'drive', direction, keys, signal, (p) => { last = p; }, () => {}, async (f) => { copied.push(f.key); });
    return { copied, skipped: last.skipped, unavailable: last.unavailable };
  };
  return { dir, records, readers, add, batch, find: () => findVersions(records, readers, signal), ranged: () => ranged };
}

test('a longer log goes to Drive beside a shorter one, and a shorter one never does', async (t) => {
  const mine = await library(t);
  const short = await mine.add('drive', partial);
  const long = await mine.add('local', finished);
  await mine.find();
  assert.equal(short.longer, long.key);
  assert.deepEqual((await mine.batch('push')).copied, [long.key]);
  assert.deepEqual((await mine.batch('pull')).copied, [], 'nor does the short one come here');

  const theirs = await library(t);
  await theirs.add('local', partial);
  const inDrive = await theirs.add('drive', finished);
  await theirs.find();
  assert.deepEqual((await theirs.batch('push')).copied, []);
  assert.deepEqual((await theirs.batch('pull')).copied, [inDrive.key]);
  assert.ok(theirs.ranged() <= 2 * sampleBytes, 'compared without downloading it all');
  // Selected in the table, which shows the longest: Drive has it already.
  assert.deepEqual(await theirs.batch('push', [inDrive.key]), { copied: [], skipped: 1, unavailable: 0 });
});

test('with several versions in Drive only the longest is pulled, and the table shows one log', async (t) => {
  const lib = await library(t);
  // Local logs are always looked at first.
  await lib.add('local', partial);
  await lib.add('drive', finished.subarray(0, 100));
  await lib.add('drive', partial, 'Copy of ' + name);
  const long = await lib.add('drive', finished);
  await lib.find();
  assert.deepEqual((await lib.batch('pull')).copied, [long.key]);
  const rows = publicEntries(lib.records);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].bytes, finished.length);
  assert.deepEqual([rows[0].copies, rows[0].older], [['drive'], ['local']]);
  assert.equal(rows[0].session, 'session-200000', 'the short one still opens until the longest is here');
  assert.ok(!('longer' in rows[0]) && !('drive' in rows[0]) && !('local' in rows[0]));
  // Drive switched off: the local one is shown again, as itself.
  const without = publicEntries(lib.records, 'drive');
  assert.deepEqual(without.map((r) => [r.bytes, r.copies]), [[partial.length, ['local']]]);
});

test('logs that only share a name both stay, wherever they are', async (t) => {
  // The same start (a header, say) but not the same log.
  const other = Buffer.concat([finished.subarray(0, 100_000), randomBytes(50_000)]);
  for (const [a, b] of [['local', 'drive'], ['drive', 'local'], ['drive', 'drive'], ['local', 'usb']] as [Source, Source][]) {
    const lib = await library(t);
    const one = await lib.add(a, finished);
    const two = await lib.add(b, other);
    await lib.find();
    assert.deepEqual([one.longer, two.longer], [undefined, undefined], a + ' and ' + b);
    assert.equal(publicEntries(lib.records).length, 2);
  }
  // Nor is the start of a log by another name a version of it.
  const lib = await library(t);
  await lib.add('local', partial, 'WPILIB_20261225_000000.wpilog');
  await lib.add('drive', finished);
  await lib.find();
  assert.equal(publicEntries(lib.records).length, 2);
});

test('versions that cannot be compared are left as separate logs until they can', async (t) => {
  const lib = await library(t);
  // Contents of its own, so nothing's remembered from another test.
  const bytes = randomBytes(1000);
  const short = await lib.add('local', bytes.subarray(0, 500));
  const long = await lib.add('drive', bytes);
  const failing = { ...lib.readers, range: async () => { throw Error('offline'); } };
  await findVersions(lib.records, failing, signal);
  assert.equal(short.longer, undefined);
  assert.deepEqual((await lib.batch('push')).copied, [short.key]);
  await lib.find();
  assert.equal(short.longer, long.key);
  const stop = new AbortController();
  stop.abort();
  await assert.rejects(findVersions(lib.records, lib.readers, stop.signal), /abort/i);
});

test('a local log is replaced only by one that starts with every byte of it', async (t) => {
  const { dir } = await library(t);
  const target = join(dir, name);
  const short = { bytes: partial.length, hash: hash(partial) };
  // In chunks that don't line up with the short one's end.
  const stream = (bytes: Buffer) => Readable.from(Array.from({ length: Math.ceil(bytes.length / 70_001) }, (_, i) => bytes.subarray(i * 70_001, (i + 1) * 70_001)));
  const receive = (bytes: Buffer, replaces?: typeof short) =>
    receiveFile(target, stream(bytes), { bytes: bytes.length, hash: hash(bytes) }, signal, undefined, replaces);
  const unchanged = async (expected = partial) => {
    assert.ok((await fs.readFile(target)).equals(expected));
    assert.deepEqual(await fs.readdir(dir), [name], 'nothing left behind');
  };
  await fs.writeFile(target, partial);

  // One byte different in the middle, which comparing the ends would miss.
  const altered = Buffer.from(finished);
  altered[100_000] ^= 1;
  await assert.rejects(receive(altered, short), /Both were kept/);
  await unchanged();
  await assert.rejects(receive(finished), /Both were kept/, 'not without knowing what it replaces');
  await unchanged();
  await assert.rejects(receive(finished.subarray(0, 100), short), /Both were kept/, 'never by a shorter one');
  await unchanged();

  // The robot's download got there first.
  const newer = finished.subarray(0, 300_000);
  await fs.writeFile(target, newer);
  await assert.rejects(receive(finished, short), /changed during/);
  await unchanged(newer);

  await fs.writeFile(target, partial);
  await receive(finished, short);
  await unchanged(finished);
});

test('Drive ranges ask for just those bytes, and refuse a whole file', async (t) => {
  let status = 206;
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    assert.equal(new Headers(init.headers).get('range'), 'bytes=10-14');
    return new Response('hello', { status });
  });
  const drive = new Drive(async () => 'test', signal);
  assert.equal((await drive.range('id', 10, 5)).toString(), 'hello');
  status = 200;
  await assert.rejects(drive.range('id', 10, 5), /whole file/);
});
