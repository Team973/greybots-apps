// What's copied where, and why the rest waits: state in, plan out. Each rule
// here was a bug or a decision once (docs/design.md, Log sync).

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { goneMs, listEveryMs, pairKey, plan, refusedMs, retryAfterMs, type CopyTask, type Plan } from '@main/sync/planner';
import { apply, copyId, initialState, originOf, stampOf, storeKey, type Copy, type SyncEvent, type SyncState, type Wanted } from '@main/sync/state';
import { rowsOf } from '@main/log-library/rows';
import { storeCounts, type Source } from '@shared/log-library';

const t0 = Date.parse('2026-12-25T12:00:00Z');
const everything: Partial<Wanted> = { robotPull: true, usbPull: true, usbPush: true, drivePull: true, drivePush: true, offloadDays: 7 };
const name = 'FRC_20261225_100000.wpilog';

// Contents are strings: one log is the start of another when its is. A
// copy's hash is its content.
const copy = (store: Source, content: string, extra: Partial<Copy> = {}): Copy => ({
  store, ref: extra.ref ?? `${store}/${extra.name ?? name}`, name, bytes: content.length, modified: '2026-12-25T10:05:00.000Z',
  recorded: '2026-12-25T10:00:00.000Z', robot: 'frc973', hash: store === 'robot' ? undefined : content, inFolder: store === 'usb' || undefined, ...extra
});

class World {
  state = initialState(t0);
  now = t0;
  constructor(copies: Copy[] = [], wanted: Partial<Wanted> = everything, stores: Source[] = ['local', 'usb', 'drive']) {
    this.do({ type: 'wanted', wanted }, { type: 'usbFolder', here: stores.includes('usb'), at: t0 });
    for (const store of stores) this.do({ type: 'connected', store, at: t0 });
    this.do({ type: 'downloading', on: true }, { type: 'downloading', on: false });
    for (const store of stores) this.list(store, copies.filter((c) => c.store === store));
  }
  do(...events: SyncEvent[]) {
    for (const event of events) apply(this.state, event);
    return this;
  }
  list(store: Source, copies: Copy[]) {
    return this.do({ type: 'listing', store }, { type: 'listed', store, generation: this.state.stores[store].generation, copies: copies.map((c) => ({ ...c })), at: this.now });
  }
  plan(): Plan { return plan(this.state, this.now); }
  copies() { return this.plan().tasks.filter((t): t is CopyTask => t.kind === 'copy').map((t) => `${t.id}>${t.to}`).sort(); }
  kinds() { return this.plan().tasks.map((t) => (t.kind === 'copy' ? `copy ${t.from}>${t.to}` : t.kind === 'list' ? `list ${t.store}` : t.kind)).sort(); }
  held(to?: Source) { return this.plan().held.filter((h) => !to || h.to === to).map((h) => h.reason); }
}
const only = (...on: (keyof Wanted)[]) => Object.fromEntries(on.map((key) => [key, true]));

test('1: nothing is copied anywhere that is off, unless it was selected', () => {
  const world = new World([copy('local', 'abc'), copy('drive', 'xyz', { name: 'b.hoot' })], {});
  assert.deepEqual(world.plan().tasks, []);
  world.do({ type: 'requested', request: { id: 1, from: 'local', to: 'drive', copies: [`local|local/${name}`], at: t0 } });
  assert.deepEqual(world.copies(), [`local|local/${name}>drive`]);
  assert.equal(world.plan().requests.get(1)!.open, 1);
});

test('2: with the destination gone, it waits', () => {
  const world = new World([copy('local', 'abc')], only('drivePush', 'usbPush'), ['local']);
  assert.deepEqual(world.kinds(), []);
  assert.deepEqual(world.held(), ['disconnected', 'disconnected']);
  // Another stick than the one chosen: never written to.
  world.do({ type: 'connected', store: 'usb', at: t0 }).list('usb', []);
  assert.deepEqual(world.copies(), []);
});

