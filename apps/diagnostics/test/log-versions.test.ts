// Different lengths of the same log: one downloaded while the robot was
// still writing it is the start of the finished one. The longest is kept.

import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { Drive } from '@main/log-library/drive';
import { addFile, receiveFile, type RecordFile } from '@main/log-library/files';
import { isStartOf, linkVersions, publicEntries, sampleBytes, type ReadRange, type Version } from '@main/log-library/versions';
import { pairKey } from '@main/sync/planner';
import type { Source } from '@shared/log-library';

const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const signal = new AbortController().signal;
const name = 'WPILIB_20261225_231816.wpilog';
const finished = randomBytes(400_000);
const partial = finished.subarray(0, 200_000);

// Copies in memory (Drive) and on disk (the rest).
async function library(t: { after(fn: () => unknown): void }) {
  const dir = await fs.mkdtemp(join(tmpdir(), 'library-versions-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const drive = new Map<string, Buffer>();
  let ranged = 0;
  const range: ReadRange = async (id, start, length) => {
    ranged += length;
    return drive.get(id)!.subarray(start, start + length);
  };
  let count = 0;
  const version = async (where: 'disk' | 'drive', bytes: Buffer): Promise<Version> => {
    const ref = `${where}${count++}`;
    if (where === 'drive') drive.set(ref, bytes);
    else await fs.writeFile(join(dir, ref), bytes);
    return { hash: hash(bytes), bytes: bytes.length, ...(where === 'drive' ? { drive: ref } : { path: join(dir, ref) }) };
  };
  return { dir, version, range, ranged: () => ranged };
}

test('a log is known as the start of a longer one, wherever each is', async (t) => {
  const { version, range, ranged } = await library(t);
  // The same start (a header, say) but not the same log.
  const other = Buffer.concat([finished.subarray(0, 100_000), randomBytes(50_000)]);
  for (const [a, b] of [['disk', 'disk'], ['disk', 'drive'], ['drive', 'disk'], ['drive', 'drive']] as const) {
    const before = ranged();
    const longer = await version(b, finished);
    assert.equal(await isStartOf(await version(a, partial), longer, range), true, `${a} in ${b}`);
    assert.equal(await isStartOf(await version(a, other), longer, range), false, `${a} not in ${b}`);
    assert.ok(ranged() - before <= 8 * sampleBytes, 'compared without downloading it all');
  }
  const stop = new AbortController();
  stop.abort();
  await assert.rejects(isStartOf(await version('disk', partial), await version('drive', finished), range, stop.signal), /abort/i);
});

test('the table shows versions as one log, and logs that only share a name as two', () => {
  const records = new Map<string, RecordFile>();
  const add = (source: Source, bytes: Buffer, file = name) =>
    addFile(records, source, `${source}-${records.size}`, {
      name: file, bytes: bytes.length, hash: hash(bytes), robot: 'frc973', recorded: '2026-12-25T23:18:16.000Z',
      ...(source === 'local' ? { session: 'session-' + bytes.length } : {})
    });
  const tiny = finished.subarray(0, 100);
  add('local', partial);
  add('drive', tiny);
  add('drive', partial, 'Copy of ' + name);
  add('drive', finished);
  linkVersions(records, new Map());
  assert.equal(publicEntries(records).length, 3, 'not compared yet');
  const pairs = [[tiny, partial], [tiny, finished], [partial, finished]].map(([a, b]) => [pairKey(hash(a), hash(b)), true] as const);
  linkVersions(records, new Map(pairs));
  const rows = publicEntries(records);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].bytes, finished.length);
  assert.deepEqual([rows[0].copies, rows[0].older], [['drive'], ['local']]);
  assert.equal(rows[0].session, 'session-200000', 'the short one still opens until the longest is here');
  assert.ok(!('longer' in rows[0]) && !('drive' in rows[0]) && !('local' in rows[0]));
  linkVersions(records, new Map(pairs.map(([pair]) => [pair, false])));
  assert.equal(publicEntries(records).length, 3);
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

test('a shorter copy that is in use is replaced once it is free', async (t) => {
  const dir = await fs.mkdtemp(join(tmpdir(), 'library-in-use-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const target = join(dir, name);
  await fs.writeFile(target, partial);
  // Being read, as when it's copied to a stick: Windows refuses by itself
  // until it's closed. Elsewhere, refuse a few times for it.
  const reading = await fs.open(target, 'r');
  setTimeout(() => reading.close(), 200);
  const rename = fs.rename;
  let refusals = 3;
  t.mock.method(fs, 'rename', async (from: string, to: string) => {
    if (to === target && refusals-- > 0) throw Object.assign(Error('operation not permitted'), { code: 'EPERM' });
    return rename(from, to);
  });
  const receive = (stop = signal) =>
    receiveFile(target, Readable.from([finished]), { bytes: finished.length, hash: hash(finished) }, stop, undefined, { bytes: partial.length, hash: hash(partial) });
  await receive();
  assert.ok((await fs.readFile(target)).equals(finished));

  // Stopping doesn't wait for it, and leaves what was there.
  await fs.writeFile(target, partial);
  refusals = Infinity;
  const stop = new AbortController();
  setTimeout(() => stop.abort(), 100);
  await assert.rejects(receive(stop.signal), { name: 'AbortError' });
  assert.ok((await fs.readFile(target)).equals(partial));
  assert.deepEqual(await fs.readdir(dir), [name]);
});
