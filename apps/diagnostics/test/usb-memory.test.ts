// A USB stick is recognised when it's plugged back in, and only that one.
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { findFolder, insideDrive, loadUsbMemory, markFolder, saveUsbMemory } from '@main/log-library/usb-memory';

test('the same stick is found again wherever it is mounted, and no other', async () => {
  const root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'diagnostics-usb-memory-')));
  try {
    const [first, again, other] = ['STICK', 'STICK 1', 'OTHER'].map((name) => join(root, name));
    await fs.mkdir(join(first, 'backup'), { recursive: true });
    await fs.mkdir(join(other, 'backup'), { recursive: true });
    const folder = join(first, 'backup');
    const id = await markFolder(folder);
    assert.equal(await markFolder(folder), id, 'its ID is kept');
    assert.notEqual(await markFolder(join(other, 'backup')), id);
    assert.equal(insideDrive(folder, [other, first]), 'backup');
    assert.equal(insideDrive(first, [other, first]), '');

    const memory = { id, path: folder, inside: 'backup', push: true, directory: '/data' };
    assert.equal(await findFolder(memory, [other]), folder);
    // Back under another name.
    await fs.rename(first, again);
    assert.equal(await findFolder(memory, [other]), null);
    assert.equal(await findFolder(memory, [other, again]), join(again, 'backup'));
    // Another stick where it was.
    await fs.rename(other, first);
    assert.equal(await findFolder(memory, [first]), null);

    const file = join(root, 'app', 'usb.json');
    assert.equal(await loadUsbMemory(file), null);
    await saveUsbMemory(file, memory);
    assert.deepEqual(await loadUsbMemory(file), memory);
    await fs.writeFile(file, '{"id":5}');
    assert.equal(await loadUsbMemory(file), null);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
