// Works out what the window should go to for something an assistant (or one
// of its links) wants shown.

import type { AppTarget, LogView, OpenRequest } from '@shared/mcp';
import { matchFit } from '@shared/events';
import type { SignalLogSummary } from '@shared/ipc';
import type { ViewBody } from '@shared/library';
import type { Settings } from '@shared/settings';
import { matchKey } from '@shared/signal-match';
import { loadReport } from '../reports';
import { openSignalLog, sessionEvents, signalLogs } from '../signals-service';

// Either side of a moment, when only that's asked for.
const aroundSeconds = 5;
export const maxCharted = 8;

export async function knownLog(settings: Settings, id: string) {
  const log = (await signalLogs(settings)).find((l) => l.id === id);
  if (!log) throw Error('There is no log with that id. Use list_logs to find it.');
  return log;
}

// The log's signals by the names asked for, which may be only the end of one.
export function signalsNamed(summary: SignalLogSummary, names: string[]) {
  const keys = summary.signals.map((s) => s.key);
  return names.map((name) => {
    const { key, ambiguous } = matchKey(name, keys);
    if (key) return summary.signals.find((s) => s.key === key)!;
    throw Error(ambiguous.length
      ? `"${name}" could be ${ambiguous.slice(0, 5).join(', ')}. Give the whole key.`
      : `This log has no signal "${name}". Use find_signals to find it.`);
  });
}

// An axis for each unit, left and right in turn; what isn't a number in lanes.
function chart(signals: ReturnType<typeof signalsNamed>): ViewBody {
  const units = [...new Set(signals.filter((s) => s.kind === 'number').map((s) => s.unit))];
  return {
    axes: units.map((_, i) => ({ id: `axis-${i + 1}`, side: i % 2 ? 'right' : 'left' })),
    traces: signals.map((s, color) => ({
      key: s.key, kind: s.kind, axis: s.kind === 'number' ? `axis-${units.indexOf(s.unit) + 1}` : 'lanes', band: 'top', color
    })),
    span: { type: 'all' },
    eventKinds: [],
    panels: []
  };
}

export async function logView(settings: Settings, target: Extract<AppTarget, { show: 'log' }>): Promise<LogView> {
  await knownLog(settings, target.log);
  const summary = await openSignalLog(settings, target.log);
  const signals = signalsNamed(summary, target.signals ?? []);
  const plain = signals.find((s) => s.kind === 'other');
  if (plain) throw Error(`"${plain.key}" can't be charted. Chart one of its fields.`);
  const from = summary.start ?? 0;
  const full: [number, number] = [from, from + summary.duration];
  const { time } = target;
  if (time !== undefined && (time < full[0] || time > full[1])) {
    throw Error(`That time isn't in the log, which runs from ${full[0].toFixed(1)} to ${full[1].toFixed(1)} s.`);
  }
  let [start, end] = full;
  if (target.start !== undefined || target.end !== undefined) {
    [start, end] = [Math.max(from, target.start ?? from), Math.min(full[1], target.end ?? full[1])];
  } else if (time !== undefined) {
    [start, end] = [Math.max(from, time - aroundSeconds), Math.min(full[1], time + aroundSeconds)];
  } else {
    [start, end] = matchFit((await sessionEvents(settings, target.log)).phases, full) ?? full;
  }
  if (end <= start) throw Error('The span has to end after it starts, inside the log.');
  return {
    version: 2,
    logId: target.log,
    start,
    end,
    cursor: time !== undefined && time >= start && time <= end ? time : null,
    layout: signals.length ? chart(signals) : null,
    tab: 0,
    levels: ['error', 'warning'],
    routine: false
  };
}

export async function openRequest(settings: Settings, target: AppTarget): Promise<OpenRequest> {
  switch (target.show) {
    case 'page':
      return { path: `/${target.page}` };
    case 'report':
      if (!(await loadReport(settings, target.report))) throw Error('That report is gone. A newer one may have replaced it: use list_reports.');
      return { path: '/reports', query: { tab: 'reports', report: target.report } };
    case 'log-reports':
      await knownLog(settings, target.log);
      return { path: '/reports', query: { tab: 'reports', log: target.log } };
    case 'log':
      return { view: await logView(settings, target) };
  }
}
