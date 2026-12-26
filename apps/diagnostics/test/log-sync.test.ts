import { libraryRequest, syncSettingsChanges } from '@main/log-library/controls';
import type { TransferProgress } from '@shared/log-library';
import { exportLogLine, type IoLogInput } from '@shared/io-log';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { authorize, desktopClient } from '@main/log-library/oauth';
import { Drive, DriveIndex, folderId, archiveFolders } from '@main/log-library/drive';
import { runBatch as run, DriveError, type BatchOptions } from '@main/log-library/batch';
import { LogFileError, addFile, checkName, publicEntry, receiveFile, targetPath, type RecordFile } from '@main/log-library/files';
import { publishFile } from '@main/staged-file';
import { normalizeSettings } from '@shared/settings';
import { batchIndicator, groupInfo } from '@shared/log-library';

// A push to Drive of every file in `records`.
type Options = BatchOptions<RecordFile>;
const runBatch = (
  records: Map<string, RecordFile>,
  signal: AbortSignal,
  publish: Options['publish'],
  log: Options['log'],
  copy: Options['copy'],
  uploadWorkers?: number,
  watchWorkers?: Options['watchWorkers']
) =>
  run({ store: 'drive', direction: 'push', automatic: true, files: [...records.values()], signal, publish, log, copy, uploadWorkers, watchWorkers });

const hash = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');
const signal = new AbortController().signal;
const client = { client_id: 'demo.apps.googleusercontent.com', client_secret: 'mock' };
const name = 'FRC_20261107_173810_mttd_Q9.wpilog';

test('Desktop OAuth uses a loopback callback, validates state and exchanges a PKCE code', async (t) => {
  assert.throws(() => desktopClient(JSON.stringify({ web: client })));
  assert.deepEqual(
    desktopClient(JSON.stringify({ installed: { ...client, token_uri: 'https://example.invalid' } })),
    client
  );
  const real = fetch;
  let challenge = '';
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(url, 'https://oauth2.googleapis.com/token');
    const params = init.body as URLSearchParams;
    assert.equal(params.get('code'), 'demo');
    assert.equal(createHash('sha256').update(params.get('code_verifier')!).digest('base64url'), challenge);
    return Response.json({ access_token: 'access', refresh_token: 'refresh', expires_in: 1000 });
  });
  const result = await authorize(
    client,
    async (url) => {
      const { origin, searchParams: p } = new URL(url);
      assert.equal(origin, 'https://accounts.google.com');
      assert.equal(p.get('code_challenge_method'), 'S256');
      challenge = p.get('code_challenge')!;
      const callback = p.get('redirect_uri')!;
      assert.equal(new URL(callback).hostname, '127.0.0.1');
      assert.equal((await real(callback + '?state=bad&code=wrong')).status, 400);
      await real(callback + '?state=' + p.get('state') + '&code=demo');
    },
    signal
  );
  assert.equal(result.refresh, 'refresh');
  const cancel = new AbortController();
  await assert.rejects(
    authorize(client, async () => cancel.abort(), cancel.signal),
    { name: 'AbortError' }
  );
});

test('Drive walks shared folders and every page, ignoring staging files', async (t) => {
  assert.equal(folderId('https://drive.google.com/drive/u/1/folders/team?usp=sharing'), 'team');
  assert.throws(() => folderId("x' or trashed=true"));
  assert.throws(() => folderId('https://example.invalid/folders/team'));
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal((init.headers as Headers).get('authorization'), 'Bearer test');
    const p = new URL(url).searchParams;
    assert.equal(p.get('driveId'), 'shared');
    assert.equal(p.get('corpora'), 'drive');
    calls++;
    if (calls === 1)
      return Response.json({
        files: [{ mimeType: 'application/vnd.google-apps.folder', id: 'nested' }],
        nextPageToken: 'next'
      });
    if (calls === 2) {
      assert.equal(p.get('pageToken'), 'next');
      return Response.json({ files: [{ name: name + '.partial', size: '42' }] });
    }
    assert.match(p.get('q')!, /nested/);
    return Response.json({ files: [{ name, size: '42' }] });
  });
  const drive = new Drive(async () => 'test', signal);
  const files = await drive.list({ name: 'Team', id: 'team', writable: false, driveId: 'shared' });
  assert.equal(calls, 3);
  assert.deepEqual(
    files.map((f) => f.name),
    [name]
  );
});

