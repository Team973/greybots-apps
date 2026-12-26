import { performance } from 'node:perf_hooks';
import { EventBuffer } from '@shared/performance';

// Electron can host Node without starting Node's own event loop. In that
// case both ELU counters stay at zero. Thread CPU is independently measured.
function threadCpuMs() {
  try {
    const usage = (process as NodeJS.Process & { threadCpuUsage?: () => NodeJS.CpuUsage }).threadCpuUsage?.();
    return usage && (usage.user + usage.system) / 1000;
  } catch {
    return undefined; // Unsupported platform.
  }
}

const period = 20;
export let recording: MainRecording | undefined;

export function startRecording(clock = () => performance.now()) {
  if (recording) throw Error('Already recording');
  recording = new MainRecording(clock);
  return recording;
}

class MainRecording {
  private buffer = new EventBuffer('main');
  private engines = new WeakMap<object, { scheduled?: number; pending: number; first: number }>();
  readonly origin: number;
  private timer: ReturnType<typeof setTimeout>;
  private utilization = performance.eventLoopUtilization();
  private cpu = threadCpuMs();
  private intervalStart = 0;
  private samples = 0;
  private worst = 0;
  private totals = {
    samples: 0, worstLate: 0, worstDeadline: 0, callbacks: 0, worstWait: 0, worstScheduledAt: 0,
    plans: 0, failures: 0, inline: 0, planning: 0, maxPending: 0, oldest: 0,
    unfinished: 0, batches: 0, worstBatch: 0, worstBatchAt: 0, worstBatchInline: 0
  };

  constructor(private clock: () => number) {
    this.origin = clock();
    this.timer = this.arm(0);
  }

  now() { return this.clock() - this.origin; }

  private arm(start: number) {
    const deadline = start + period;
    return setTimeout(() => {
      if (recording !== this) return;
      const at = this.now();
      const late = Math.max(0, at - deadline);
      this.samples++;
      this.worst = Math.max(this.worst, late);
      this.totals.samples++;
      if (late > this.totals.worstLate) {
        this.totals.worstLate = late;
        this.totals.worstDeadline = deadline;
      }
      if (late > 50) this.buffer.append(at, { kind: 'probe', deadline, late });
      if (at - this.intervalStart >= 1000) this.interval(at, false);
      this.timer = this.arm(at);
    }, period).unref();
  }

  private interval(at: number, partial: boolean) {
    const current = performance.eventLoopUtilization();
    const active = current.active - this.utilization.active;
    const idle = current.idle - this.utilization.idle;
    const cpu = threadCpuMs();
    const duration = at - this.intervalStart;
    if (duration > 0 && active >= 0 && idle >= 0 && active + idle > 0) {
      this.buffer.append(at, { kind: 'loopUsage', duration, active, idle });
    }
    if (duration > 0 && cpu !== undefined && this.cpu !== undefined && cpu >= this.cpu) {
      this.buffer.append(at, { kind: 'threadCpu', duration, cpuMs: cpu - this.cpu });
    }
    this.cpu = cpu;
    this.buffer.append(at, {
      kind: 'interval', duration, samples: this.samples,
      worst: this.worst, partial: Number(partial)
    });
    this.intervalStart = at;
    this.utilization = current;
    this.worst = this.samples = 0;
  }

  private state(engine: object) {
    let state = this.engines.get(engine);
    if (!state) {
      state = { pending: 0, first: 0 };
      this.engines.set(engine, state);
    }
    return state;
  }

  dispatch(engine: object, count: number) {
    const state = this.state(engine);
    if (!state.pending) state.first = this.now();
    state.pending += count;
  }

  schedule(engine: object) { this.state(engine).scheduled = this.now(); }

  run(engine: object) {
    const state = this.state(engine);
    if (state.scheduled === undefined) return;
    const at = this.now();
    const wait = at - state.scheduled;
    this.totals.callbacks++;
    if (wait > this.totals.worstWait) {
      this.totals.worstWait = wait;
      this.totals.worstScheduledAt = state.scheduled;
    }
    this.buffer.append(at, { kind: 'scheduled', wait });
    state.scheduled = undefined;
  }

  plan(engine: object, inline: boolean) {
    const start = this.now();
    const state = this.state(engine);
    const pending = state.pending;
    const oldest = pending ? start - state.first : 0;
    state.pending = 0;
    return (tasks: number, held: number, failed: boolean) => {
      const at = this.now();
      const duration = at - start;
      const totals = this.totals;
      totals.plans++;
      totals.inline += Number(inline);
      totals.planning += duration;
      totals.failures += Number(failed);
      totals.maxPending = Math.max(totals.maxPending, pending);
      totals.oldest = Math.max(totals.oldest, oldest);
      this.buffer.append(at, { kind: 'plan', duration, inline: Number(inline), pending, oldest, tasks, held, failed: Number(failed) });
    };
  }

  batch(count: number) {
    const start = this.now();
    const { inline, planning } = this.totals;
    return (claimed: number) => {
      const at = this.now();
      const duration = at - start;
      const passes = this.totals.inline - inline;
      this.totals.batches++;
      if (duration > this.totals.worstBatch) {
        this.totals.worstBatch = duration;
        this.totals.worstBatchAt = start;
        this.totals.worstBatchInline = passes;
      }
      this.buffer.append(at, { kind: 'usbClaim', duration, count, claimed, inline: passes, planning: this.totals.planning - planning });
    };
  }

  usb(kind: 'usbDiscovery' | 'usbDirectory' | 'usbMetadata' | 'usbScan' | 'usbApply' | 'usbGroup' | 'usbImport') {
    const start = this.now();
    this.totals.unfinished++;
    return (count: number, failed = false) => {
      this.totals.unfinished--;
      if (recording !== this) return;
      const at = this.now();
      this.buffer.append(at, { kind, duration: at - start, count, failed: Number(failed) });
    };
  }

  snapshot(count: number) {
    this.buffer.append(this.now(), { kind: 'snapshot', count });
  }

  suspend() { this.buffer.append(this.now(), { kind: 'suspend' }); }

  ipc(channel: number) {
    const start = this.now();
    this.totals.unfinished++;
    return (failed: boolean) => {
      this.totals.unfinished--;
      if (recording !== this) return;
      const at = this.now();
      this.buffer.append(at, { kind: 'ipc', channel, duration: at - start, failed: Number(failed) });
    };
  }

  stop() {
    if (recording !== this) throw Error('Recording already stopped');
    recording = undefined;
    clearTimeout(this.timer);
    const duration = this.now();
    this.interval(duration, true);
    const result = this.buffer.drain();
    return { schema: 2, duration, totals: { ...this.totals }, ...result };
  }
}
