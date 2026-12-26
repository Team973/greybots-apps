// Works out what there is to do from what's known (state.ts): what to list,
// hash, compare and copy, and why everything else is waiting. It does no I/O
// and doesn't look at the clock, so it can be run after every change, and
// tested with plain values.
//
// Nothing here starts anything (engine.ts does), and nothing's remembered
// from the last plan: a copy that didn't finish is still missing, so it's
// still in the next plan. Resuming needs no code of its own.

import type { Source } from '@shared/log-library';
import { isUnnamedLog, parseLogName } from '@shared/offload';
import { copyId, originOf, stampOf, storeKey, type Copy, type CopyId, type Failure, type SyncState } from './state';

export type HeldReason =
  | 'disconnected' // where it goes isn't here
  | 'checking' // not yet known whether it's needed
  | 'live' // the robot's still writing it
  | 'downloading' // a download from the robot is running
  | 'robot' // it mayn't be fetched now (message says why)
  | 'too old'
  | 'unnamed'
  | 'elsewhere' // it's coming from another store (message says which)
  | 'busy' // someone's copying to or from USB by hand
  | 'failed';

export interface Held {
  id: CopyId;
  to: Source;
  reason: HeldReason;
  message?: string;
  // It failed, but is tried again by itself.
  later?: boolean;
}

export type Lane = 'local' | 'usb' | 'drive' | 'robot';

export interface CopyTask {
  kind: 'copy';
  key: string;
  lane: Lane;
  from: Source;
  to: Source;
  id: CopyId;
  // The shorter version there, which this takes the place of.
  replaces?: CopyId;
  // Someone selected it.
  request?: number;
}
export type Task =
  | CopyTask
  | { kind: 'list'; key: string; lane: Lane; store: Source }
  | { kind: 'hash'; key: string; lane: Lane; id: CopyId }
  | { kind: 'compare'; key: string; lane: Lane; pair: string; shorter: CopyId; longer: CopyId }
  // From the robot, in one session: everything new, or these paths.
  | { kind: 'fetch'; key: string; lane: 'robot'; only: string[] | null }
  // Whether logs may be fetched from the robot now.
  | { kind: 'ask'; key: string; lane: 'robot' }
  // The robot's been gone a while: what it was writing is as good as finished.
  | { kind: 'settle'; key: string; lane: 'local' };

export interface Plan {
  // In the order each lane should take them.
  tasks: Task[];
  held: Held[];
  // Every copy that's to be made, those being made now included.
  pending: { id: CopyId; to: Source }[];
  // Copies still to be read, to tell whether they're the same as others.
  hashing: Set<CopyId>;
  // When this could change with nothing else happening.
  wakeAt: number | null;
  // How each request stands: over once none of its copies are open.
  requests: Map<number, { open: number; present: number; unavailable: number; failed: number }>;
  // Logs on USB found to be here already, however they came: remembered, so
  // one deleted here later isn't brought back from that stick.
  arrived: CopyId[];
}

// How often a store's listed again while there's a use for it. This computer
// and USB say when they've changed: here, that catches files added by hand.
export const listEveryMs: Record<Source, number> = { local: 600_000, usb: Infinity, drive: 120_000, robot: 60_000 };
export const goneMs = 60_000;
// An answer on whether the robot's logs may be fetched is good for this long.
export const mayFetchMs = 15_000;
export const refusedMs = 60_000;
export const retryAfterMs = (count: number) => Math.min(30_000 * 2 ** (count - 1), 600_000);

export const plainName = (name: string) => name.replace(/^(Copy of )+/i, '').toLowerCase();
export const pairKey = (shorter: string, longer: string) => `${shorter}|${longer}`;
const dayMs = 24 * 60 * 60 * 1000;
const earliestBelievableTime = Date.UTC(2020, 0, 1);

const laneOf: Record<Source, Lane> = { local: 'local', usb: 'usb', drive: 'drive', robot: 'robot' };

