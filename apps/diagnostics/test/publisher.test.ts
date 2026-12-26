// The window is told of each change, once, and can tell when it's missed one.

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { Publisher, publishTo, stateChanged, watched, type PartReaders } from '@main/sync/publisher';
import type { SyncChange } from '@shared/sync';

test('changes are sent once, by part, a few times a second, or at once when asked', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  const values: Record<string, unknown> = { library: { busy: '' }, files: [], robot: { running: false }, usb: {}, imports: {}, zip: {}, indicator: 'idle' };
  const sent: SyncChange[] = [];
  const publisher = new Publisher(Object.fromEntries(Object.keys(values).map((part) => [part, () => values[part]])) as unknown as PartReaders, (change) => sent.push(change));
  publishTo(publisher);

  const first = await publisher.snapshot();
  assert.deepEqual(first.view, values);
  assert.equal(sent.at(-1)?.version, first.version);
  sent.length = 0;

  const status = watched<{ running: boolean }>('robot', values.robot as { running: boolean });
  for (let i = 0; i < 100; i++) status.running = i % 2 === 0;
  status.running = true;
  t.mock.timers.tick(249);
  assert.equal(sent.length, 0);
  t.mock.timers.tick(1);
  await publisher.snapshot();
  assert.deepEqual(sent, [{ version: first.version + 1, changes: { robot: { running: true } } }]);

  // Said to have changed, and hasn't.
  stateChanged('usb', true);
  await publisher.flush();
  assert.equal(sent.length, 1);

  values.library = { busy: 'x' };
  stateChanged('library', true);
  await publisher.flush();
  assert.deepEqual(sent[1], { version: first.version + 2, changes: { library: { busy: 'x' } } });
  assert.equal((await publisher.snapshot()).version, first.version + 2);
});
