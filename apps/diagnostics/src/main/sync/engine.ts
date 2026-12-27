// Keeps the sync state (state.ts), plans after every change to it
// (planner.ts), and has the planned work done: a queue for each device, so a
// slow stick doesn't hold up Drive or the robot.
//
// Services report what's happened with dispatch(), and register the workers
// that do each kind of task. They never start work for one another.

import type { Source } from '@shared/log-library';
import { recording } from '../performance/recorder';
import { plan, type CopyTask, type Lane, type Plan, type Task } from './planner';
import { apply, initialState, type CopyId, type SyncEvent, type SyncState } from './state';

export interface Work {
  signal: AbortSignal;
  // Just before starting on each of several tasks: whether it's still
  // wanted, since much can have changed since it was planned.
  claim(task: Task): boolean;
  // Something that should go first has come up: finish what's under way.
  yields(): boolean;
}
// Resolves when done. One that throws is tried again later; a worker that
// knows better dispatches `failed` itself.
export type Worker = (tasks: Task[], work: Work) => Promise<void>;

// Which worker does a task: 'hash', 'list|usb', 'copy|local→drive'...
export const workOf = (task: Task) =>
  task.kind === 'list' ? `list|${task.store}` : task.kind === 'copy' ? `copy|${task.from}→${task.to}` : task.kind;

const isCopy = (task: Task): task is CopyTask => task.kind === 'copy';

interface Running {
  tasks: Task[];
  controller: AbortController;
  // The stores' generations when it started: gone since, it's stopped.
  generations: Partial<Record<Source, number>>;
}

export type RequestResult = Plan['requests'] extends Map<number, infer R> ? R & { cancelled: boolean } : never;

// The same task, done over and over, isn't getting anywhere: it waits, as if
// it had failed, rather than spinning.
const repeats = { copy: { times: 5, withinMs: 600_000 }, other: { times: 50, withinMs: 10_000 } };

export class SyncEngine {
  readonly state: SyncState;
  current: Plan;
  private workers = new Map<string, Worker>();
  private lanes = new Map<Lane, Running>();
  private stale = false;
  private scheduled = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private listeners: ((events: SyncEvent[]) => void)[] = [];
  private changes: SyncEvent[] = [];
  private waits: { until: () => boolean; resolve: () => void }[] = [];
  private requests = new Map<number, (result: RequestResult) => void>();
  private nextRequest = 1;
  private recent = new Map<string, number[]>();

  constructor(private now: () => number = () => Date.now()) {
    this.state = initialState(now());
    this.current = plan(this.state, now());
  }

  register(workers: Record<string, Worker>) {
    for (const [name, worker] of Object.entries(workers)) this.workers.set(name, worker);
    this.schedule();
  }

  // Told after each new plan, with what's changed since the last.
  onPlan(listener: (events: SyncEvent[]) => void) {
    this.listeners.push(listener);
  }

  dispatch(...events: SyncEvent[]) {
    recording?.dispatch(this, events.length);
    for (const event of events) apply(this.state, event);
    this.changes.push(...events);
    this.stale = true;
    this.schedule();
  }

  // Resolves once every one of these copies is there, or can't be.
  request(from: Source, to: Source, copies: CopyId[]): { id: number; done: Promise<RequestResult> } {
    const id = this.nextRequest++;
    const done = new Promise<RequestResult>((resolve) => this.requests.set(id, resolve));
    this.dispatch({ type: 'requested', request: { id, from, to, copies, at: this.now() } });
    return { id, done };
  }

  cancelRequests(matching: (from: Source, to: Source) => boolean) {
    for (const request of [...this.state.requests]) {
      if (!matching(request.from, request.to)) continue;
      const counts = this.current.requests.get(request.id) ?? { open: 0, present: 0, unavailable: 0, failed: 0 };
      this.dispatch({ type: 'requestOver', id: request.id });
      this.requests.get(request.id)?.({ ...counts, cancelled: true });
      this.requests.delete(request.id);
    }
  }

  // Resolves once `until` is true, looked at after each plan.
  until(until: () => boolean): Promise<void> {
    if (until()) return Promise.resolve();
    return new Promise((resolve) => this.waits.push({ until, resolve }));
  }

  // Nothing's being done, or is left to do for now.
  idle() {
    return !this.stale && !this.lanes.size && !this.current.tasks.length;
  }

  // What a lane's doing now.
  doing(lane: Lane): Task | undefined {
    return this.lanes.get(lane)?.tasks[0];
  }

  private schedule() {
    if (this.scheduled) return;
    this.scheduled = true;
    recording?.schedule(this);
    setImmediate(() => {
      recording?.run(this);
      this.scheduled = false;
      this.run();
    });
  }

