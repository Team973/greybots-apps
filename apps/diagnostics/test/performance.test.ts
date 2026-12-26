import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate as turn, setTimeout as sleep } from 'node:timers/promises';

import { performanceResult, shareRecording } from '@main/performance/sharing';
import { Session } from '@main/performance/session';
import { analyze } from '@main/performance/analyze';
import { validSender } from '@main/performance/sender';
import type { IpcMainInvokeEvent, WebContents, WebFrameMain } from 'electron';

import { EventBuffer, calibration } from '@shared/performance';
import { recording, startRecording } from '@main/performance/recorder';
import { claimUsbFiles } from '@main/log-library/usb-claim';
import { SyncEngine } from '@main/sync/engine';
import type { Copy } from '@main/sync/state';

test('each source rolls independently, rejects invalid values and never copies arbitrary fields', () => {
  const main = new EventBuffer('main', 2);
  const renderer = new EventBuffer('renderer', 100, 110);
  const extra = { kind: 'scheduled' as const, wait: 2, path: 'PRIVATE' };
  for (const source of [main, renderer]) {
    for (let i = 0; i < 4; i++) source.append(i, extra);
    source.append(4, { kind: 'scheduled', wait: NaN });
    source.append(4, { kind: 'PRIVATE' } as never);
    const data = source.drain();
    if (source === main) assert.deepEqual(data.events.map(e => e.seq), [3, 4]);
    else assert.equal(data.evicted, 3);
    assert.equal(data.rejected, 2);
    assert.equal(data.events.length + data.evicted, 4);
    assert.ok(!JSON.stringify(data).includes('PRIVATE'));
  }
});

test('a missed deadline needs no pending work, and an asynchronous scan alone shows no stall', async t => {
  let tick: () => void;
  const timer = { unref: () => timer };
  const arms = t.mock.method(globalThis, 'setTimeout', (callback: () => void, delay: number) => {
    assert.equal(delay, 20);
    tick = callback;
    return timer;
  });
  const clears = t.mock.method(globalThis, 'clearTimeout', (handle: unknown) => assert.equal(handle, timer));
  let now = 0;
  const capture = startRecording(() => now);
  const endScan = capture.usb('usbScan');
  for (let i = 0; i < 60; i++) {
    now += 20;
    tick!();
  }
  endScan(17);
  now += 5020;
  tick!();
  const { totals, events } = capture.stop();
  assert.equal(clears.mock.callCount(), 1);
  tick!();
  assert.equal(arms.mock.callCount(), 62);
  assert.equal(totals.callbacks, 0);
  assert.equal(totals.worstLate, 5000);
  assert.equal(totals.samples, 61);
  assert.equal(events.filter(e => e.kind === 'probe').length, 1);
  assert.ok(events.some(e => e.kind === 'probe' && e.deadline === 1220));
  assert.ok(events.some(e => e.kind === 'usbScan' && e.duration === 1200));
  assert.ok(events.some(e => e.kind === 'interval' && e.worst === 0 && e.samples === 50));
});

test('coalescing keeps the first timestamp and restart drops old callbacks and spans', async () => {
  let now = 0;
  const engine = new SyncEngine();
  const first = startRecording(() => now);
  engine.dispatch({ type: 'wanted', wanted: {} });
  now = 10;
  engine.dispatch({ type: 'wanted', wanted: {} });
  now = 100;
  await turn();
  const late = first.usb('usbScan');
  engine.dispatch({ type: 'wanted', wanted: {} });
  const { totals } = first.stop();
  assert.equal(totals.worstWait, 100);
  assert.equal(totals.maxPending, 2);
  assert.equal(totals.oldest, 100);
  const second = startRecording();
  late(10);
  await turn();
  const result = second.stop();
  assert.equal(result.totals.callbacks, 0);
  assert.equal(result.totals.maxPending, 0);
  assert.ok(!result.events.some(e => e.kind === 'usbScan'));
  assert.equal(recording, undefined);
  assert.throws(() => second.stop());
});

async function burst(count: number, enabled: boolean) {
  const at = Date.now();
  const engine = new SyncEngine(() => at);
  const copies: Copy[] = Array.from({ length: count }, (_, i) => ({
    store: 'usb', ref: 'PRIVATE/' + i, name: i + '.wpilog', hash: 'PRIVATE' + i,
    bytes: 42, robot: 'frc973', modified: new Date(at).toISOString(), recorded: new Date(at).toISOString()
  }));
  const capture = enabled ? startRecording() : undefined;
  let result;
  let elapsed = 0;
  let claimed = 0;
  try {
    engine.dispatch({ type: 'wanted', wanted: { usbPull: true } });
    for (const store of ['local', 'usb'] as const) {
      engine.dispatch({ type: 'connected', store, at }, { type: 'listing', store });
      engine.dispatch({ type: 'listed', store, generation: engine.state.stores[store].generation, copies: store === 'usb' ? copies : [], at });
    }
    engine.register({
      'copy|usb→local': async (tasks, work) => {
        const wanted = new Map(tasks.map(task => [task.key, task]));
        const start = performance.now();
        claimed = claimUsbFiles(tasks, wanted, work).length;
        elapsed = performance.now() - start;
        engine.dispatch({ type: 'wanted', wanted: { usbPull: false } });
      }
    });
    await turn();
    await turn();
    await sleep(25);
  } finally {
    if (capture && recording === capture) result = capture.stop();
  }
  assert.equal(claimed, count);
  return { elapsed, result };
}