test('Drive publishes only verified bytes, handles partial acknowledgements and rejects foreign upload URLs', async (t) => {
  const dir = await fs.mkdtemp(join(tmpdir(), 'library-upload-'));
  t.after(() => fs.rm(dir, { force: true, recursive: true }));
  const path = join(dir, name);
  await fs.writeFile(path, 'abcdef');
  let location = 'https://www.googleapis.com/session';
  let patched = 0;
  let digest = hash('abcdef');
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(new URL(url).origin, 'https://www.googleapis.com');
    if (init.method === 'POST') {
      assert.equal(JSON.parse(String(init.body)).name, name + '.partial');
      return new Response(null, { headers: { location } });
    }
    if (init.method === 'PATCH') {
      assert.equal(JSON.parse(String(init.body)).name, name);
      patched++;
      return Response.json({});
    }
    const range = (init.headers as Headers).get('Content-Range');
    if (range === 'bytes 0-5/6') return new Response(null, { status: 308, headers: { Range: 'bytes=0-2' } });
    assert.equal(range, 'bytes 3-5/6');
    assert.equal(String(init.body), 'def');
    return Response.json({ size: '6', id: 'new', sha256Checksum: digest });
  });
  const index = new DriveIndex();
  index.listing = { root: 'team', at: Date.now(), files: [] };
  const upload = () =>
    new Drive(async () => 'token', signal, index).upload('team', path, name, 'frc973', 6, hash('abcdef'));
  await upload();
  assert.equal(index.recent('team'), undefined);
  assert.equal(patched, 1);
  digest = hash('WRONG!');
  await assert.rejects(upload(), /verification/);
  location = 'https://example.invalid/session';
  await assert.rejects(upload(), /endpoint/);
  assert.equal(patched, 1);
});

test('USB push reports a vanished local log as a file error and cleans up the partial copy', async (t) => {
  const dir = await fs.mkdtemp(join(tmpdir(), 'library-usb-'));
  t.after(() => fs.rm(dir, { force: true, recursive: true }));
  const source = join(dir, 'local.wpilog');
  const target = join(dir, name);
  const file = { bytes: 6, hash: hash('abcdef') };
  await fs.writeFile(source, 'abcdef');
  const open = fs.open;
  const pending = t.mock.method(fs, 'open', async (...args: Parameters<typeof open>) => {
    await fs.unlink(source);
    return open(...args);
  });
  await assert.rejects(receiveFile(target, source, file, signal), { code: 'ENOENT', path: source });
  pending.mock.restore();
  assert.deepEqual(await fs.readdir(dir), []);
  await fs.writeFile(source, 'abcdef');
  await receiveFile(target, source, file, signal);
  assert.equal(await fs.readFile(target, 'utf8'), 'abcdef');
});

test('interruption, corruption, and failed file sync never publish a partial log', async (t) => {
  const dir = await fs.mkdtemp(join(tmpdir(), 'library-download-'));
  t.after(() => fs.rm(dir, { force: true, recursive: true }));
  const path = await targetPath(dir, [name]);
  const file = { bytes: 6, hash: hash('abcdef') };
  async function* interrupted() {
    yield Buffer.from('abc');
    throw Error('disconnected');
  }
  async function* bytes(value = 'abcdef') {
    yield Buffer.from(value);
  }
  await assert.rejects(receiveFile(path, interrupted(), file, signal), /disconnected/);
  await assert.rejects(receiveFile(path, bytes('abcdefg'), file, signal), /grew/);
  await assert.rejects(receiveFile(path, bytes('123456'), file, signal), /checksum/);
  assert.deepEqual(await fs.readdir(dir), []);
  const open = fs.open;
  const mock = t.mock.method(fs, 'open', async (...args: Parameters<typeof open>) => {
    const handle = await open(...args);
    handle.sync = async () => {
      throw Error('sync failed');
    };
    return handle;
  });
  await assert.rejects(receiveFile(path, bytes(), file, signal), /sync failed/);
  mock.mock.restore();
  assert.deepEqual(await fs.readdir(dir), []);
  await receiveFile(path, bytes(), file, signal);
  // The same again is no trouble; a different log by that name is.
  await receiveFile(path, bytes(), file, signal);
  const other = Buffer.from('fedcba');
  await assert.rejects(receiveFile(path, bytes('fedcba'), { bytes: 6, hash: createHash('sha256').update(other).digest('hex') }, signal), /exists/);
  await fs.writeFile(path + '.part', 'abc');
  await assert.rejects(publishFile(path + '.part', path, 6), /size mismatch/);
  assert.equal(await fs.readFile(path, 'utf8'), 'abcdef');
  for (const unsafe of ['../a.hoot', 'a\\b.wpilog', 'C:x.dslog', 'nul.hoot', 'x.partial'])
    assert.throws(() => checkName(unsafe));
  await assert.rejects(targetPath(dir, ['..', name]));
});