test('3: a store is listed before anything is copied to or from it', () => {
  const world = new World([copy('local', 'abc')]);
  world.do({ type: 'connected', store: 'drive', at: t0 });
  assert.deepEqual(world.kinds(), ['copy local>usb', 'list drive']);
  assert.deepEqual(world.held('drive'), ['checking']);
  // Something here changed, and it hasn't been looked at since.
  world.do({ type: 'changed', store: 'local' });
  assert.deepEqual(world.kinds(), ['list drive', 'list local']);
});

test('4 and 5: what is there already, or has a longer version, stays put', () => {
  for (const [local, drive, wants] of [
    ['abc', 'abc', []],
    ['abc', 'abcdef', [`drive|drive/${name}>local`]],
    ['abcdef', 'abc', [`local|local/${name}>drive`]]
  ] as const) {
    const world = new World([copy('local', local), copy('drive', drive)], only('drivePush', 'drivePull'));
    if (local !== drive) {
      assert.ok(world.kinds().includes('compare'));
      world.do({ type: 'compared', pair: local < drive ? pairKey(local, drive) : pairKey(drive, local), same: true });
    }
    assert.deepEqual(world.copies(), wants);
  }
  // Two lengths here: the longer one goes.
  const world = new World([copy('local', 'abc', { ref: 'short' }), copy('local', 'abcdef', { ref: 'long' })], only('drivePush'));
  world.do({ type: 'compared', pair: pairKey('abc', 'abcdef'), same: true });
  assert.deepEqual(world.copies(), ['local|long>drive']);
  // The shorter one there is what's replaced, but never on Drive.
  const pull = new World([copy('local', 'abc'), copy('drive', 'abcdef')], only('drivePull'));
  pull.do({ type: 'compared', pair: pairKey('abc', 'abcdef'), same: true });
  assert.equal((pull.plan().tasks[0] as CopyTask).replaces, `local|local/${name}`);
  const push = new World([copy('local', 'abcdef'), copy('drive', 'abc')], only('drivePush'));
  assert.equal((push.plan().tasks[0] as CopyTask).replaces, undefined);
  // The same bytes under two paths here go once.
  assert.equal(new World([copy('local', 'abc', { ref: 'a' }), copy('local', 'abc', { ref: 'b' })], only('drivePush')).copies().length, 1);
});

test('two different logs by one name are both kept', () => {
  const world = new World([copy('local', 'abc'), copy('drive', 'xyzxyz')], only('drivePush', 'drivePull'));
  world.do({ type: 'compared', pair: pairKey('abc', 'xyzxyz'), same: false });
  assert.deepEqual(world.copies(), [`drive|drive/${name}>local`, `local|local/${name}>drive`]);
  assert.ok(world.plan().tasks.every((t) => t.kind !== 'copy' || !t.replaces));
});

test('the same bytes there under another name are the same log', () => {
  const world = new World([copy('local', 'abc'), copy('drive', 'abc', { name: 'renamed.wpilog' })], only('drivePush', 'drivePull'));
  assert.deepEqual(world.kinds(), []);
  // Only one of the same size could be: the rest needn't be read.
  const usb = new World([copy('usb', 'abc', { hash: undefined }), copy('local', 'xyz', { name: 'other.hoot', hash: undefined }),
    copy('local', 'xy', { name: 'short.hoot', hash: undefined })], only('usbPull'));
  assert.deepEqual(usb.plan().tasks.map((t) => (t.kind === 'hash' ? t.id : t.kind)).sort(), ['local|local/other.hoot', `usb|usb/${name}`]);
});

