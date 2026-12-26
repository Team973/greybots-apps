import type { Recording } from './analyze';

let grant: Recording | undefined;
export function shareRecording(value?: Recording) { grant = value; }
export function shared(value: Recording) { return grant === value; }

interface Query { recordingId: string; markId?: number; start?: number; end?: number; offset: number; limit: number }

export function performanceResult(query?: Query) {
  const current = grant;
  if (!current || (query && current.report.recordingId !== query.recordingId)) throw Error('Recording unavailable.');
  const { report, events } = current;
  if (!query) return report;

  let { start, end } = query;
  if (query.markId !== undefined) {
    const mark = report.marks.find(m => m.id === query.markId);
    if (!mark || start !== undefined || end !== undefined) throw Error('Choose one available mark or time range.');
    start = Math.max(0, mark.at - 5000);
    end = mark.at + 5000;
  }
  if (start === undefined || end === undefined || end < start || end - start > 30000) throw Error('Give a range of up to 30000 ms.');
  const page = [];
  let bytes = 0, skipped = 0, more = false;
  for (const event of events) {
    const duration = 'duration' in event ? event.duration : event.kind === 'scheduled' ? event.wait : event.kind === 'probe' ? event.late : 0;
    if (event.at < start || event.at - duration > end || skipped++ < query.offset) continue;
    bytes += JSON.stringify(event).length + 1;
    if (page.length >= query.limit || bytes > 60000) { more = true; break; }
    page.push(event);
  }
  if (!shared(current)) throw Error('Recording unavailable.');
  return { recordingId: report.recordingId, start, end, coverage: report.coverage, events: page, nextOffset: more ? query.offset + page.length : null };
}