test('identical bytes share a row across stores while filename collisions remain distinct', () => {
  const files = new Map();
  const entry = { name, bytes: 3, hash: hash('abc'), recorded: '2026-11-07', robot: 'frc973' };
  addFile(files, 'local', 'path', entry);
  addFile(files, 'drive', 'id', { ...entry, name: 'Copy of ' + name });
  addFile(files, 'usb', 'usb-path', { ...entry, hash: hash('xyz') });
  assert.equal(files.size, 2);
  const row = publicEntry(files.get(entry.hash));
  assert.deepEqual(row.copies, ['local', 'drive']);
  assert.ok(!('drive' in row));
  assert.equal(groupInfo(row).label, 'Qualification 9');
});

test('Drive preserves archive paths across scans and reuses created folders for each parent', async (t) => {
  const folderType = 'application/vnd.google-apps.folder';
  const nodes: { id: string; parents: string[]; name: string; mimeType: string; size?: string }[] = [
    { id: 'existing', parents: ['team'], name: 'logs', mimeType: folderType }
  ];
  let creates = 0;
  t.mock.method(globalThis, 'fetch', async (raw: string, init: RequestInit) => {
    const url = new URL(raw);
    if (init.method === 'POST') {
      assert.equal(url.searchParams.get('supportsAllDrives'), 'true');
      const metadata = JSON.parse(String(init.body));
      assert.equal(metadata.mimeType, folderType);
      const id = 'new' + ++creates;
      nodes.push({ ...metadata, id });
      return Response.json({ id });
    }
    const parent = url.searchParams.get('q')!.split("'")[1];
    return Response.json({ files: nodes.filter((n) => n.parents[0] === parent) });
  });
  const index = new DriveIndex();
  const drive = new Drive(async () => 'test', signal, index);
  const root = { id: 'team', name: 'Team archive', writable: true, driveId: undefined };
  await drive.list(root);
  const path = ['logs', 'frc254', '2026-12-22', 'ctre-hoot'];
  const parents = await Promise.all(Array.from({ length: 4 }, () => drive.ensureFolders(root.id, path)));
  const parent = parents[0];
  assert.equal(new Set(parents).size, 1);
  assert.equal(creates, 3);
  assert.equal(await drive.ensureFolders(root.id, path), parent);
  const other = await drive.ensureFolders(root.id, [...path.slice(0, -1), 'roborio']);
  assert.notEqual(parent, other);
  assert.equal(creates, 4);
  nodes.push({
    id: 'hoot',
    name: 'test.hoot',
    parents: [parent],
    mimeType: 'application/octet-stream',
    size: '123'
  });
  nodes.push({ id: 'legacy', name, parents: ['team'], mimeType: 'application/octet-stream', size: '42' });
  const files = await drive.list(root);
  assert.equal(index.recent('team'), files);
  assert.equal(index.recent('anotherRoot'), undefined);
  const next = new Drive(async () => 'test', new AbortController().signal, index);
  assert.equal(await next.ensureFolders(root.id, path), parent);
  index.listing!.at -= 31000;
  assert.equal(index.recent('team'), undefined);
  assert.deepEqual(files.find((f) => f.id === 'hoot')?.folders, path);
  assert.equal(files.find((f) => f.id === 'legacy')?.folders, undefined);
  assert.equal(await drive.ensureFolders(root.id, path), parent);
  assert.equal(creates, 4);
  for (const part of ['..', 'a/b', 'a\\b', 'C:', 'nul', '...', '']) {
    assert.equal(archiveFolders(['logs', part]), undefined);
    await assert.rejects(drive.ensureFolders(root.id, ['logs', part]), /Invalid archive/);
  }
});

