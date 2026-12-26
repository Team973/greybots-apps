// What the MCP tools say: the app's own data, with what an assistant can't
// use (charts' points, heatmaps) left out, since all of it is read as text.

import { eventKinds, phaseClock, type LogEvent, type MatchPhase } from '@shared/events';
import type { SignalLogFile } from '@shared/ipc';
import type { RenderedSection, Report, ReportSummary } from '@shared/library';
import { storeCounts, type Source } from '@shared/log-library';
import type { SignalSeries } from '@shared/signals';
import type { SyncView } from '@shared/sync';
import { logLabel } from '../reports';

const maxAlerts = 40;
const maxNamed = 20;

export const round = (value: number) => (Number.isFinite(value) ? Number(value.toPrecision(6)) : value);
const seconds = (value: number) => Math.round(value * 1000) / 1000;

export const eventLine = (event: LogEvent, phases: MatchPhase[]) => ({
  severity: event.severity,
  kind: eventKinds.find((k) => k.kind === event.kind)?.label ?? event.kind,
  title: event.title,
  ...(event.detail ? { detail: event.detail } : {}),
  time: seconds(event.start),
  ...(event.end !== null ? { end: seconds(event.end) } : {}),
  clock: phaseClock(phases, event.start) || undefined,
  ...(event.count > 1 ? { count: event.count } : {}),
  ...(event.key ? { signal: event.key } : {})
});

const problems = (summary: ReportSummary, severity: 'error' | 'warning') => summary.problems.filter((p) => p.severity === severity).length;

// How many of each, most first: there can be hundreds, and only some are sent.
export function titleCounts(events: { title: string }[]) {
  const counts = new Map<string, number>();
  for (const { title } of events) counts.set(title, (counts.get(title) ?? 0) + 1);
  return [...counts].map(([title, count]) => ({ title, count })).sort((a, b) => b.count - a.count).slice(0, 30);
}

export const reportLine = (report: ReportSummary) => ({
  id: report.id,
  report: report.templateName,
  log: report.logId,
  logLabel: report.logLabel,
  robot: report.robot,
  generated: report.generated,
  errors: problems(report, 'error'),
  warnings: problems(report, 'warning'),
  alerts: [...new Set(report.problems.map((p) => `${p.severity}: ${p.title}`))].slice(0, maxNamed)
});

export const logLine = (log: SignalLogFile, reports: ReportSummary[]) => ({
  id: log.id,
  label: logLabel(log),
  robot: log.robot,
  recorded: log.recorded,
  bytes: log.size,
  has: [...(log.localPath ? ['data log'] : []), ...log.hoots.map((h) => h.label), ...log.dsLogs.map((d) => d.label)],
  reports: reports.map((r) => ({ id: r.id, report: r.templateName, errors: problems(r, 'error'), warnings: problems(r, 'warning') }))
});

function section(from: RenderedSection, phases: MatchPhase[]): object {
  switch (from.type) {
    case 'chart':
      return {
        type: 'chart', title: from.title, span: from.view.map(seconds), missing: from.missing,
        signals: from.lines.map((line) => {
          const numbers = line.kind === 'number' ? (line.values as number[]).filter(Number.isFinite) : [];
          return {
            signal: line.key, unit: line.unit,
            ...(numbers.length ? { min: round(numbers.reduce((a, b) => Math.min(a, b))), max: round(numbers.reduce((a, b) => Math.max(a, b))) } : {})
          };
        })
      };
    case 'events':
      // Its errors and warnings are in the report's alerts.
      return { type: 'events', title: from.title, total: from.events.length, titles: titleCounts(from.events) };
    case 'monitors':
      return {
        type: 'monitors', title: from.title,
        checks: from.results.map((r) => ({
          name: r.name,
          result: !r.checked ? `Not checked: the log has no ${r.missing.join(', ')}` : r.alarms.length ? undefined : 'OK',
          ...(r.alarms.length ? {
            alarms: r.alarms.slice(0, maxNamed).map((a) => ({
              severity: a.severity ?? 'warning', title: a.title, detail: a.detail, time: seconds(a.start), end: seconds(a.end),
              clock: phaseClock(phases, a.start) || undefined, signal: a.key ?? undefined
            }))
          } : {})
        }))
      };
    case 'vision':
      return {
        type: 'vision', title: from.title,
        cameras: from.summary.cameras.map(({ name, totals, thrownBy, usedShare, pose }) => ({ name, frames: totals, thrownBy, usedShare, disagreement: pose })),
        alarms: from.alarms.slice(0, maxNamed)
      };
    default:
      return from;
  }
}