test('6: a log is hashed, then compared, before it is copied', () => {
  const world = new World([copy('local', 'abcdef', { hash: undefined }), copy('usb', 'abc', { hash: undefined })], only('usbPush'));
  assert.deepEqual(world.kinds(), ['hash', 'hash']);
  assert.deepEqual(world.held(), ['checking']);
  for (const [id, hash] of [[`local|local/${name}`, 'abcdef'], [`usb|usb/${name}`, 'abc']]) {
    // As it was before it changed: no use now.
    world.do({ type: 'hashed', id, stamp: '1|then', hash: 'old' });
    world.do({ type: 'hashed', id, stamp: stampOf(world.state.copies.get(id)!), hash });
  }
  assert.deepEqual(world.kinds(), ['compare']);
  // It can't be: separate logs for now, and tried again later.
  world.do({ type: 'failed', key: `compare|${pairKey('abc', 'abcdef')}`, message: 'gone', retry: 'later', at: world.now });
  assert.deepEqual(world.kinds(), ['copy local>usb']);
  world.now += retryAfterMs(1);
  assert.deepEqual(world.kinds(), ['compare']);
  // A new log on a stick has nothing to be compared with: not read twice.
  assert.deepEqual(new World([copy('usb', 'abc', { hash: undefined })], only('usbPull')).kinds(), ['copy usb>local']);
});

test('7: a log still being written is not pushed by itself, but is when selected', () => {
  const world = new World([copy('local', 'abc')], only('drivePush', 'usbPush'));
  const live = new Map([[`local/${name}`, 'then']]);
  world.do({ type: 'live', logs: live });
  assert.deepEqual(world.copies(), []);
  assert.deepEqual(world.held(), ['live', 'live']);
  world.do({ type: 'requested', request: { id: 1, from: 'local', to: 'drive', copies: [`local|local/${name}`], at: t0 } });
  assert.deepEqual(world.copies(), [`local|local/${name}>drive`]);
  // During a download, which are isn't known.
  world.do({ type: 'requestOver', id: 1 }, { type: 'live', logs: new Map() }, { type: 'downloading', on: true });
  assert.deepEqual([world.copies(), world.held()], [[], ['downloading', 'downloading']]);
  // The robot's been gone a minute: settled, and not after a short dropout.
  world.do({ type: 'downloading', on: false }, { type: 'live', logs: live });
  world.now = t0 + goneMs - 1;
  assert.ok(!world.kinds().includes('settle'));
  assert.equal(world.plan().wakeAt, t0 + goneMs);
  world.now += 1;
  assert.ok(world.kinds().includes('settle'));
});

const onRobot = (extra: Partial<Copy> = {}) => copy('robot', 'abcdef', extra);
const robotWorld = (copies: Copy[], wanted: Partial<Wanted> = everything) => new World(copies, wanted, ['local', 'robot']);

test('8: logs are fetched from the robot unasked only when it may be, and that is asked first', () => {
  const world = robotWorld([onRobot()]);
  assert.deepEqual(world.kinds(), ['ask']);
  world.do({ type: 'refusal', reason: 'the robot is enabled', at: world.now });
  assert.deepEqual(world.kinds(), []);
  assert.deepEqual(world.plan().held.find((h) => h.to === 'local'), { id: `robot|robot/${name}`, to: 'local', reason: 'robot', message: 'the robot is enabled' });
  world.now += refusedMs;
  assert.ok(world.kinds().includes('ask'));
  world.do({ type: 'refusal', reason: '', at: world.now });
  assert.deepEqual(world.plan().tasks.find((t) => t.kind === 'fetch'), { kind: 'fetch', key: 'fetch', lane: 'robot', only: [`robot/${name}`] });
  world.do({ type: 'downloading', on: true });
  assert.ok(!world.kinds().includes('fetch'), 'one download at a time');
});

test('when the robot connects everything is fetched, without asking, if Pull is on', () => {
  const world = new World([], everything, ['local']);
  world.do({ type: 'connected', store: 'robot', at: t0 });
  assert.deepEqual(world.plan().tasks, [{ kind: 'fetch', key: 'fetch', lane: 'robot', only: null }]);
  world.do({ type: 'downloading', on: true }, { type: 'downloading', on: false });
  assert.deepEqual(world.kinds(), ['list robot']);
  const off = new World([], {}, ['local']);
  off.do({ type: 'connected', store: 'robot', at: t0 });
  assert.deepEqual(off.plan().tasks, []);
});