test('a failed third upload distinguishes an isolated failure from a stopped queue and hides private data', async () => {
  const records = new Map();
  for (let i = 1; i <= 4; i++) {
    addFile(records, 'local', 'logs/' + i + '.hoot', {
      hash: String(i),
      bytes: 100,
      name: 'private-' + i + '.hoot',
      robot: 'frc973',
      recorded: '2026-12-21'
    });
  }
  for (const fatal of [true, false]) {
    const log: IoLogInput[] = [];
    let result!: TransferProgress;
    await runBatch(
      records,
      signal,
      (p) => (result = p),
      (x) => log.push(x),
      async (f, update) => {
        update(50, 'upload chunk');
        assert.equal(result.active[0].bytes, 50);
        if (f.hash === '3') {
          if (fatal) throw new DriveError('SECRET URL', 'HTTP 429');
          throw new LogFileError('Drive verification failed.');
        }
      }
    );
    assert.equal(result.completed, fatal ? 2 : 3);
    assert.equal(result.failed, 1);
    assert.equal(result.status, fatal ? 'stopped' : 'completed');
    assert.equal(result.total, 4);
    assert.doesNotMatch(JSON.stringify(log), /private|SECRET/);
    assert.match(log.find((x) => x.outcome === 'fail')!.message!, fatal ? /HTTP 429/ : /verification/);
  }
});

test('stopping a Drive batch interrupts the active PUT without publishing or starting another file', async (t) => {
  const dir = await fs.mkdtemp(join(tmpdir(), 'library-stop-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = join(dir, name);
  await fs.writeFile(file, 'abcdef');
  const controller = new AbortController();
  const drive = new Drive(async () => 'token', controller.signal);
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    calls.push(init.method!);
    if (init.method === 'POST') {
      return new Response(null, { headers: { location: 'https://www.googleapis.com/session' } });
    }
    assert.equal(init.method, 'PUT');
    const request = init.signal!;
    const pending = new Promise<Response>((_, reject) =>
      request.addEventListener('abort', () => reject(request.reason), { once: true })
    );
    controller.abort();
    assert.equal(request.aborted, true);
    return pending;
  });
  const records = new Map();
  for (const id of ['first', 'second']) {
    addFile(records, 'local', id, { name, robot: 'frc973', bytes: 6, hash: id, recorded: '2026-11-07' });
  }
  let progress!: TransferProgress;
  await assert.rejects(
    runBatch(
      records,
      controller.signal,
      (p) => (progress = p),
      () => {},
      async () => { await drive.upload('root', file, name, 'frc973', 6, hash('abcdef')); }
    ),
    { name: 'AbortError' }
  );
  assert.equal(progress.status, 'cancelled');
  assert.equal(progress.total, 2);
  assert.equal(progress.failed, 0);
  assert.equal(progress.completed, 0);
  await assert.rejects(drive.download('another').next(), { name: 'AbortError' });
  assert.deepEqual(calls, ['POST', 'PUT']);
});

test('Drive allows steady downloads past two minutes and aborts a stalled body', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  // Node's native AbortSignal.timeout bypasses the mocked clock.
  t.mock.method(AbortSignal, 'timeout', () => { throw Error('Unexpected fixed download deadline'); });
  let body!: ReadableStreamDefaultController<Uint8Array>;
  let signal!: AbortSignal;
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    signal = init.signal!;
    return new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        body = controller;
        signal.addEventListener('abort', () => controller.error(signal.reason));
        controller.enqueue(Buffer.from('a'));
      }
    }));
  });
  const drive = new Drive(async () => 'token', new AbortController().signal);
  const download = drive.download('large');
  await download.next();
  for (let i = 0; i < 4; i++) {
    const next = download.next();
    t.mock.timers.tick(45_000);
    body.enqueue(Buffer.from('b'));
    assert.equal((await next).done, false);
  }
  body.close();
  assert.equal((await download.next()).done, true);
  t.mock.timers.tick(60_000);
  assert.equal(signal.aborted, false);

  const stalled = drive.download('stalled');
  await stalled.next();
  const next = stalled.next();
  t.mock.timers.tick(60_000);
  await assert.rejects(next, /No data from Google Drive/);
  assert.equal(signal.aborted, true);
});