  private replan(inline = true) {
    this.stale = false;
    const finish = recording?.plan(this, inline);
    try {
      this.current = plan(this.state, this.now());
    } catch (error) {
      finish?.(0, 0, true);
      throw error;
    }
    finish?.(this.current.tasks.length, this.current.held.length, false);
  }

  private run() {
    this.replan(false);
    for (const running of this.lanes.values()) if (!this.stillWanted(running)) running.controller.abort();
    this.endRequests();

    for (const task of this.current.tasks) {
      if (this.lanes.has(task.lane) || !this.workers.has(workOf(task))) continue;
      this.start(task);
    }

    clearTimeout(this.timer);
    if (this.current.wakeAt !== null) {
      this.timer = setTimeout(() => this.schedule(), Math.min(Math.max(this.current.wakeAt - this.now(), 0) + 5, 2 ** 31 - 1));
      this.timer.unref?.();
    }
    const changes = this.changes;
    this.changes = [];
    for (const listener of this.listeners) listener(changes);
    this.waits = this.waits.filter((wait) => {
      if (!wait.until()) return true;
      wait.resolve();
      return false;
    });
  }

  private endRequests() {
    for (const [id, counts] of this.current.requests) {
      if (counts.open || [...this.lanes.values()].some((r) => isCopy(r.tasks[0]) && r.tasks[0].request === id)) continue;
      this.dispatch({ type: 'requestOver', id });
      this.requests.get(id)?.({ ...counts, cancelled: false });
      this.requests.delete(id);
    }
  }

  private start(first: Task) {
    // Copies going the same way go together: one session, one progress.
    const alike = (task: Task) => isCopy(first) && isCopy(task) && workOf(task) === workOf(first) && task.request === first.request;
    const tasks = isCopy(first) ? this.current.tasks.filter(alike) : [first];
    const stores: Source[] = first.kind === 'copy' ? [first.from, first.to] : first.kind === 'list' ? [first.store] : [];
    const running: Running = {
      tasks,
      controller: new AbortController(),
      generations: Object.fromEntries(stores.map((store) => [store, this.state.stores[store].generation]))
    };
    const { signal } = running.controller;
    const claimed = new Set<string>();
    const over = new Set<string>();
    const claim = (task: Task) => {
      if (signal.aborted) return false;
      if (this.stale) this.replan();
      if (!this.current.tasks.some((planned) => planned.key === task.key)) return false;
      claimed.add(task.key);
      this.dispatch({ type: 'started', keys: [task.key] });
      return true;
    };
    const mine = new Set(tasks.map((task) => task.key));
    // Selected logs, and any newer than what's left here, go first.
    const yields = () => {
      if (this.stale) this.replan();
      const next = this.current.tasks.find((task) => isCopy(task) && task.lane === first.lane);
      return !!next && !mine.has(next.key);
    };
    this.lanes.set(first.lane, running);
    if (!isCopy(first)) claim(first);

    const work = this.workers.get(workOf(first))!;
    void (async () => {
      const events: SyncEvent[] = [];
      try {
        await work(tasks, { signal, claim, yields });
      } catch (error) {
        if (!signal.aborted) {
          const message = (error as Error).message;
          for (const key of claimed.size ? claimed : mine) {
            over.add(key);
            events.push({ type: 'failed', key, message, retry: 'later', at: this.now() });
          }
        }
      }
      const now = this.now();
      const limit = isCopy(first) ? repeats.copy : repeats.other;
      for (const key of claimed) {
        if (over.has(key)) continue;
        const times = [...(this.recent.get(key) ?? []).filter((at) => now - at < limit.withinMs), now];
        this.recent.set(key, times);
        if (times.length < limit.times) {
          // A worker that said it failed has already said it's over.
          if (this.state.running.has(key)) events.push({ type: 'done', keys: [key] });
          continue;
        }
        console.error(`Sync: ${first.kind} keeps being needed again.`);
        events.push({ type: 'failed', key, message: 'It keeps being needed again.', retry: 'later', at: now });
      }
      if (this.recent.size > 5000) this.recent.clear();
      this.lanes.delete(first.lane);
      this.dispatch(...events);
    })();
  }

  // Whether what a lane's doing is still to be done: its store is the one it
  // started with, and its direction hasn't been switched off.
  private stillWanted({ tasks: [first], generations }: Running) {
    for (const [store, generation] of Object.entries(generations)) {
      if (this.state.stores[store as Source].generation !== generation) return false;
    }
    if (!isCopy(first)) return true;
    if (first.request !== undefined) return this.state.requests.some((request) => request.id === first.request);
    const { wanted } = this.state;
    if (first.to === 'local') return first.from === 'usb' ? wanted.usbPull : wanted.drivePull;
    return first.to === 'usb' ? wanted.usbPush : wanted.drivePush;
  }
}

// The app's.
export const sync = new SyncEngine();
export const dispatch = (...events: SyncEvent[]) => sync.dispatch(...events);
