// Numeric fields and literal kinds only. No keys, paths or error messages.
const fields = {
  mark: ['id'],
  inventory: ['stage', 'duration', 'count', 'same'],
  longTask: ['duration'],
  ipc: ['channel', 'duration', 'failed'],
  snapshot: ['count'],
  suspend: [],
  plan: ['duration', 'inline', 'pending', 'oldest', 'tasks', 'held', 'failed'],
  scheduled: ['wait'],
  probe: ['deadline', 'late'],
  interval: ['duration', 'samples', 'worst', 'partial'],
  loopUsage: ['duration', 'active', 'idle'],
  threadCpu: ['duration', 'cpuMs'],
  usbDiscovery: ['duration', 'count', 'failed'],
  usbDirectory: ['duration', 'count', 'failed'],
  usbMetadata: ['duration', 'count', 'failed'],
  usbScan: ['duration', 'count', 'failed'],
  usbApply: ['duration', 'count'],
  usbGroup: ['duration', 'count'],
  usbClaim: ['duration', 'count', 'claimed', 'inline', 'planning'],
  usbImport: ['duration', 'count', 'failed']
} as const;

type Kind = keyof typeof fields;
export type Observation = {
  [K in Kind]: { kind: K } & Record<(typeof fields)[K][number], number>
}[Kind];
export type RecordedEvent = Observation & { source: 'main' | 'renderer'; seq: number; at: number };

const valid = (value: unknown): value is number => typeof value === 'number' && value >= 0 && value <= Number.MAX_SAFE_INTEGER;

// One per source, allocated only during capture. Keep encoded records so
// byte accounting is exact (the schema is ASCII) and callers can't mutate them.
export class EventBuffer {
  private entries = new Map<number, string>();
  private bytes = 0;
  private sequence = 0;
  private evicted = 0;
  private rejected = 0;

  constructor(private source: RecordedEvent['source'], private capacity = 50_000, private budget = 16 * 1024 * 1024) {}

  append(at: number, observation: Observation) {
    const { kind } = observation;
    if (!valid(at) || typeof kind !== 'string' || !Object.prototype.hasOwnProperty.call(fields, kind)) {
      this.rejected++;
      return;
    }
    const values = fields[kind];
    const record: Record<string, number | string> = { source: this.source, seq: this.sequence + 1, at, kind };
    for (const field of values) {
      const value = (observation as unknown as Record<string, unknown>)[field];
      if (!valid(value)) {
        this.rejected++;
        return;
      }
      record[field] = value;
    }
    const encoded = JSON.stringify(record);
    if (encoded.length > this.budget || this.capacity < 1) {
      this.rejected++;
      return;
    }
    while (this.entries.size >= this.capacity || this.bytes + encoded.length > this.budget) {
      const first = ++this.evicted;
      this.bytes -= this.entries.get(first)!.length;
      this.entries.delete(first);
    }
    this.entries.set(++this.sequence, encoded);
    this.bytes += encoded.length;
  }

  get size() { return this.entries.size; }
  get losses() { return { evicted: this.evicted, rejected: this.rejected }; }

  // Terminal operation. Release encoded data even if an async span still holds this session.
  drain() {
    const events = Array.from(this.entries.values(), (entry): RecordedEvent => JSON.parse(entry));
    this.entries.clear();
    const result = { events, bytes: this.bytes, evicted: this.evicted, rejected: this.rejected, first: events[0]?.at, last: events[events.length - 1]?.at };
    this.bytes = this.sequence = this.evicted = this.rejected = 0;
    return result;
  }
}

export type Calibration = { offset: number; uncertainty: number };
export type Mark = { id: number; at: number };
export type Distribution = { samples: number; median?: number; p95?: number; worst?: number; worstAt?: number };
export interface Report {
  recordingId: string;
  schema: 2;
  analyzer: 2;
  build: string;
  electron: string;
  platform: string;
  mode: 'standard';
  duration: number;
  marks: (Mark & { late?: number; wait?: number; longTask?: number; batch?: number; inline: number })[];
  marksLost: number;
  coverage: {
    main: Coverage;
    renderer: Coverage;
    overlap: [number, number] | null;
    interrupted: boolean;
    longTasks: boolean;
    start?: Calibration;
    stop?: Calibration;
    drift?: number;
    suspended: boolean;
  };
  main: {
    samples: number; worstLate: number; worstDeadline: number; callbacks: number; worstWait: number; worstScheduledAt: number;
    plans: number; failures: number; inline: number; planning: number; maxPending: number; oldest: number;
    unfinished: number; batches: number; worstBatch: number; worstBatchAt: number; worstBatchInline: number;
  };
  // Fractions of observed time. CPU excludes waits that can occupy the loop.
  utilization?: number;
  mainThreadCpu?: number;
  snapshots: number;
  logs?: [number, number];
  sameInventory: number;
  ipcErrors: number;
  slowestChannel?: string;
  timings: Record<'ipc' | 'longTask' | 'sort' | 'filter' | 'group' | 'usbDiscovery' | 'usbDirectory' | 'usbMetadata' | 'usbScan' | 'usbApply' | 'usbGroup' | 'usbClaim' | 'usbImport', Distribution>;
  unavailable: string[];
}
export type Coverage = { count: number; evicted: number; rejected: number; from?: number; to?: number };
export type Review = { report?: Report; shared: boolean };
export type RendererEnd = {
  duration: number; count: number; evicted: number; rejected: number; marks: Mark[]; longTasks: boolean;
};
export interface RecorderBridge {
  read(): Promise<Review>;
  begin(previous: string): Promise<string>;
  probe(id: string): Promise<[number, number]>;
  ready(id: string, calibration: Calibration): Promise<void>;
  freeze(id: string, end: RendererEnd): Promise<void>;
  chunk(id: string, seq: number, data: string): Promise<number>;
  finish(id: string, calibration: Calibration): Promise<Review>;
  abort(id: string): Promise<Review>;
  discard(id: string): Promise<void>;
  share(id: string, on: boolean): Promise<void>;
  save(id: string): Promise<boolean>;
}

// Both timestamps on each side exclude time spent handling the probe.
export function calibration(samples: [number, number, number, number][]): Calibration {
  return samples.map(([sent, received, replied, returned]) => ({
    offset: (received - sent + replied - returned) / 2,
    uncertainty: Math.max(0, (returned - sent - (replied - received)) / 2)
  })).sort((a, b) => a.uncertainty - b.uncertainty)[0];
}
