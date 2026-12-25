import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { authorize, desktopClient } from '@main/log-library/oauth';
import { Drive, folderId } from '@main/log-library/drive';
import { addFile, checkName, publicEntry, receiveFile, targetPath } from '@main/log-library/files';
import { publishFile } from '@main/staged-file';
import { groupInfo } from '@shared/log-library';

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
  const upload = () =>
    new Drive(async () => 'token', signal).upload('team', path, name, 'frc973', 6, hash('abcdef'));
  await upload();
  assert.equal(patched, 1);
  digest = hash('WRONG!');
  await assert.rejects(upload(), /verification/);
  location = 'https://example.invalid/session';
  await assert.rejects(upload(), /endpoint/);
  assert.equal(patched, 1);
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
  await assert.rejects(receiveFile(path, bytes(), file, signal), /exists/);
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