export function plan(state: SyncState, now: number): Plan {
  const { wanted, stores, copies, robot } = state;
  const tasks = new Map<string, Task>();
  const held: Held[] = [];
  const pending: Plan['pending'] = [];
  let wakeAt = Infinity;
  const wake = (at: number) => {
    if (at > now) wakeAt = Math.min(wakeAt, at);
  };
  const add = (task: Task) => {
    if (!state.running.has(task.key) && !tasks.has(task.key)) tasks.set(task.key, task);
  };

  // Why this mustn't be tried now, having failed: undefined if it may be.
  const waiting = (key: string): Failure | undefined => {
    const failure = state.failures.get(key);
    if (!failure || failure.retry !== 'later') return failure;
    const again = failure.at + retryAfterMs(failure.count);
    if (now >= again) return undefined;
    wake(again);
    return failure;
  };

  // --- What's where ---

  const listNeeded: Record<Source, boolean> = {
    local: true,
    usb: true,
    drive: wanted.drivePull || wanted.drivePush,
    robot: (wanted.robotPull || robot.live.size > 0) && !robot.all && !robot.downloading
  };
  for (const store of ['local', 'usb', 'drive', 'robot'] as const) {
    const facts = stores[store];
    if (!facts.here || (store === 'robot' && robot.downloading)) continue;
    const asked = facts.due || state.requests.some((r) => r.from === store || r.to === store);
    const shown = wanted.shown && (store !== 'robot' || wanted.robot);
    const first = !facts.known && (listNeeded[store] || shown || asked) && !(store === 'robot' && robot.all);
    const again = facts.listedAt === null || !listNeeded[store] ? Infinity : facts.listedAt + listEveryMs[store];
    const failed = !!facts.error && (listNeeded[store] || shown);
    if (!first && !failed && !facts.due && !facts.stale && now < again) {
      if (again !== Infinity) wake(again);
      continue;
    }
    const key = `list|${store}`;
    if (!waiting(key)) add({ kind: 'list', key, lane: laneOf[store], store });
  }

  // Whether what's known of a store can be relied on. The table can still
  // show it.
  const sure = (store: Source) => {
    const facts = stores[store];
    return facts.here && facts.known && !facts.stale && !facts.error;
  };

  // --- Between this computer, USB and Drive: by what's in them ---

  const groups = new Map<string, Copy[]>();
  // The same log can be somewhere under another name: what each store has by
  // hash, by size, and by size of those with no hash yet. On USB, only the
  // chosen folder counts as there.
  const byHash = new Set<string>();
  const bySize = new Set<string>();
  const unhashed = new Map<string, Copy[]>();
  // What's here that's still being written, under any path.
  const liveHashes = new Set<string>();
  const newest = [...copies.values()].sort((a, b) => b.recorded.localeCompare(a.recorded));
  for (const copy of newest) {
    if (copy.store === 'robot' || !copy.bytes) continue;
    const name = plainName(copy.name);
    const group = groups.get(name);
    if (group) group.push(copy);
    else groups.set(name, [copy]);
    if (copy.store === 'local' && copy.hash && robot.live.has(copy.ref)) liveHashes.add(copy.hash);
    if (copy.store === 'usb' && !copy.inFolder) continue;
    const size = `${copy.store}|${copy.bytes}`;
    bySize.add(size);
    if (copy.hash) byHash.add(`${copy.store}|${copy.hash}`);
    else unhashed.set(size, [...(unhashed.get(size) ?? []), copy]);
  }
  const idOf = (copy: Copy) => copyId(copy.store, copy.ref);

  // Its hash, having it worked out if it isn't known: undefined until then,
  // null if it can't be (or it's on Drive, which should have said).
  const hashes: Task[] = [];
  const hashOf = (copy: Copy): string | null | undefined => {
    if (copy.hash) return copy.hash;
    if (copy.store === 'drive') return null;
    const key = `hash|${idOf(copy)}|${stampOf(copy)}`;
    if (waiting(key)) return null;
    hashes.push({ kind: 'hash', key, lane: laneOf[copy.store], id: idOf(copy) });
    return undefined;
  };
  // Whether `shorter` is the start of `longer`: undefined until it's known.
  // Two that can't be compared are taken to be separate logs, and compared
  // again later.
  const compares: Task[] = [];
  const isStart = (shorter: Copy, longer: Copy): boolean | undefined => {
    const [a, b] = [hashOf(shorter), hashOf(longer)];
    if (a === undefined || b === undefined) return undefined;
    if (a === null || b === null) return false;
    const pair = pairKey(a, b);
    const known = state.compared.get(pair);
    if (known !== undefined) return known;
    const key = `compare|${pair}`;
    if (waiting(key)) return false;
    const lane = shorter.store === 'usb' || longer.store === 'usb' ? 'usb' : 'local';
    compares.push({ kind: 'compare', key, lane, pair, shorter: idOf(shorter), longer: idOf(longer) });
    return undefined;
  };

  type Verdict = { state: 'copy'; replaces?: CopyId } | { state: 'here'; there?: boolean } | { state: 'held'; reason: HeldReason; message?: string; later?: boolean };
  const nothing: Verdict = { state: 'here' };
  const isThere: Verdict = { state: 'here', there: true };
  const hold = (reason: HeldReason, message?: string, later?: boolean): Verdict => ({ state: 'held', reason, message, later });

  // The table in docs/design.md: the first line that applies wins.
  function decide(copy: Copy, to: Source, group: Copy[], selected: number | null): Verdict {
    const from = copy.store;
    const id = idOf(copy);
    if (!stores[to].here || (to === 'usb' && !state.usbFolder)) return hold('disconnected');
    for (const store of [to, from]) if (stores[store].error && stores[store].here) return hold('failed', stores[store].error, true);
    if (!sure(to) || !sure(from)) return hold('checking');

    const there = group.filter((other) => other.store === to && (to !== 'usb' || other.inFolder));
    const size = `${to}|${copy.bytes}`;
    const beside = group.filter((other) => other.store === from && other !== copy);
    if (from === 'usb' && selected === null) {
      // Brought here before (or copied from here): not again, though it's
      // since been deleted, or while what's here is as long.
      const longest = Math.max(0, ...there.map((other) => other.bytes));
      if (state.dealt.get(id) === String(copy.bytes) && (longest === 0 || longest >= copy.bytes)) return nothing;
    }

    let unsure = false;
    let replaces: Copy | undefined;
    // One with no namesake, and unlike any there in size, can't be one that's
    // there, so a stick's new logs are brought in without reading them twice.
    const mine = from === 'usb' && !there.length && !beside.length && !bySize.has(size) ? null : hashOf(copy);
    if (mine === undefined) unsure = true;
    else if (mine === null && (to !== 'local' || from === 'drive')) {
      return hold('failed', from === 'drive' ? 'Google Drive has no checksum for it.' : "Couldn't be read.");
    }
    if (mine && byHash.has(`${to}|${mine}`)) return isThere;
    for (const other of unhashed.get(size) ?? []) if (hashOf(other) === undefined) unsure = true;
    for (const other of there) {
      if (other.bytes === copy.bytes) continue;
      if (other.bytes > copy.bytes) {
        const same = isStart(copy, other);
        if (same) return isThere;
        if (same === undefined) unsure = true;
      } else if (to !== 'drive') {
        const same = isStart(other, copy);
        if (same === undefined) unsure = true;
        if (same && (!replaces || other.bytes > replaces.bytes)) replaces = other;
      }
    }
    for (const other of beside) {
      if (other.bytes <= copy.bytes) continue;
      const same = isStart(copy, other);
      if (same) return nothing;
      if (same === undefined) unsure = true;
    }
    if (from === 'local' && selected === null) {
      if (robot.downloading) return hold('downloading');
      // Or the same bytes under another path are.
      if (robot.live.has(copy.ref) || (copy.hash && liveHashes.has(copy.hash))) return hold('live');
    }
    if (unsure) return hold('checking');
    if ((to === 'usb' || from === 'usb') && state.exporting) return hold('busy');
    if (from === 'usb' && state.importing) return hold('busy');

    // Failed: when it was selected since, that's asking for it again.
    const store = from === 'local' ? to : from;
    for (const key of [copyKey(copy, to), storeKey(store)]) {
      const failure = selected !== null ? state.failures.get(key) : waiting(key);
      if (failure && (selected === null || failure.at >= selected)) return hold('failed', failure.message, failure.retry !== 'file');
    }
    return { state: 'copy', replaces: replaces && idOf(replaces) };
  }

  // USB first: it's quicker, so Drive is left with what only it has.
  const routes: [Source, Source, boolean][] = [
    ['usb', 'local', wanted.usbPull],
    ['drive', 'local', wanted.drivePull],
    ['local', 'usb', wanted.usbPush],
    ['local', 'drive', wanted.drivePush]
  ];
  // Where each log that's coming here comes from, by name: only one place at
  // a time. If that doesn't work out, the next plan has it come from another.
  const coming = new Map<string, Source>();
  for (const copy of newest) if (copy.store !== 'local' && state.running.has(copyKey(copy, 'local'))) coming.set(plainName(copy.name), copy.store);
  const route = (copy: Copy, to: Source, at: number | null): Verdict => {
    const name = plainName(copy.name);
    const verdict = decide(copy, to, groups.get(name) ?? [], at);
    if (to !== 'local' || verdict.state !== 'copy') return verdict;
    const from = coming.get(name) ?? copy.store;
    if (from !== copy.store) return hold('elsewhere', from === 'usb' ? 'USB' : 'Google Drive');
    coming.set(name, from);
    return verdict;
  };
  const selected: CopyTask[] = [];
  const automatic: CopyTask[] = [];
  const arrived: CopyId[] = [];
  const requests: Plan['requests'] = new Map();
  for (const request of state.requests) {
    const counts = { open: 0, present: 0, unavailable: 0, failed: 0 };
    requests.set(request.id, counts);
    const sourceGone = !stores[request.from].here;
    for (const id of request.copies) {
      const copy = copies.get(id);
      const verdict = copy ? route(copy, request.to, request.at) : null;
      if (!verdict || !copy) {
        if (!sourceGone && !sure(request.from) && !stores[request.from].error) counts.open += 1;
        else counts.unavailable += 1;
      } else if (verdict.state === 'here') counts.present += 1;
      else if (verdict.state === 'held' && (verdict.reason === 'disconnected' || verdict.reason === 'failed')) counts.failed += 1;
      else {
        counts.open += 1;
        if (verdict.state === 'copy') {
          pending.push({ id, to: request.to });
          selected.push(copyTask(copy, request.to, verdict.replaces, request.id));
        }
      }
    }
  }
  for (const [from, to, on] of routes) {
    if (!on || !stores[from].here) continue;
    for (const copy of newest) {
      if (copy.store !== from || !copy.bytes) continue;
      const verdict = route(copy, to, null);
      if (verdict.state === 'here' && verdict.there && from === 'usb' && state.dealt.get(idOf(copy)) !== String(copy.bytes)) arrived.push(idOf(copy));
      if (verdict.state === 'copy') {
        pending.push({ id: idOf(copy), to });
        automatic.push(copyTask(copy, to, verdict.replaces));
      } else if (verdict.state === 'held') held.push({ id: idOf(copy), to, reason: verdict.reason, message: verdict.message, later: verdict.later });
    }
  }
  function copyTask(copy: Copy, to: Source, replaces?: CopyId, request?: number): CopyTask {
    const from = copy.store;
    return { kind: 'copy', key: copyKey(copy, to), lane: laneOf[from === 'local' ? to : from], from, to, id: idOf(copy), replaces, request };
  }

  // --- From the robot: by where they were on it ---

  const fetches: Task[] = [];
  if (stores.robot.here && !robot.downloading) {
    const blocked = waiting(storeKey('robot'));
    if (robot.all) {
      if (wanted.robotPull && !blocked) fetches.push({ kind: 'fetch', key: 'fetch', lane: 'robot', only: null });
    } else if (wanted.robotPull && sure('robot') && stores.local.here) {
      const here = new Set<string>();
      for (const copy of newest) if (copy.store === 'local') for (const origin of copy.origins ?? []) here.add(origin);
      const only: Copy[] = [];
      for (const copy of newest) {
        if (copy.store !== 'robot') continue;
        const id = idOf(copy);
        const no = (reason: HeldReason, message?: string, later?: boolean) => { held.push({ id, to: 'local', reason, message, later }); };
        if (!sure('local')) no('checking');
        else if (here.has(originOf(copy.ref, copy.bytes, copy.modified))) continue;
        else if (robot.writing.has(copy.ref)) no('live');
        else if (isUnnamedLog(copy.name)) no('unnamed');
        else if (wanted.offloadDays > 0 && recordedAt(copy, now) < now - wanted.offloadDays * dayMs) no('too old');
        else if (state.dealt.get(id) === stampOf(copy)) continue;
        else if (blocked) no('failed', blocked.message, true);
        else only.push(copy);
      }
      if (only.length) {
        const until = robot.refusal === null ? 0 : robot.askedAt + (robot.refusal ? refusedMs : mayFetchMs);
        if (now >= until) fetches.push({ kind: 'ask', key: 'ask', lane: 'robot' });
        else if (robot.refusal) wake(until);
        if (robot.refusal === '' && now < until) {
          fetches.push({ kind: 'fetch', key: 'fetch', lane: 'robot', only: only.map((copy) => copy.ref) });
          for (const copy of only) pending.push({ id: idOf(copy), to: 'local' });
        } else for (const copy of only) held.push({ id: idOf(copy), to: 'local', reason: robot.refusal ? 'robot' : 'checking', message: robot.refusal || undefined });
      }
    }
  }
  if (robot.goneSince !== null && robot.live.size && !robot.downloading) {
    if (now >= robot.goneSince + goneMs) fetches.push({ kind: 'settle', key: 'settle', lane: 'local' });
    else wake(robot.goneSince + goneMs);
  }

  // For the table: every log's hash, and which are versions of one another.
  if (wanted.shown) {
    for (const group of groups.values()) {
      const lengths = group.filter((copy) => stores[copy.store].known).sort((a, b) => b.bytes - a.bytes);
      for (const [i, shorter] of lengths.entries()) {
        hashOf(shorter);
        for (const longer of lengths.slice(0, i)) {
          if (longer.bytes > shorter.bytes && isStart(shorter, longer)) break;
        }
      }
    }
  }

  for (const list of [selected, fetches, automatic, compares, hashes]) list.forEach(add);
  return { tasks: [...tasks.values()], held, pending, hashing: new Set(hashes.flatMap((task) => (task.kind === 'hash' ? [task.id] : []))), wakeAt: wakeAt === Infinity ? null : wakeAt, requests, arrived };
}

const copyKey = (copy: Copy, to: Source) => `copy|${copy.store}→${to}|${copy.hash ?? `${copy.ref}|${stampOf(copy)}`}`;

// As a download goes by (offload.ts): the time in its name, or the robot's
// if its clock was set.
function recordedAt(copy: Copy, now: number): number {
  const named = parseLogName(copy.name).recorded;
  if (named) return named.getTime();
  const modified = Date.parse(copy.modified);
  return modified >= earliestBelievableTime ? modified : now;
}
