// Links to things in the app: http://127.0.0.1:9730/open/..., which a
// terminal or chat makes clickable (it wouldn't greybots-diagnostics://).
// Opening one brings the app forward, showing it.
//
// They're signed, so a web page can't make one of its own.

import { createHmac, timingSafeEqual } from 'node:crypto';

import type { AppTarget } from '@shared/mcp';

const sign = (body: string, secret: string) => createHmac('sha256', secret).update(body).digest().subarray(0, 16);

export function linkPath(target: AppTarget, secret: string): string {
  const body = Buffer.from(JSON.stringify(target)).toString('base64url');
  return `/open/${body}.${sign(body, secret).toString('base64url')}`;
}

// What a link's to, or null if it isn't one of ours.
export function linkTarget(path: string, secret: string): AppTarget | null {
  const [, body, mark] = /^\/open\/([\w-]+)\.([\w-]+)$/.exec(path) ?? [];
  if (!body) return null;
  const given = Buffer.from(mark, 'base64url');
  const wanted = sign(body, secret);
  if (given.length !== wanted.length || !timingSafeEqual(given, wanted)) return null;
  return JSON.parse(Buffer.from(body, 'base64url').toString()) as AppTarget;
}
