import { ipcChannels } from '@shared/ipc';
import type { Calibration, Distribution, RecordedEvent, RendererEnd, Report } from '@shared/performance';
import type { startRecording } from './recorder';

export interface Capture {
  recordingId: string;
  build: string;
  platform: string;
  electron: string;
  main: ReturnType<ReturnType<typeof startRecording>['stop']>;
  renderer: RecordedEvent[];
  end?: RendererEnd;
  start?: Calibration;
  stop?: Calibration;
  interrupted: boolean;
}

const ofKind = <K extends RecordedEvent['kind']>(kind: K) =>
  (event: RecordedEvent): event is Extract<RecordedEvent, { kind: K }> => event.kind === kind;

type Span = { at: number; duration: number };
function distribution(spans: Span[]): Distribution {
  const samples = spans.length;
  if (!samples) return { samples };
  spans.sort((a, b) => a.duration - b.duration);
  const rank = (p: number) => spans[Math.ceil(samples * p) - 1].duration;
  const worst = spans[samples - 1];
  return { samples, median: rank(.5), p95: samples >= 20 ? rank(.95) : undefined, worst: worst.duration, worstAt: worst.at - worst.duration };
}

// A mark can follow the stall. Show concurrent evidence, without assigning cause.
function around(id: number, at: number, events: RecordedEvent[]): Report['marks'][number] {
  const mark: Report['marks'][number] = { id, at, inline: 0 };
  for (const event of events) {
    if (event.at < at - 5000) continue;
    const span = 'duration' in event ? event.duration : event.kind === 'scheduled' ? event.wait : event.kind === 'probe' ? event.late : 0;
    if (event.at - span > at + 5000) continue;
    switch (event.kind) {
      case 'probe': mark.late = Math.max(mark.late ?? 0, event.late); break;
      case 'scheduled': mark.wait = Math.max(mark.wait ?? 0, event.wait); break;
      case 'longTask': mark.longTask = Math.max(mark.longTask ?? 0, event.duration); break;
      case 'usbClaim': mark.batch = Math.max(mark.batch ?? 0, event.duration); break;
      case 'plan': mark.inline += event.inline; break;
    }
  }
  return mark;
}

export function analyze(input: Capture) {
  const { main, renderer, end, start, stop, interrupted, build, platform, electron, recordingId } = input;
  const offset = start?.offset ?? 0;
  const aligned = (at: number) => Math.max(0, at + offset);
  const events: RecordedEvent[] = [...main.events, ...renderer.map(e => ({ ...e, raw: e.at, at: aligned(e.at) }))].sort((a,b) => a.at - b.at);
  const loop = main.events.filter(ofKind('loopUsage'));
  const active = loop.reduce((sum, e) => sum + e.active, 0);
  const loopTime = active + loop.reduce((sum, e) => sum + e.idle, 0);
  const cpu = main.events.filter(ofKind('threadCpu'));
  const cpuTime = cpu.reduce((sum, e) => sum + e.duration, 0);
  const suspended = main.events.some(e => e.kind === 'suspend');
  const drift = start && stop ? Math.abs(stop.offset - start.offset) : undefined;
  const mainFrom = main.evicted ? main.first ?? main.duration : 0;
  const from = renderer.length && (end?.evicted || interrupted) ? aligned(Math.min(...renderer.map(e => e.at))) : aligned(0);
  const to = end && !interrupted ? aligned(end.duration) : renderer.length ? aligned(Math.max(...renderer.map(e => e.at))) : undefined;
  const left = Math.max(mainFrom, from), right = Math.min(main.duration, to ?? 0);
  const inventory = events.filter(ofKind('inventory'));
  const counts = [...inventory.filter(e => e.stage === 0).map(e => e.count), ...main.events.filter(ofKind('snapshot')).map(e => e.count)];
  const ipc = main.events.filter(ofKind('ipc'));
  const slowest = ipc.reduce<typeof ipc[number] | undefined>((a,b) => !a || a.duration < b.duration ? b : a, undefined);
  const marks = (end?.marks ?? []).map(m => around(m.id, aligned(m.at), events));
  const report: Report = {
    schema: 2, analyzer: 2, mode: 'standard', recordingId, build, platform, electron,
    duration: main.duration, main: main.totals, marks, marksLost: marks.length ? marks[0].id - 1 : 0,
    coverage: {
      main: { count: main.events.length, evicted: main.evicted, rejected: main.rejected, from: mainFrom, to: main.duration },
      renderer: { count: renderer.length, evicted: end?.evicted ?? 0, rejected: end?.rejected ?? 0, from, to },
      overlap: start && stop && !suspended && right > left ? [left, right] : null,
      interrupted, longTasks: end?.longTasks ?? false, start, stop, drift, suspended
    },
    utilization: loopTime ? active / loopTime : undefined,
    mainThreadCpu: cpuTime ? cpu.reduce((sum, e) => sum + e.cpuMs, 0) / cpuTime : undefined,
    snapshots: main.events.filter(ofKind('snapshot')).length,
    logs: counts.length ? [Math.min(...counts), Math.max(...counts)] : undefined,
    sameInventory: inventory.filter(e => e.stage === 0 && e.same).length,
    ipcErrors: ipc.filter(e => e.failed).length, slowestChannel: slowest && ipcChannels[slowest.channel],
    timings: {
      ipc: distribution(ipc), longTask: distribution(events.filter(ofKind('longTask'))),
      sort: distribution(inventory.filter(e => e.stage === 0)), filter: distribution(inventory.filter(e => e.stage === 1)),
      group: distribution(inventory.filter(e => e.stage === 2)),
      usbDiscovery: distribution(main.events.filter(ofKind('usbDiscovery'))),
      usbDirectory: distribution(main.events.filter(ofKind('usbDirectory'))),
      usbMetadata: distribution(main.events.filter(ofKind('usbMetadata'))),
      usbScan: distribution(main.events.filter(ofKind('usbScan'))),
      usbApply: distribution(main.events.filter(ofKind('usbApply'))),
      usbGroup: distribution(main.events.filter(ofKind('usbGroup'))),
      usbClaim: distribution(main.events.filter(ofKind('usbClaim'))),
      usbImport: distribution(main.events.filter(ofKind('usbImport')))
    },
    unavailable: ['Confirmed UI feedback', 'Robot performance', 'Transfer queue waits',
      ...(!loopTime ? ['Main event-loop utilization'] : []),
      ...(!cpuTime ? ['Main-thread CPU'] : []),
      ...(!end?.longTasks ? ['Renderer long tasks'] : []),
      ...(!start || !stop || suspended || (drift ?? 0) > start.uncertainty + stop.uncertainty + 1 ? ['Reliable cross-process ordering'] : [])]
  };
  return { report, events };
}
export type Recording = ReturnType<typeof analyze>;