test('9 and 10: old, unnamed, unfinished and already fetched logs stay on the robot', () => {
  const held = (log: Copy, ...events: SyncEvent[]) => {
    const world = robotWorld([log]).do(...events);
    assert.deepEqual(world.kinds(), []);
    return world.held('local');
  };
  assert.deepEqual(held(onRobot({ name: 'FRC_20261201_100000.wpilog' })), ['too old']);
  assert.deepEqual(held(onRobot({ name: 'WPILIB_TBD_123.wpilog' })), ['unnamed']);
  assert.deepEqual(held(onRobot(), { type: 'writing', paths: new Set([`robot/${name}`]) }), ['live']);
  // Deleted here since: it doesn't come straight back.
  const log = onRobot();
  assert.deepEqual(held(log, { type: 'dealt', copies: [[copyId('robot', log.ref), stampOf(log)]] }), []);
  // Known by where it was, its size and time.
  const here = copy('local', 'abcdef', { origins: [originOf(log.ref, log.bytes, log.modified)] });
  assert.deepEqual(robotWorld([log, here], only('robotPull')).kinds(), []);
  assert.deepEqual(robotWorld([{ ...log, bytes: 7 }, here], only('robotPull')).kinds(), ['ask']);
  // A clock that isn't set says nothing about its age.
  assert.deepEqual(robotWorld([onRobot({ name: 'rio.hoot', modified: '1970-01-01T00:01:00.000Z' })]).kinds(), ['ask']);
});

test('11: what failed is tried again when it could work, never straight away', () => {
  const world = new World([copy('local', 'abc')], only('drivePush'));
  const key = world.plan().tasks[0].key;
  // Its own fault: once it's changed, or when it's selected.
  world.do({ type: 'failed', key, message: 'mismatch', retry: 'file', at: world.now });
  world.now += 1e9;
  world.list('drive', []);
  assert.deepEqual([world.copies(), world.held()], [[], ['failed']]);
  world.do({ type: 'requested', request: { id: 1, from: 'local', to: 'drive', copies: [`local|local/${name}`], at: world.now } });
  assert.equal(world.copies().length, 1);
  world.do({ type: 'failed', key, message: 'again', retry: 'file', at: world.now });
  assert.deepEqual([world.copies(), world.plan().requests.get(1)], [[], { open: 0, present: 0, unavailable: 0, failed: 1 }]);
  world.do({ type: 'requestOver', id: 1 });
  world.list('local', [copy('local', 'abcd')]);
  assert.equal(world.copies().length, 1);

  // The service's: everything to it waits, longer each time.
  let wait = 0;
  for (let i = 1; i <= 6; i++) {
    world.do({ type: 'failed', key: storeKey('drive'), message: 'HTTP 429', retry: 'later', store: 'drive', at: world.now });
    assert.deepEqual(world.copies(), []);
    const next = world.plan().wakeAt! - world.now;
    assert.ok(next >= wait && next <= listEveryMs.drive);
    wait = Math.min(next, wait || next);
    world.now += retryAfterMs(i);
    world.list('drive', []);
    assert.equal(world.copies().length, 1);
  }
  world.do({ type: 'failed', key: storeKey('drive'), message: 'x', retry: 'later', store: 'drive', at: world.now });
  world.do({ type: 'connected', store: 'drive', at: world.now }).list('drive', []);
  assert.equal(world.copies().length, 1, 'signed in again');
  world.do({ type: 'listFailed', store: 'drive', generation: world.state.stores.drive.generation, message: 'offline' });
  assert.deepEqual([world.copies(), world.held()], [[], ['failed']]);
});