test('cancelling a download removes its staged bytes before any final name appears', async (t) => {
  const dir = await fs.mkdtemp(join(tmpdir(), 'library-stop-download-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const controller = new AbortController();
  async function* chunks() {
    yield Buffer.from('abc');
    yield Buffer.from('def');
  }
  await assert.rejects(
    receiveFile(join(dir, name), chunks(), { bytes: 6, hash: hash('abcdef') }, controller.signal, () =>
      controller.abort()
    ),
    { name: 'AbortError' }
  );
  assert.deepEqual(await fs.readdir(dir), []);
});

function workerFiles() {
  const records = new Map();
  for (let i = 0; i < 8; i++) {
    addFile(records, 'local', 'logs/' + i + '.hoot', {
      name: i + '.hoot',
      bytes: 100,
      hash: 'file' + i,
      recorded: '2026-12-25',
      robot: 'frc973'
    });
  }
  return records;
}

test('Drive workers are bounded, claim each file once and expose separate progress', async () => {
  for (const value of [undefined, 0, 5, 2.5, '4', null]) {
    assert.equal(normalizeSettings({ driveUploadWorkers: value }).driveUploadWorkers, 1);
  }
  assert.equal(normalizeSettings({ driveUploadWorkers: 3 }).driveUploadWorkers, 3);
  for (const count of [undefined, 2, 3, 4]) {
    let progress!: TransferProgress;
    const seen = new Set<string>();
    let peak = 0;
    await runBatch(
      workerFiles(),
      signal,
      (p) => (progress = p),
      () => {},
      async (file, update) => {
        assert.equal(batchIndicator(progress), 'running');
        assert.ok(!seen.has(file.key));
        seen.add(file.key);
        peak = Math.max(peak, progress.active.length);
        const offset = seen.size;
        update(offset, 'upload chunk');
        await new Promise<void>((resolve) => setImmediate(resolve));
        assert.equal(progress.active.find((f) => f.name === file.name)?.bytes, offset);
      },
      count
    );
    assert.equal(peak, count ?? 1);
    assert.equal(seen.size, 8);
    assert.equal(progress.completedBytes, 800);
    assert.equal(progress.active.length, 0);
    assert.equal(batchIndicator(progress), 'complete');
  }
});

test('a cancelled pool drains all in-flight workers and never claims the remaining files', async () => {
  const cancel = new AbortController();
  let progress!: TransferProgress;
  let started = 0,
    settled = 0;
  const running = runBatch(
    workerFiles(),
    cancel.signal,
    (p) => (progress = p),
    () => {},
    async () => {
      started++;
      await new Promise<void>((resolve) =>
        cancel.signal.addEventListener('abort', () => setImmediate(resolve), { once: true })
      );
      settled++;
      cancel.signal.throwIfAborted();
    },
    3
  );
  assert.equal(started, 3);
  cancel.abort();
  await assert.rejects(running, { name: 'AbortError' });
  assert.equal(started, 3);
  assert.equal(settled, 3);
  assert.equal(progress.failed, 0);
  assert.equal(batchIndicator(progress), 'cancelled');
  assert.deepEqual(progress.active, []);
});

test('a global Drive error stops scheduling files and reports already running successes', async () => {
  let progress!: TransferProgress;
  let started = 0;
  await runBatch(
    workerFiles(),
    signal,
    (p) => (progress = p),
    () => {},
    async () => {
      if (++started === 1) throw new DriveError('Rate limited', 'HTTP 429');
      await new Promise<void>((resolve) => setImmediate(resolve));
    },
    3
  );
  assert.equal(started, 3);
  assert.equal(progress.failed, 1);
  assert.equal(progress.completed, 2);
  assert.equal(progress.status, 'stopped');
  assert.equal(batchIndicator(progress), 'attention');
});

test('live worker changes fill free slots, drain excess workers and wait for late uploads', async () => {
  const releases: (() => void)[] = [];
  const claimed: string[] = [];
  let resize!: (count: number) => void;
  let watching = false;
  let progress!: TransferProgress;
  const nextTurn = () => new Promise<void>((resolve) => setImmediate(resolve));
  const batch = runBatch(
    workerFiles(),
    signal,
    (p) => (progress = p),
    () => {},
    (file) =>
      new Promise<void>((resolve) => {
        claimed.push(file.key);
        releases.push(resolve);
      }),
    1,
    (change) => {
      resize = change;
      watching = true;
      return () => {
        watching = false;
      };
    }
  );
  assert.equal(progress.active.length, 1);
  resize(3);
  assert.equal(progress.active.length, 3);
  resize(1);
  assert.equal(progress.active.length, 3);
  releases[0]();
  releases[2]();
  await nextTurn();
  assert.equal(claimed.length, 3);
  assert.equal(progress.active.length, 1);
  assert.ok(watching, 'a worker added after launch still owns the batch');
  releases[1]();
  await nextTurn();
  assert.equal(claimed.length, 4);
  resize(4);
  assert.equal(progress.active.length, 4);
  releases.slice(3, 7).forEach((finish) => finish());
  await nextTurn();
  assert.equal(progress.active.length, 1);
  releases[7]();
  await batch;
  assert.equal(watching, false);
  assert.equal(progress.completed, 8);
  assert.equal(new Set(claimed).size, 8);
});

test('redacted transfer export keeps typed operations and drops local paths and private errors', () => {
  const base = {
    seq: 1,
    at: '2026-12-25T22:31:00Z',
    outcome: 'fail' as const,
    bytes: 4096,
    ms: 23,
    path: '/Users/private/secret.wpilog'
  };
  const usb = exportLogLine({ ...base, area: 'usb-export', op: 'copy', message: 'error at /Volumes/private' });
  assert.match(usb, /usb-export\tcopy\tFAIL\t\t4096 B\t23 ms/);
  assert.doesNotMatch(usb, /private|secret/);
  const drive = exportLogLine({ ...base, area: 'library', op: 'drive scan', message: 'HTTP 429' });
  assert.match(drive, /library\tdrive scan/);
  assert.match(drive, /HTTP 429/);
  assert.doesNotMatch(drive, /private|secret/);
});

test('an empty automatic batch reports up to date after a previous stop', async () => {
  let result!: TransferProgress;
  await runBatch(
    new Map(),
    signal,
    (p) => (result = p),
    () => {},
    async () => assert.fail('unexpected upload')
  );
  assert.equal(result.total, 0);
  assert.equal(batchIndicator(result), 'complete');
});

test('UI sync diagnostics retain switches and counts without private input or automatic scans', () => {
  for (const key of ['drive', 'usb', 'robot', 'drivePush', 'drivePull', 'usbPush'] as const) {
    for (const value of [true, false]) {
      assert.ok(libraryRequest({ kind: 'option', key, value })?.endsWith(value ? ' on' : ' off'));
    }
  }
  assert.equal(libraryRequest({ kind: 'open' }), undefined);
  assert.equal(libraryRequest({ kind: 'folder', value: 'secret-url' }), undefined);
  assert.equal(libraryRequest({ kind: 'option', key: 'secret' as 'usb', value: true }), undefined);
  assert.equal(libraryRequest({ kind: 'cancel' }), 'Stop transfer');
  assert.equal(libraryRequest({ kind: 'refresh' }), 'Refresh library');
  assert.equal(libraryRequest({ kind: 'refresh', store: 'usb' }), 'Rescan USB');
  assert.equal(libraryRequest({ kind: 'refresh', store: 'secret' as 'usb' }), undefined);
  assert.equal(
    libraryRequest({ kind: 'transfer', store: 'drive', direction: 'pull', keys: ['secret-file'] }),
    'Drive manual pull (1 selected)'
  );
  const before = normalizeSettings({ autoOffload: true, usbAutoImport: false });
  assert.deepEqual(syncSettingsChanges(before, { ...before, manualAddress: 'secret-host' }), []);
  assert.deepEqual(
    syncSettingsChanges(before, { ...before, autoOffload: false, usbAutoImport: true, driveUploadWorkers: 3 }),
    ['Robot Pull off', 'USB Pull on', 'Drive upload workers 3']
  );
});
