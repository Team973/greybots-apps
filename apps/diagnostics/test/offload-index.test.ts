// index/offloaded.json has one owner: whatever changes it at once, nobody's
// entries are lost.

import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { test, type TestContext } from 'node:test';

import { importLogs } from '@main/import/importer';
import { offloadLogs, type OffloadJob } from '@main/offload/offload';
import { loadIndex, openIndexStore } from '@main/offload/offload-index';
import type { FileReader, FoundFile } from '@main/offload/readers';

const root = '/home/lvuser/logs';
const robotLog = 'FRC_20261107_180000.wpilog';
const importedLog = 'FRC_20261107_190000.wpilog';

async function folders(t: TestContext) {
  const home = await fs.mkdtemp(join(tmpdir(), 'diagnostics-index-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const incoming = join(home, 'incoming');
  await fs.mkdir(incoming);
  await fs.writeFile(join(incoming, importedLog), 'imported');
  return { data: join(home, 'data'), incoming };
}

// A download of one log, which waits for `hold` before the log's bytes come.
function download(data: string, hold: Promise<unknown>, started = () => {}) {
  const file: FoundFile = { path: `${root}/${robotLog}`, name: robotLog, size: 5, modified: new Date('2026-11-07T18:05:00Z') };
  const reader: FileReader = {
    connected: true,
    realpath: async (path) => path,
    walk: async (_directory, _extensions, _depth, onFiles) => { await onFiles([file]); },
    read: () => Readable.from((async function* () {
      started();
      await hold;
      yield Buffer.alloc(5, 7);
    })()),
    close() {}
  };
  const job: OffloadJob = {
    label: 'robot', reader, origin: 'robot', robot: 'frc973', since: null,
    locations: [{ source: 'roborio', label: 'Data logs', directories: [root], extensions: ['.wpilog'], depth: 0 }]
  };
  return offloadLogs(data, job, () => {});
}

const saved = async (data: string) => {
  const index = JSON.parse(await fs.readFile(join(data, 'index', 'offloaded.json'), 'utf-8'));
  return {
    files: Object.values(index.files as Record<string, { localPath: string }>).map((f) => f.localPath.split('/').at(-1)).sort(),
    partials: Object.keys(index.partials)
  };
};
const both = { files: [robotLog, importedLog], partials: [] };
const imports = (data: string, incoming: string, onFile = () => {}) =>
  importLogs(data, [incoming], { fallbackTeam: 973, onProgress: () => {}, onFile });

test('an import that starts and ends during a robot download', async (t) => {
  const { data, incoming } = await folders(t);
  let release = () => {};
  const hold = new Promise<void>((resolve) => { release = resolve; });
  await new Promise<void>((resolve, reject) => {
    const pulling = download(data, hold, () => {
      imports(data, incoming).then(release).catch(reject);
    });
    pulling.then((result) => { assert.deepEqual(result.errors, []); resolve(); }).catch(reject);
  });
  assert.deepEqual(await saved(data), both);
});

test('a robot download that starts and ends during an import', async (t) => {
  const { data, incoming } = await folders(t);
  // The importer has the index from the start, and saves it at the end: the
  // download runs whole while a file is being read in.
  const open = fs.mkdir;
  let pulled: Promise<unknown> | undefined;
  t.mock.method(fs, 'mkdir', async (...args: Parameters<typeof fs.mkdir>) => {
    const made = await open.apply(fs, args);
    if (!pulled && String(args[0]).endsWith('importing')) await (pulled = download(data, Promise.resolve()));
    return made;
  });
  const { files, problems } = await imports(data, incoming);
  assert.ok(pulled);
  assert.deepEqual([files.map((f) => f.outcome), problems], [['copied'], []]);
  assert.deepEqual(await saved(data), both);
});

test('everyone has the same index, and a change outside the app is picked up', async (t) => {
  const { data } = await folders(t);
  const path = join(data, 'index', 'offloaded.json');
  const { index, writer } = await openIndexStore(data);
  assert.equal(await loadIndex(join(data, '.')), index);
  index.partials.a = { size: 1, modified: '' };
  writer.changed();
  await writer.flush();
  assert.deepEqual((await saved(data)).partials, ['a']);

  // Restored from a backup.
  await fs.writeFile(path, JSON.stringify({ version: 1, files: {}, partials: { b: { size: 2, modified: '' } } }));
  assert.deepEqual(Object.keys((await loadIndex(data)).partials), ['b']);
  // A new, empty data folder in its place.
  await fs.rm(path);
  assert.deepEqual((await loadIndex(data)).partials, {});
  // Unreadable: kept aside.
  await fs.writeFile(path, '{"version":1,');
  assert.deepEqual((await loadIndex(data)).files, {});
  assert.ok((await fs.readdir(join(data, 'index'))).some((name) => name.endsWith('.unreadable')));
});

test('a write that fails is reported, and what it had is written by the next', async (t) => {
  const { data } = await folders(t);
  const { index, writer } = await openIndexStore(data);
  const failing = t.mock.method(fs, 'rename', async () => { throw new Error('disk full'); });
  index.partials.a = { size: 1, modified: '' };
  writer.changed();
  await assert.rejects(writer.flush(), /disk full/);
  failing.mock.restore();
  assert.deepEqual(Object.keys((await loadIndex(data)).partials), ['a'], 'not dropped for what is on disk');
  await writer.flush();
  assert.deepEqual((await saved(data)).partials, ['a']);
});
