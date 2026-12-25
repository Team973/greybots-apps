import type { EventSeverity } from './events';
import type { ViewBody } from './library';
import { cleanViewBody } from './library-check';

interface Timeline {
  logId: string;
  start: number;
  end: number;
  cursor: number | null;
}
export interface Snapshot extends Timeline {
  version: 2;
  layout: ViewBody;
  // Position, since the plot store allocates fresh panel IDs on restore.
  tab: number;
  levels: EventSeverity[];
  routine: boolean;
}

export function readShare(value: unknown): Snapshot | null {
  if (!value || typeof value !== 'object') return null;
  const v = value as Record<string, unknown>;
  const { logId, start, end, cursor = null } = v;
  if (
    typeof logId !== 'string' ||
    !/^[a-f0-9]{64}$/.test(logId) ||
    typeof start !== 'number' ||
    !Number.isFinite(start) ||
    start < 0 ||
    typeof end !== 'number' ||
    !Number.isFinite(end) ||
    end <= start ||
    (cursor !== null && (typeof cursor !== 'number' || !Number.isFinite(cursor) || cursor < start || cursor > end))
  )
    return null;
  if (
    v.version !== 2 ||
    !v.layout ||
    typeof v.layout !== 'object' ||
    !Array.isArray(v.levels) ||
    !v.levels.every((level) => ['error', 'warning', 'info'].includes(level)) ||
    typeof v.routine !== 'boolean'
  )
    return null;
  const layout = cleanViewBody(v.layout as Record<string, unknown>);
  const tab = v.tab;
  if (
    !layout.panels ||
    !layout.eventKinds ||
    typeof tab !== 'number' ||
    !Number.isInteger(tab) ||
    tab < 0 ||
    tab > layout.panels.length
  )
    return null;
  return { version: 2, logId, start, end, cursor, layout, tab, levels: v.levels, routine: v.routine };
}

const desktop = 'greybots-diagnostics://open/';
const prefix = '#view=';
const maxBytes = 128 * 1024;
const maxLink = 192 * 1024;

function payload(link: string) {
  if (link.length > maxLink) throw Error('Share link is too long.');
  const url = new URL(link);
  if (
    (!['https:', 'http:'].includes(url.protocol) && !url.href.startsWith(desktop)) ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    !/^#view=[\w-]+$/.test(url.hash)
  )
    throw Error('Invalid share link.');
  return url.hash.slice(prefix.length);
}

export async function shareLink(snapshot: Snapshot, bytes: number) {
  const view = readShare(snapshot);
  if (!view || !Number.isSafeInteger(bytes) || bytes <= 0) throw Error('Invalid log or view.');
  const raw = new TextEncoder().encode(JSON.stringify({ ...view, bytes }));
  if (raw.length > maxBytes) throw Error('View exceeds 128 KiB. Remove some traces or panels.');
  const stream = new Blob([raw]).stream().pipeThrough(new CompressionStream('deflate'));
  const compressed = new Uint8Array(await new Response(stream).arrayBuffer());
  let binary = '';
  for (const byte of compressed) binary += String.fromCharCode(byte);
  const data = btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return desktop + prefix + data;
}

export async function decodeShare(link: string): Promise<{ view: Snapshot; bytes: number }> {
  try {
    const binary = atob(payload(link).replace(/-/g, '+').replace(/_/g, '/'));
    const compressed = Uint8Array.from(binary, (c) => c.charCodeAt(0));
    const reader = new Blob([compressed]).stream().pipeThrough(new DecompressionStream('deflate')).getReader();
    const raw = new Uint8Array(maxBytes);
    let size = 0;
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      if (size + part.value.length > maxBytes) {
        await reader.cancel();
        throw Error();
      }
      raw.set(part.value, size);
      size += part.value.length;
    }
    const data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw.subarray(0, size)));
    const view = readShare(data);
    if (view && Number.isSafeInteger(data.bytes) && data.bytes > 0) return { view, bytes: data.bytes };
  } catch {
    // Malformed URLs, incomplete compressed streams and invalid JSON are all unusable.
  }
  throw Error('Invalid, incomplete or unsupported share link.');
}

export function incomingShare(args: string[]): string | null {
  return args.find((arg) => arg.startsWith(desktop + prefix) && arg.length <= maxLink) ?? null;
}
