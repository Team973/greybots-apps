import { ref, shallowRef } from 'vue';
import { calibration, EventBuffer, type Mark, type Review } from '@shared/performance';

export const review = shallowRef<Review>({ shared: false });
export const active = ref(false);
export const busy = ref(false);
export const problem = ref('');
export const marked = ref(0);
export const saved = ref(false);

class RendererCapture {
  buffer = new EventBuffer('renderer');
  marks: Mark[] = [];
  observer?: PerformanceObserver;
  previous?: object;
  origin = performance.now();

  constructor(readonly id: string) {}

  observe() {
    if (PerformanceObserver.supportedEntryTypes.includes('longtask')) {
      this.observer = new PerformanceObserver(list => this.tasks(list.getEntries()));
      this.observer.observe({ type: 'longtask' });
    }
    window.addEventListener('keydown', shortcut);
  }

  tasks(entries: PerformanceEntry[]) {
    for (const e of entries) {
      if (e.startTime < this.origin) continue;
      this.buffer.append(e.startTime + e.duration - this.origin, { kind: 'longTask', duration: e.duration });
    }
  }

  close() {
    window.removeEventListener('keydown', shortcut);
    if (this.observer) {
      this.tasks(this.observer.takeRecords());
      this.observer.disconnect();
    }
  }

  inventory(stage: 0 | 1 | 2, input: readonly unknown[]) {
    const same = Number(this.previous === input);
    if (stage === 0) this.previous = input;
    const start = performance.now();
    return () => {
      const now = performance.now();
      this.buffer.append(now - this.origin, { kind: 'inventory', duration: now - start, stage, count: input.length, same });
    };
  }
}

export let capture: RendererCapture | undefined;

function shortcut(event: KeyboardEvent) {
  if (event.code !== 'F8' || event.repeat || event.defaultPrevented || event.isComposing ||
      event.altKey || event.ctrlKey || event.metaKey || event.shiftKey ||
      event.composedPath().some(el => el instanceof HTMLElement && (el.isContentEditable || el.matches('input,textarea,select')))) return;
  event.preventDefault();
  mark(event);
}

export function mark(event: Event) {
  if (!capture) return;
  const at = Math.max(0, event.timeStamp - capture.origin);
  const id = ++marked.value;
  capture.buffer.append(at, { kind: 'mark', id });
  capture.marks.push({ id, at });
  if (capture.marks.length > 100) capture.marks.shift();
}

async function calibrate(id: string) {
  const samples: [number, number, number, number][] = [];
  for (let i = 0; i < 5; i++) {
    const sent = performance.now();
    const [received, replied] = await window.recorder.probe(id);
    samples.push([sent, received, replied, performance.now()]);
  }
  return calibration(samples);
}

export async function run(action: () => Promise<void>) {
  if (busy.value) return;
  busy.value = true;
  problem.value = '';
  try {
    await action();
  } catch {
    problem.value = 'Could not complete the recording request. Reopen Settings to check its status.';
  } finally {
    busy.value = false;
  }
}

export async function refresh() {
  review.value = await window.recorder.read();
}

export async function start() {
  const previous = review.value.report?.recordingId ?? '';
  if (previous && !saved.value && !confirm('Replace the unsaved recording? This also ends MCP access.')) return;
  const id = await window.recorder.begin(previous);
  review.value = { shared: false };
  saved.value = false;
  marked.value = 0;
  const session = new RendererCapture(id);
  try {
    const clock = await calibrate(id);
    session.origin = performance.now();
    session.observe();
    await window.recorder.ready(id, { ...clock, offset: clock.offset + session.origin });
    capture = session;
    active.value = true;
  } catch (error) {
    session.close();
    await window.recorder.abort(id);
    throw error;
  }
}

export async function stop() {
  if (!capture) return;
  const session = capture;
  capture = undefined;
  active.value = false;
  const { id, origin, marks, observer } = session;
  session.close();
  const duration = performance.now() - origin;
  try {
    await window.recorder.freeze(id, { count: session.buffer.size, duration, ...session.buffer.losses, marks, longTasks: !!observer });
    const { events } = session.buffer.drain();
    const clock = await calibrate(id);
    // Numeric ASCII events. Send one bounded page at a time, even if main is busy.
    let sequence = 0;
    for (let i = 0; i < events.length;) {
      const page: string[] = [];
      let bytes = 2;
      while (i < events.length) {
        const next = JSON.stringify(events[i]);
        if (bytes + next.length + 1 > 65536) break;
        page.push(next);
        bytes += next.length + 1;
        i++;
      }
      const ack = await window.recorder.chunk(id, sequence, '[' + page.join(',') + ']');
      if (ack !== sequence++) throw Error('Unexpected page');
      await new Promise(resolve => setTimeout(resolve, 0));
    }
    review.value = await window.recorder.finish(id, { ...clock, offset: clock.offset + origin });
  } catch (error) {
    review.value = await window.recorder.abort(id);
    if (!review.value.report) throw error;
  }
}
