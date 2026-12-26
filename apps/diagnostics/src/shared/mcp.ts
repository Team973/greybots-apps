// The MCP server that lets an AI assistant (Claude Code, Codex) use the app:
// what the window shows of it, and what the assistant can bring up in the
// window. The server's in src/main/mcp/.
//
// Nothing here may touch Node or the DOM.

import type { Snapshot } from './share';

// Fixed, so an assistant set up once finds it again. Not 973: ports below
// 1024 are kept for the system on macOS and Linux.
export const mcpPort = 9730;
export const mcpName = 'greybots-diagnostics';

export interface McpStatus {
  enabled: boolean;
  running: boolean;
  // Why it's on but not running, or ''.
  error: string;
  // What to paste to an assistant to connect it. '' unless it's running.
  prompt: string;
}

export function connectPrompt(url: string, token: string): string {
  return `Connect to the Greybots Diagnostics app on this computer, which finds problems in robot logs. Its MCP server is at ${url} (streamable HTTP).

Add the server for my user, not for this project:

- Claude Code: run
  claude mcp add --transport http --scope user ${mcpName} ${url} --header "Authorization: Bearer ${token}"
- Codex: add this to ~/.codex/config.toml
  [mcp_servers.${mcpName}]
  url = "${url}"
  http_headers = { Authorization = "Bearer ${token}" }

If ${mcpName} is there already, replace it. Then tell me to restart you and resume this conversation, so that its tools load.

The server also provides a skill, using-diagnostics. Read it before using the tools. The token lets programs on this computer control the app: don't put it in a project's files or send it anywhere else.`;
}

// Something to bring up in the window.
export type AppTarget =
  | { show: 'page'; page: AppPage }
  | { show: 'report'; report: string }
  // One log's reports, and what they found.
  | { show: 'log-reports'; log: string }
  // Seconds on the log's timeline. No signals leaves the chart's as they are.
  | { show: 'log'; log: string; time?: number; start?: number; end?: number; signals?: string[] };

export const appPages = ['signals', 'library', 'reports', 'autos', 'import', 'export', 'debug', 'settings'] as const;
export type AppPage = (typeof appPages)[number];

// A log shown at a moment, as a share link has it but without always
// changing what's charted.
export type LogView = Omit<Snapshot, 'layout'> & { layout: Snapshot['layout'] | null };

// What the window's told to go to.
export type OpenRequest = { path: string; query?: Record<string, string> } | { view: LogView };