export const reportText = (report: Report) => ({
  id: report.id,
  report: report.template?.name || report.name,
  log: report.logId,
  logLabel: report.logLabel,
  robot: report.robot,
  generated: report.generated,
  by: report.by,
  spans: report.spans.map((span) => span.map(seconds)),
  // Reports made before problems were kept don't say.
  ...(report.problems ? {
    totalAlerts: report.problems.length,
    alertTitles: titleCounts(report.problems),
    // Errors first, so none is lost among the warnings.
    alerts: [...report.problems].sort((a, b) => Number(b.severity === 'error') - Number(a.severity === 'error')).slice(0, maxAlerts).map((e) => eventLine(e, report.phases))
  } : { alerts: 'Not kept in this report: it was made by an older version. Use get_log_events.' }),
  missingSignals: report.missing,
  sections: report.sections.map((s) => section(s, report.phases))
});

export const seriesText = (series: SignalSeries, unit: string) => ({
  signal: series.key,
  unit: series.unit || unit,
  stats: series.stats && { min: round(series.stats.min), max: round(series.stats.max), mean: round(series.stats.mean) },
  ...(series.downsampled ? { note: 'Some values were left out to fit; the smallest and largest of each stretch were kept.' } : {}),
  // [seconds, value]
  values: Array.from(series.times, (t, i) => {
    const value = series.values[i];
    return [seconds(t), typeof value === 'string' ? value.slice(0, 500) : series.kind === 'boolean' ? value !== 0 : round(value)];
  })
});

const storeNames: Record<Exclude<Source, 'local'>, string> = { robot: 'Robot', usb: 'USB drive', drive: 'Google Drive' };

// No account, folder or address: the assistant doesn't need them.
export function syncText({ library, files, robot, usb }: SyncView, pulls: { robot: boolean; usb: boolean }) {
  const { options } = library;
  const store = (name: Exclude<Source, 'local'>, directions: object) => {
    const counts = storeCounts(files, name);
    return {
      name: storeNames[name],
      on: options[name],
      ...directions,
      connected: !!library.connected[name],
      ...(library.scanning[name] ? { scanning: library.scanning[name] } : {}),
      ...(options[name] && library.errors[name] ? { problem: library.errors[name] } : {}),
      ...(options[name] ? {
        logs: {
          inSync: counts.inSync, toPull: counts.pull, toPush: counts.push, checking: counts.checking,
          notWanted: counts.left, onlyOnThisComputer: counts.onlyHere, onlyThere: counts.onlyThere
        },
        needAttention: counts.stuck.length,
        attention: counts.stuck.slice(0, maxNamed).map((f) => ({ log: f.name, why: f.sync?.[name]?.why })),
        waiting: counts.waiting.map((w) => ({ why: w.why, logs: w.names.length }))
      } : {})
    };
  };
  return {
    doing: library.busy || (robot.running ? 'Downloading from the robot' : usb.exporting ? 'Copying to a USB drive' : 'Nothing'),
    stores: {
      robot: store('robot', { pull: pulls.robot }),
      usb: store('usb', { pull: pulls.usb, push: options.usbPush }),
      drive: store('drive', { pull: options.drivePull, push: options.drivePush })
    },
    robotDownload: {
      running: robot.running,
      ...(robot.waiting ? { waiting: robot.waiting } : {}),
      jobs: robot.jobs.map((j) => ({ from: j.label, done: j.filesDone, total: j.filesTotal })),
      ...(robot.lastRun ? { lastErrors: robot.lastRun.errors.slice(0, maxNamed) } : {})
    },
    transfers: library.transfers.map(({ store: where, direction, automatic, status, total, completed, skipped, failed, errors }) => (
      { store: where, direction, automatic, status, total, completed, skipped, failed, errors: errors.slice(0, maxNamed) }))
  };
}

