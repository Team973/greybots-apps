// The `._` files macOS leaves beside each file on a USB stick aren't logs.
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { importLogs } from '@main/import/importer';
import { LocalReader } from '@main/offload/readers';
import { isMacCompanion } from '@shared/offload';

test("macOS's companion files on a stick aren't taken for logs", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), 'diagnostics-mac-files-'));
  try {
    await fs.mkdir(join(root, 'logs'));
    for (const name of ['a.wpilog', '._a.wpilog', 'b.hoot', '._b.hoot', '__c.hoot']) await fs.writeFile(join(root, 'logs', name), 'x');
    const names: string[] = [];
    await new LocalReader().walk(root, ['.wpilog', '.hoot'], 3, (found) => void names.push(...found.map((f) => f.name)));
    assert.deepEqual(names.sort(), ['__c.hoot', 'a.wpilog', 'b.hoot']);

    // Imported, as a folder and as the single files a USB drive's are.
    const options = { fallbackTeam: 973, onProgress: () => {} };
    const folder = await importLogs(join(root, 'one'), [join(root, 'logs')], options);
    assert.equal(folder.files.length, 3);
    const single = await importLogs(join(root, 'two'), [join(root, 'logs', '._a.wpilog')], options);
    assert.deepEqual(single.files, []);
    assert.equal(isMacCompanion('__MACOSX/logs/._a.wpilog'), true, 'in a zip');
    assert.equal(isMacCompanion('._folder/a.wpilog'), false);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