test('a log brought from USB before, and since deleted, is not brought again unless selected', () => {
  const log = copy('usb', 'abc');
  const world = new World([log], only('usbPull'));
  world.do({ type: 'dealt', copies: [[copyId('usb', log.ref), '3']] });
  assert.deepEqual(world.copies(), []);
  world.do({ type: 'requested', request: { id: 1, from: 'usb', to: 'local', copies: [copyId('usb', log.ref)], at: t0 } });
  assert.deepEqual(world.copies(), [`usb|${log.ref}>local`]);
  // A longer one than what's here is.
  const longer = new World([copy('usb', 'abcdef'), copy('local', 'abc')], only('usbPull'));
  longer.do({ type: 'dealt', copies: [[`usb|usb/${name}`, '6']] }, { type: 'compared', pair: pairKey('abc', 'abcdef'), same: true });
  assert.deepEqual(longer.copies(), [`usb|usb/${name}>local`]);
});

test('what was found out before a store went, or missed what changed meanwhile, is not used', () => {
  const world = new World([], only('drivePull'));
  const { generation } = world.state.stores.drive;
  world.do({ type: 'gone', store: 'drive', at: t0 }, { type: 'connected', store: 'drive', at: t0 });
  world.do({ type: 'listed', store: 'drive', generation, copies: [copy('drive', 'abc')], at: t0 });
  assert.deepEqual(world.kinds(), ['list drive']);
  // Copied here while this computer was being listed.
  world.do({ type: 'listing', store: 'local' }, { type: 'copyAdded', copy: copy('local', 'abc') });
  world.do({ type: 'listed', store: 'local', generation: world.state.stores.local.generation, copies: [], at: t0 });
  world.list('drive', [copy('drive', 'abc')]);
  assert.deepEqual(world.copies(), []);
  // One that's changed can't be relied on until it's been listed again, nor
  // if it changed again meanwhile.
  world.do({ type: 'copyGone', id: `local|local/${name}` }, { type: 'changed', store: 'local' }, { type: 'listing', store: 'local' });
  assert.deepEqual([world.copies(), world.held()], [[], ['checking']]);
  world.do({ type: 'changed', store: 'local' }, { type: 'listed', store: 'local', generation: world.state.stores.local.generation, copies: [], at: t0 });
  assert.deepEqual(world.kinds(), ['list local']);
  world.list('local', []);
  assert.deepEqual(world.kinds(), ['copy drive>local']);
});

// Random worlds, with the plan carried out as the workers would, a step at a
// time: it ends with nothing left to do, never copies into a store that
// hasn't been listed, and never loses the longest version of anything.
test('a log in two places comes from one of them, and from the other if that fails', () => {
  const both = [copy('usb', 'same', { drive: '/S' }), copy('drive', 'same'), copy('drive', 'drive only', { name: 'b.hoot' })];
  const world = new World(both, only('usbPull', 'drivePull'));
  const usb = `usb|usb/${name}>local`;
  assert.deepEqual(world.copies(), ['drive|drive/b.hoot>local', usb]);
  // Nor once that's under way.
  const { key } = world.plan().tasks.find((t) => t.kind === 'copy' && t.from === 'usb')!;
  world.do({ type: 'started', keys: [key] });
  assert.deepEqual(world.copies(), ['drive|drive/b.hoot>local']);
  assert.deepEqual(world.held('local'), ['elsewhere']);
  world.do({ type: 'failed', key, message: 'Unplugged', retry: 'reconnect', store: 'usb', at: t0 });
  assert.deepEqual(world.copies(), [`drive|drive/${name}>local`, 'drive|drive/b.hoot>local']);
  // The other way round: Drive had begun before the stick was plugged in.
  const drive = new World(both, only('usbPull', 'drivePull'), ['local', 'drive']);
  drive.do({ type: 'started', keys: [drive.plan().tasks.find((t) => t.kind === 'copy' && t.id === `drive|drive/${name}`)!.key] });
  drive.do({ type: 'usbFolder', here: true, at: t0 }, { type: 'connected', store: 'usb', at: t0 }).list('usb', both.slice(0, 1));
  assert.deepEqual(drive.copies(), ['drive|drive/b.hoot>local']);
});

