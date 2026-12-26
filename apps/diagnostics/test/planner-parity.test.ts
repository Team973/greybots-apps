// The planner beside the code it's to replace (versions.ts and batch.ts):
// over random libraries, all listed and hashed, both choose the same logs.
// Two stores at a time: with a longer version still in a third, the current
// code misses that the destination has one longer than what it's sending.
// The other exception is the same bytes under two names, which the current code
// takes to have only the first of them: whether another log by the second name
// is a longer version is then missed. The planner looks at both.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';

import { runBatch } from '@main/log-library/batch';
import { addFile, type RecordFile } from '@main/log-library/files';
import { findVersions } from '@main/log-library/versions';
import { plan } from '@main/sync/planner';
import { apply, copyId, initialState, type Copy } from '@main/sync/state';
import type { Destination } from '@shared/log-library';

const sha = (text: string) => createHash('sha256').update(text).digest('hex');

test('the planner chooses what the current sync does', async () => {
  let seed = 11;
  const random = (n: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor((seed / 2147483648) * n); };
  const contents = ['x', 'xx', 'xxx', 'xxxx', 'y', 'yy', 'xy', 'xyz'];
  const text = new Map(contents.map((c) => [sha(c), c]));
  const differences: string[] = [];
  let chosen = 0;
  let compared = 0;
  for (let run = 0; run < 12000; run++) {
    const [store, direction] = ([['drive', 'push'], ['drive', 'pull'], ['usb', 'push'], ['usb', 'pull']] as [Destination, 'push' | 'pull'][])[run % 4];
    const records = new Map<string, RecordFile>();
    const copies: Copy[] = [];
    for (const place of ['local', store] as const) {
      for (let i = random(6); i > 0; i--) {
        const content = contents[random(contents.length)];
        const name = ['a.hoot', 'b.hoot', 'Copy of a.hoot'][random(3)];
        const ref = `${place}/${i}/${name}`;
        const entry = { name, bytes: content.length, hash: sha(content), robot: 'frc973', recorded: '2026-12-25T10:00:00.000Z' };
        addFile(records, place, ref, entry);
        copies.push({ store: place, ref, ...entry, modified: entry.recorded, inFolder: true });
      }
    }
    // The current code knows one path for each log here.
    const live = new Map([...records.values()].flatMap((f) => (f.local && random(5) === 0 ? [[f.local, 'then'] as [string, string]] : [])));
    await findVersions(records, {
      path: (f) => (f.local || f.usb ? f.hash! : null),
      range: async (id, start, length) => Buffer.from(text.get([...records.values()].find((f) => f.drive === id)!.hash!)!.slice(start, start + length))
    }, new AbortController().signal, new Map(contents.flatMap((a) => contents.filter((b) => b.length > a.length).map((b) => [`${sha(a)}|${sha(b)}`, b.startsWith(a)] as [string, boolean]))));

    {
      const old: string[] = [];
      await runBatch(new Map([...records].map(([k, f]) => [k, { ...f }])), store, direction, undefined, new AbortController().signal, () => {}, () => {},
        async (f) => { old.push(text.get(f.hash!)!); }, 1, undefined, (f) => live.has(f.local!));
      const state = initialState(0);
      apply(state, { type: 'usbFolder', here: true, at: 0 });
      apply(state, { type: 'wanted', wanted: { [`${store}${direction === 'push' ? 'Push' : 'Pull'}`]: true } });
      for (const s of ['local', 'usb', 'drive'] as const) {
        apply(state, { type: 'connected', store: s, at: 0 });
        apply(state, { type: 'listed', store: s, generation: 1, copies: copies.filter((c) => c.store === s), at: 0 });
      }
      apply(state, { type: 'live', logs: live });
      for (const a of contents) for (const b of contents) if (b.length > a.length) apply(state, { type: 'compared', pair: `${sha(a)}|${sha(b)}`, same: b.startsWith(a) });
      const now = plan(state, 1).tasks.flatMap((t) => (t.kind === 'copy' ? [text.get(state.copies.get(t.id)!.hash!)!] : []));
      chosen += now.length;
      const names = new Map<string, Set<string>>();
      for (const c of copies) names.set(c.hash!, (names.get(c.hash!) ?? new Set()).add(c.name.replace('Copy of ', '')));
      const renamed = [...names.values()].some((n) => n.size > 1);
      compared += renamed ? 0 : 1;
      if (!renamed && old.sort().join() !== now.sort().join()) {
        differences.push(`${store} ${direction}: old ${old} new ${now} live ${[...live.keys()]} | ${copies.map((c) => `${copyId(c.store, c.ref)}=${text.get(c.hash!)}`).join(' ')}`);
      }
    }
  }
  console.log(`${compared} plans compared, ${differences.length} differences`);
  assert.deepEqual(differences.slice(0, 6), []);
  assert.ok(compared > 2000 && chosen > 2000);
});
