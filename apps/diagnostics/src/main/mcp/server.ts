// The MCP server an assistant (Claude Code, Codex) uses the app through:
// http://127.0.0.1:9730/mcp, off until someone turns it on (the gear in the
// nav bar).
//
// Only this computer can reach it. A web page open on this computer could
// try to, so requests from web pages are refused (by Host and Origin), and
// every one needs the token that's in the prompt people paste.

import { createMcpHandler } from '@modelcontextprotocol/server';
import { localhostHostValidation, localhostOriginValidation, toNodeHandler } from '@modelcontextprotocol/node';
import { app } from 'electron';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { createServer as createHttpServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';

import { connectPrompt, mcpPort, type McpStatus } from '@shared/mcp';
import { shareRecording } from '../performance/sharing';
import { loadSettings } from '../settings-store';
import { linkPath, linkTarget } from './links';
import { openRequest } from './open';
import { createServer, loadSkill, type Controls } from './tools';

const host = '127.0.0.1';
const tokenFile = () => join(app.getPath('userData'), 'mcp-token');

// Kept, so an assistant connected once stays connected.
async function loadToken(): Promise<string> {
  const saved = await fs.readFile(tokenFile(), 'utf-8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return '';
    throw error;
  });
  if (/^[\w-]{43}$/.test(saved)) return saved;
  const token = randomBytes(32).toString('base64url');
  await fs.mkdir(app.getPath('userData'), { recursive: true });
  await fs.rm(tokenFile(), { force: true });
  await fs.writeFile(tokenFile(), token, { mode: 0o600 });
  return token;
}

const digest = (text: string) => createHash('sha256').update(text).digest();
const authorized = (request: IncomingMessage, token: string) =>
  timingSafeEqual(digest(request.headers.authorization ?? ''), digest(`Bearer ${token}`));

function answer(response: ServerResponse, status: number, message: string) {
  const text = message.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  response.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'",
    'cache-control': 'no-store'
  });
  response.end(`<!doctype html><meta name="viewport" content="width=device-width"><title>Greybots Diagnostics</title>
<body style="font: 16px system-ui; margin: 20vh auto; max-width: 30em; padding: 0 1em; color-scheme: light dark"><p>${text}</p>`);
}

export interface Listening {
  url: string;
  token: string;
  close(): Promise<void>;
}

export async function listen(controls: Omit<Controls, 'link'>, port = mcpPort): Promise<Listening> {
  const [token, skills] = [await loadToken(), await loadSkill()];
  let origin = '';
  const handler = createMcpHandler(() => createServer(skills, { ...controls, link: (target) => origin + linkPath(target, token) }));
  const mcp = toNodeHandler(handler);
  const [hostAllowed, originAllowed] = [localhostHostValidation(), localhostOriginValidation()];

  async function serve(request: IncomingMessage, response: ServerResponse) {
    if (!hostAllowed(request, response) || !originAllowed(request, response)) return;
    const { pathname } = new URL(request.url ?? '/', `http://${host}`);
    if (pathname === '/mcp') {
      if (!authorized(request, token)) return void response.writeHead(401).end();
      return void await mcp(request, response);
    }
    if (request.method !== 'GET' || !pathname.startsWith('/open/')) return answer(response, 404, "There's nothing here.");
    const target = linkTarget(pathname, token);
    if (!target) return answer(response, 404, "This link isn't one this copy of Greybots Diagnostics made.");
    try {
      controls.show(await openRequest(await loadSettings(), target));
      answer(response, 200, 'Opened in Greybots Diagnostics. You can close this tab.');
    } catch (error) {
      answer(response, 404, (error as Error).message);
    }
  }

  const server: Server = createHttpServer((request, response) => {
    serve(request, response).catch((error) => {
      console.error(error);
      if (!response.headersSent) response.writeHead(500);
      response.end();
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });
  origin = `http://${host}:${(server.address() as AddressInfo).port}`;
  return {
    url: `${origin}/mcp`,
    token,
    async close() {
      const closed = new Promise((resolve) => server.close(resolve));
      await handler.close();
      server.closeAllConnections();
      await closed;
    }
  };
}

// --- On and off ---

let listening: Listening | undefined;
let problem = '';
let turn: Promise<unknown> = Promise.resolve();

// Starts or stops it to match what's wanted, one change at a time.
export function followMcp(on: boolean, controls: Omit<Controls, 'link'>): Promise<void> {
  const done = turn.then(async () => {
    if (!on) shareRecording();
    if (on === !!listening) return;
    problem = '';
    if (!on) {
      const stopping = listening;
      listening = undefined;
      await stopping?.close();
      return;
    }
    try {
      listening = await listen(controls);
    } catch (error) {
      const { code, message } = error as NodeJS.ErrnoException;
      problem = code === 'EADDRINUSE'
        ? `Something else is using port ${mcpPort}. Is another copy of Greybots Diagnostics open? Close it, then turn this off and on.`
        : `The MCP server couldn't start: ${message}`;
    }
  });
  turn = done.catch(() => {});
  return done;
}

export const mcpStatus = (enabled: boolean): McpStatus => ({
  enabled,
  running: !!listening,
  error: enabled ? problem : '',
  prompt: listening ? connectPrompt(listening.url, listening.token) : ''
});
