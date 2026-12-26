import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import * as z from 'zod/v4';
import type { Calibration, RecordedEvent, RendererEnd, Review } from '@shared/performance';
import type { Capture, Recording } from './analyze';
import { recording, startRecording } from './recorder';
import { shared, shareRecording } from './sharing';

const number = z.number().min(0).max(Number.MAX_SAFE_INTEGER);
const count = z.int().nonnegative();
const clock = z.strictObject({ offset: z.number().min(-Number.MAX_SAFE_INTEGER).max(Number.MAX_SAFE_INTEGER), uncertainty: number });
const mark = z.strictObject({ id: count.positive(), at: number });
const endSchema = z.strictObject({
  count: count.max(50000), duration: number, evicted: count, rejected: count, marks: z.array(mark).max(100), longTasks: z.boolean()
});
const base = { at: number, seq: count.positive(), source: z.literal('renderer') };
const chunk = z.array(z.discriminatedUnion('kind', [
  z.strictObject({ ...base, kind: z.literal('mark'), id: count.positive() }),
  z.strictObject({ ...base, kind: z.literal('inventory'), duration: number, count, stage: count.max(2), same: count.max(1) }),
  z.strictObject({ ...base, kind: z.literal('longTask'), duration: number })
])).min(1).max(1024);

function requireState(ok: unknown): asserts ok {
  if (!ok) throw Error('Invalid or expired recording request.');
}

export class Session {
  private id = '';
  private phase: 'idle' | 'starting' | 'recording' | 'stopping' | 'analyzing' | 'ready' = 'idle';
  private origin = 0;
  private startClock?: Calibration;
  private end?: RendererEnd;
  private main?: Capture['main'];
  private renderer: RecordedEvent[] = [];
  private bytes = 0;
  private sequence = 0;
  private result?: Recording;
  private pending?: Promise<void>;
  private inactivity?: NodeJS.Timeout;
  private overall?: NodeJS.Timeout;

  constructor(private metadata: Pick<Capture, 'build' | 'platform' | 'electron'>, private analyze: (capture: Capture) => Promise<Recording>) {}

  private check(id: string, phase: Session['phase']) {
    requireState(id === this.id && this.phase === phase);
  }

  private arm() {
    clearTimeout(this.inactivity);
    this.inactivity = setTimeout(() => this.interrupt(), 2000);
  }

  private reset() {
    clearTimeout(this.inactivity);
    clearTimeout(this.overall);
    shareRecording();
    this.phase = 'idle';
    this.id = '';
    this.renderer = [];
    this.bytes = this.sequence = 0;
    this.main = this.end = this.startClock = this.result = this.pending = undefined;
  }

  async read(): Promise<Review> {
    await this.pending;
    return { report: this.result?.report, shared: !!this.result && shared(this.result) };
  }

  begin(previous: string) {
    this.check(previous, previous ? 'ready' : 'idle');
    this.reset();
    this.phase = 'starting';
    this.id = randomUUID();
    this.arm();
    return this.id;
  }

  probe(id: string, received: number) {
    requireState(id === this.id && (this.phase === 'starting' || this.phase === 'stopping'));
    this.arm();
    return [received, performance.now()];
  }

  private relative(value: Calibration) {
    const { offset, uncertainty } = clock.parse(value);
    requireState(Math.abs(offset - this.origin) < 86400000);
    return { offset: offset - this.origin, uncertainty };
  }

  ready(id: string, value: Calibration) {
    this.check(id, 'starting');
    const capture = startRecording();
    this.origin = capture.origin;
    try {
      this.startClock = this.relative(value);
    } catch (error) {
      capture.stop();
      this.reset();
      throw error;
    }
    clearTimeout(this.inactivity);
    this.phase = 'recording';
  }

  freeze(id: string, value: RendererEnd) {
    this.check(id, 'recording');
    const end = endSchema.parse(value);
    requireState(end.marks.every((m,i) => m.at <= end.duration && (!i || m.id === end.marks[i - 1].id + 1)));
    this.main = recording!.stop();
    this.end = end;
    this.phase = 'stopping';
    this.overall = setTimeout(() => this.interrupt(), 30000);
    this.arm();
  }

  chunk(id: string, seq: number, data: string) {
    this.check(id, 'stopping');
    requireState(seq === this.sequence && typeof data === 'string' && data.length <= 65536);
    const bytes = Buffer.byteLength(data);
    requireState(bytes <= 65536 && this.bytes + bytes <= 16 * 1024 * 1024 + 100000);
    const events = chunk.parse(JSON.parse(data));
    const end = this.end!;
    requireState(this.renderer.length + events.length <= end.count);
    requireState(events.every((e,i) => e.seq === end.evicted + this.renderer.length + i + 1 && e.at <= end.duration));
    this.renderer.push(...events);
    this.bytes += bytes;
    this.arm();
    return this.sequence++;
  }

  private review(stop?: Calibration) {
    clearTimeout(this.inactivity);
    clearTimeout(this.overall);
    this.phase = 'analyzing';
    const id = this.id;
    const input: Capture = {
      ...this.metadata, recordingId: id, main: this.main!, renderer: this.renderer, end: this.end,
      start: this.startClock, stop, interrupted: !stop
    };
    this.main = undefined;
    this.renderer = [];
    this.pending = this.analyze(input).then(result => {
      if (this.id !== id) return;
      this.result = result;
      this.phase = 'ready';
    }).catch(() => {
      if (this.id === id) this.reset();
    });
  }

  async finish(id: string, value: Calibration) {
    this.check(id, 'stopping');
    requireState(this.renderer.length === this.end!.count);
    this.review(this.relative(value));
    const result = await this.read();
    requireState(result.report?.recordingId === id);
    return result;
  }

  interrupt() {
    if (this.phase === 'starting') this.reset();
    else if (this.phase === 'recording' || this.phase === 'stopping') {
      this.main ??= recording!.stop();
      this.review();
    }
  }

  abort(id: string) {
    requireState(id && id === this.id);
    this.interrupt();
    return this.read();
  }

  frozen(id: string) {
    this.check(id, 'ready');
    return this.result!;
  }

  share(id: string, on: boolean) {
    const data = this.frozen(id);
    requireState(typeof on === 'boolean');
    shareRecording(on ? data : undefined);
  }

  discard(id: string) {
    this.check(id, 'ready');
    this.reset();
  }

  quit() {
    recording?.stop();
    this.reset();
  }
}