test('the cards count each log once, and tell waiting from stuck', () => {
  const count = (world: World, store: Source) => {
    const { stuck, waiting, ...counts } = storeCounts(rowsOf(world.state, world.plan()), store);
    return { ...Object.fromEntries(Object.entries(counts).filter(([, n]) => n)), ...(stuck.length && { stuck: stuck.map((f) => f.name) }), ...(waiting.length && { waiting: waiting.map((w) => `${w.names.length}: ${w.why}`) }) };
  };
  const logs = [copy('local', 'both'), copy('drive', 'both'), copy('local', 'here!', { name: 'here.hoot' }), copy('drive', 'there!!', { name: 'there.hoot' })];
  assert.deepEqual(count(new World(logs, {}), 'drive'), { inSync: 1, onlyHere: 1, onlyThere: 1 });
  const world = new World(logs, only('drivePush', 'drivePull'));
  assert.deepEqual(count(world, 'drive'), { inSync: 1, pull: 1, push: 1 });
  // Being copied is still pending.
  const { key } = world.plan().tasks.find((t) => t.kind === 'copy' && t.to === 'drive')!;
  world.do({ type: 'started', keys: [key] });
  assert.deepEqual(count(world, 'drive'), { inSync: 1, pull: 1, push: 1 });
  // Drive refusing is only a wait. A different log in its place isn't.
  world.do({ type: 'failed', key, message: 'Try later', retry: 'later', store: 'drive', at: t0 });
  assert.deepEqual(count(world, 'drive'), { inSync: 1, pull: 1, push: 1, waiting: ["1: Didn't copy: Try later"] });
  world.do({ type: 'failed', key, message: 'Another is there', retry: 'file', at: t0 });
  assert.deepEqual(count(world, 'drive'), { inSync: 1, pull: 1, stuck: ['here.hoot'] });
  // Rescanning another store doesn't try it again; rescanning this one does.
  world.do({ type: 'refresh', store: 'usb' });
  assert.deepEqual([world.state.failures.size, world.state.stores.usb.due, world.state.stores.drive.due], [1, true, false]);
  world.do({ type: 'refresh', store: 'drive' });
  assert.deepEqual([world.state.failures.size, world.state.stores.drive.due], [0, true]);
  // What's in both stays so while either is looked at again, or can't be.
  world.do({ type: 'changed', store: 'local' });
  assert.deepEqual(count(world, 'drive'), { inSync: 1, checking: 2 });
  // Not read yet: neither here nor there until it is.
  const unread = new World([copy('usb', 'same', { hash: undefined }), copy('local', 'same')], only('usbPush'));
  assert.deepEqual(count(unread, 'usb'), { checking: 2 });
  unread.do({ type: 'hashed', id: `usb|usb/${name}`, stamp: stampOf(copy('usb', 'same')), hash: 'same' });
  assert.deepEqual(count(unread, 'usb'), { inSync: 1 });
  // On the robot: too old is left there, still being written is a wait.
  const old = copy('robot', 'old', { ref: '/old', name: 'FRC_20261101_100000.wpilog' });
  const now = copy('robot', 'now', { ref: '/now', name: 'FRC_20261225_110000.wpilog' });
  const robot = new World([old, now], only('robotPull'), ['local', 'robot']);
  robot.do({ type: 'wanted', wanted: { offloadDays: 7 } }, { type: 'writing', paths: new Set(['/now']) });
  assert.deepEqual(count(robot, 'robot'), { pull: 1, left: 1, waiting: ['1: Still being recorded by the robot. Copied once the log is finished.'] });
});

