import { deflateSync } from 'node:zlib';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { incomingShare, readShare, decodeShare, shareLink, type Snapshot } from '@shared/share';
import { newPanel } from '@shared/plots';

const field = newPanel('field', 'panel1', '2026');
const snapshot: Snapshot = {
  version: 2,
  logId: 'a'.repeat(64),
  start: 1,
  end: 30,
  cursor: 12,
  tab: 1,
  levels: ['warning'],
  routine: false,
  layout: {
    axes: [{ id: 'axis1', side: 'right' }],
    traces: [{ axis: 'axis1', key: 'battery', kind: 'number', band: 'top', hidden: true, color: '#cc00ff' }],
    eventKinds: [],
    panels: [field],
    span: { type: 'all' },
  },
};
assert.deepEqual(readShare({ ...snapshot, notForSharing: 'private' }), snapshot);
assert.equal(readShare({ ...snapshot, tab: 2 }), null);
assert.equal(readShare({ ...snapshot, levels: ['bad'] }), null);

test('desktop and pasted web links restore the same view', async () => {
  const view = {
    ...snapshot,
    layout: { ...snapshot.layout, traces: snapshot.layout.traces.map((trace) => ({ ...trace, key: '電圧 ⚡' })) },
  };
  const direct = await shareLink(view, 123);
  assert.ok(direct.startsWith('greybots-diagnostics://open/#view='));
  const url = 'https://example.invalid/' + new URL(direct).hash;
  assert.equal(incomingShare(['electron', direct]), direct);
  assert.equal(incomingShare([url]), null);
  for (const link of [url, direct]) assert.deepEqual(await decodeShare(link), { view, bytes: 123 });
});
test('long links survive desktop handoff', async () => {
  const traces = Array.from({ length: 10 }, (_, i) => ({
    ...snapshot.layout.traces[0],
    key: Array.from({ length: 50 }, (_, j) => Math.sin(i * 50 + j).toFixed(5)).join(''),
  }));
  const url = await shareLink({ ...snapshot, layout: { ...snapshot.layout, traces } }, 123);
  assert.ok(url.length > 2048);
  assert.equal(incomingShare([url]), url);
  assert.deepEqual((await decodeShare(url)).view.layout.traces, traces);
});
test('reject malformed, truncated or oversized views and local paths', async () => {
  const prefix = 'https://example.org/#view=';
  const encoded = (raw: unknown) => prefix + deflateSync(JSON.stringify(raw)).toString('base64url');
  for (const bad of [
    { version: 1 },
    { logId: '/tmp/log' },
    { cursor: 31 },
    { end: 0 },
    { start: -1 },
    { end: Infinity },
    { bytes: -1 },
    { padding: 'x'.repeat(131072) },
  ]) {
    await assert.rejects(decodeShare(encoded({ ...snapshot, bytes: 1, ...bad })));
  }
  const url = await shareLink(snapshot, 123);
  for (const bad of ['https://example.org/s/123', url.slice(0, -5), prefix + 'bad', prefix + 'A'.repeat(200000)])
    await assert.rejects(decodeShare(bad));
  await assert.rejects(shareLink({ ...snapshot, logId: '/tmp/log' }, 123));
});