test('real USB claims expose nested plans, callback wait and independent probe delay', async () => {
  await burst(50, false);
  await burst(50, true);
  for (const count of [100, 500, 1000]) {
    const off = await burst(count, false);
    const { elapsed, result } = await burst(count, true);
    assert.ok(result);
    const { events, totals } = result;
    const batch = events.find(e => e.kind === 'usbClaim');
    assert.ok(batch && batch.kind === 'usbClaim');
    assert.equal(batch.claimed, count);
    assert.equal(batch.inline, count - 1);
    assert.ok(batch.duration <= elapsed);
    assert.ok(batch.planning <= batch.duration);
    assert.ok(totals.worstWait >= batch.planning);
    assert.ok(totals.worstLate >= batch.duration - 20);
    const frozen = analyze({ main: result, renderer: [], interrupted: false, build: 'test', platform: 'test', electron: 'test', recordingId: 'test' });
    shareRecording(frozen);
    assert.deepEqual(performanceResult(), frozen.report);
    assert.equal(frozen.report.main.worstBatchInline, count - 1);
    assert.equal(frozen.report.main.worstBatch, batch.duration);
    shareRecording();
    assert.ok(!JSON.stringify(frozen).includes('PRIVATE'));
    console.log({ count, off: off.elapsed, elapsed, inline: batch.inline, wait: totals.worstWait, late: totals.worstLate, oldest: totals.oldest });
  }
});

test('only the current top frame of the Diagnostics window can use the recorder', () => {
  const url = 'file:///app/index.html';
  const frame = { url: url + '#/library' } as WebFrameMain;
  const contents = { mainFrame: frame } as WebContents;
  const event = { sender: contents, senderFrame: frame } as IpcMainInvokeEvent;
  assert.ok(validSender(event, contents, frame, url));
  assert.ok(!validSender(event, { mainFrame: frame } as WebContents, frame, url));
  assert.ok(!validSender(event, contents, null, url));
  assert.ok(!validSender(event, contents, { url } as WebFrameMain, url));
  assert.ok(!validSender({ ...event, senderFrame: { url } } as IpcMainInvokeEvent, contents, frame, url));
  assert.ok(!validSender(event, contents, frame, url + '?other'));
});

test('lowest round trip bounds clock uncertainty and partial drain preserves validated events', async () => {
  assert.deepEqual(calibration([[0, 200, 201, 101], [0, 101, 111, 12]]), { offset: 100, uncertainty: 1 });
  const session = new Session({ build: '1', platform: 'test', electron: '1' }, async input => analyze(input));
  const clock = { offset: performance.now(), uncertainty: 1 };
  const id = session.begin('');
  assert.throws(() => session.ready('old', clock));
  session.ready(id, clock);
  recording!.usb('usbScan');
  session.freeze(id, { duration: 150, count: 2, marks: [], longTasks: true, evicted: 0, rejected: 0 });
  const page = JSON.stringify([{ kind: 'longTask', source: 'renderer', seq: 1, duration: 60, at: 60 }]);
  assert.throws(() => session.chunk(id, 1, page));
  assert.throws(() => session.chunk(id, 0, ' '.repeat(65537)));
  session.chunk(id, 0, page);
  assert.throws(() => session.chunk(id, 1, page));
  await assert.rejects(session.finish(id, clock));
  session.interrupt();
  const { report } = await session.read();
  assert.equal(report?.main.unfinished, 1);
  assert.equal(report?.coverage.interrupted, true);
  assert.equal(report?.coverage.overlap, null);
  assert.equal(report?.timings.longTask.samples, 1);
  assert.equal(report?.timings.longTask.p95, undefined);
  assert.throws(() => session.chunk(id, 1, page));
  session.discard(id);
  const next = session.begin('');
  session.ready(next, clock);
  recording!.snapshot(973);
  session.interrupt();
  const lost = await session.read();
  assert.equal(lost.report?.coverage.interrupted, true);
  assert.equal(lost.report?.coverage.renderer.count, 0);
  assert.equal(lost.report?.snapshots, 1);
  assert.throws(() => session.share(id, true));
  session.quit();
  assert.equal(recording, undefined);
});

test('unavailable loop counters are distinct from measured idle time and thread CPU', () => {
  const main = startRecording().stop();
  const input = { main, renderer: [], interrupted: false, build: 'test', platform: 'test', electron: 'test', recordingId: 'test' };
  main.events = [
    { source: 'main', seq: 1, at: 1000, kind: 'threadCpu', duration: 1000, cpuMs: 100 },
    { source: 'main', seq: 2, at: 1500, kind: 'threadCpu', duration: 500, cpuMs: 200 }
  ];
  const { report } = analyze(input);
  assert.equal(report.utilization, undefined);
  assert.ok(report.unavailable.includes('Main event-loop utilization'));
  assert.equal(report.mainThreadCpu, .2);
  main.events.push({ source: 'main', seq: 3, at: 1000, kind: 'loopUsage', duration: 1000, active: 0, idle: 1000 });
  assert.equal(analyze(input).report.utilization, 0);
  main.events.push({ source: 'main', seq: 4, at: 1500, kind: 'loopUsage', duration: 500, active: 300, idle: 200 });
  assert.equal(analyze(input).report.utilization, .2);
});