test('carrying out plans always finishes, and never guesses or loses a log', () => {
  let seed = 7;
  const random = (n: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor((seed / 2147483648) * n); };
  const pick = <T>(list: T[]) => list[random(list.length)];
  const names = ['a.hoot', 'b.hoot', 'c.hoot'];
  const contents = ['x', 'xx', 'xxx', 'xxxx', 'y', 'yy', 'xy'];
  for (let run = 0; run < 400; run++) {
    const real: Record<'local' | 'usb' | 'drive', Copy[]> = { local: [], usb: [], drive: [] };
    for (const store of ['local', 'usb', 'drive'] as const) {
      for (let i = random(5); i > 0; i--) {
        const n = pick(names);
        real[store].push(copy(store, pick(contents), { name: n, ref: `${store}/${i}/${n}`, hash: undefined }));
      }
    }
    const content = new Map(Object.values(real).flat().map((c) => [copyId(c.store, c.ref), ''.padEnd(c.bytes)]));
    for (const c of Object.values(real).flat()) content.set(copyId(c.store, c.ref), pick(contents.filter((x) => x.length === c.bytes)));
    const longestBefore = [...content.values()];
    const wanted = Object.fromEntries(Object.keys(everything).map((key) => [key, key === 'offloadDays' ? 0 : random(3) > 0])) as Partial<Wanted>;
    const world = new World([], { ...wanted, shown: random(2) > 0 }, []);
    world.do({ type: 'usbFolder', here: true, at: t0 });
    for (const store of ['local', 'usb', 'drive'] as const) world.do({ type: 'connected', store, at: t0 });
    let steps = 0;
    for (;;) {
      const { tasks } = world.plan();
      if (!tasks.length) break;
      assert.ok(++steps < 500, `run ${run} doesn't end: ${tasks[0].key}`);
      const task = pick(tasks);
      if (task.kind === 'list') {
        const store = task.store as 'local' | 'usb' | 'drive';
        world.list(store, real[store].map((c) => ({ ...c, hash: store === 'drive' ? content.get(copyId(store, c.ref)) : undefined })));
      } else if (task.kind === 'hash') {
        world.do({ type: 'hashed', id: task.id, stamp: stampOf(world.state.copies.get(task.id)!), hash: content.get(task.id)! });
      } else if (task.kind === 'compare') {
        world.do({ type: 'compared', pair: task.pair, same: content.get(task.longer)!.startsWith(content.get(task.shorter)!) });
      } else if (task.kind === 'copy') {
        assert.ok(world.state.stores[task.to].known, 'copied into an unlisted store');
        const from = world.state.copies.get(task.id)!;
        const text = content.get(task.id)!;
        const to = task.to as 'local' | 'usb' | 'drive';
        if (task.replaces) {
          assert.notEqual(to, 'drive');
          assert.ok(text.startsWith(content.get(task.replaces)!) && text.length > content.get(task.replaces)!.length);
          real[to] = real[to].filter((c) => copyId(to, c.ref) !== task.replaces);
          content.delete(task.replaces);
          world.do({ type: 'copyGone', id: task.replaces });
        }
        const made = copy(to, text, { name: from.name, ref: `${to}/new${steps}/${from.name}` });
        real[to].push(made);
        content.set(copyId(to, made.ref), text);
        world.do({ type: 'copyAdded', copy: { ...made } }, { type: 'done', keys: [task.key] });
        if (from.store === 'usb') world.do({ type: 'dealt', copies: [[task.id, String(from.bytes)]] });
      } else assert.fail(task.kind);
    }
    const after = [...content.values()];
    for (const text of longestBefore) assert.ok(after.some((other) => other.startsWith(text)), 'lost a log');
  }
});

test('planning thousands of logs is quick', () => {
  const copies: Copy[] = [];
  for (let i = 0; i < 3000; i++) for (const store of ['local', 'usb', 'drive'] as const) copies.push(copy(store, 'abc', { name: `${i}.hoot`, ref: `${store}/${i}`, hash: `h${i}` }));
  const world = new World(copies);
  const start = performance.now();
  for (let i = 0; i < 10; i++) world.plan();
  const each = (performance.now() - start) / 10;
  assert.ok(each < 100, `${each} ms`);
  console.log(`9000 copies planned in ${each.toFixed(1)} ms`);
});
