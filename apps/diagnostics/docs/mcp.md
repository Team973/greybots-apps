# Using Diagnostics from Claude Code or Codex

Diagnostics has an MCP server, so an AI assistant on the same computer can read its logs and reports, control log sync, and show you things in the app.

## Connect

1. Click the gear at the top right and turn on **Enable MCP server**. It's off until you do, and stays as you leave it.
2. Click **Copy prompt** and paste it into Claude Code or Codex. The assistant adds the server for your user.
3. Restart the assistant and resume the conversation, so it loads the tools.

Then ask, for example, "What went wrong in our last match?" The app has to be running.

To disconnect, turn the switch off. To remove it from the assistant too, run `claude mcp remove --scope user greybots-diagnostics`, or delete its section from `~/.codex/config.toml`.

## What it can do

| | Tools |
| --- | --- |
| Logs and reports | `list_logs`, `list_reports`, `get_report` (with its alerts), `get_log_events`, `find_signals`, `read_signals` |
| Showing you things | `open_in_app`, `make_link` |
| Sync | `get_sync_status`, `set_sync`, `rescan`, `stop_transfers` |

`make_link` gives `http://127.0.0.1:9730/open/…` links, because many terminals won't make `greybots-diagnostics://` clickable. They work on this computer while the app is running with the server on. For a teammate it gives a normal share link instead.

It can't delete logs, clear them off the robot, use turbo downloads (which pause the robot's code), sign in or out, or choose folders. Those take a person.

What the assistant reads from a log or report is sent to the company that runs it.

## Who can use it

- **Only this computer.** The server listens on `127.0.0.1`.
- **Not web pages.** A page open in a browser could otherwise try to reach it, so requests with another site's `Host` or `Origin` are refused.
- **Only with the token** in the prompt. It's kept in `mcp-token` in the app's per-user folder, which only your user can read on macOS and Linux. To replace it, quit the app, delete the file, open the app and copy the new prompt. Links made before that stop working.
- **Links are signed** with the token, so a web page can't make one of its own. Opening one only brings something up in the app.

## How it's built

`src/main/mcp/`: `server.ts` (HTTP, the checks above, on and off), `tools.ts` (the tools), `results.ts` (what they say), `open.ts` and `links.ts` (showing things). The tools call the same functions as the window.

The skill, `skills/using-diagnostics/SKILL.md`, tells the assistant how to use the tools. It's served by the MCP server through the official [Skills extension](https://modelcontextprotocol.io/extensions/skills/overview), so there's nothing separate to install and it always matches the app's version. Assistants that don't list such skills are pointed to it by the server's instructions, and read it as a resource.

There's no `.mcpb` bundle for Claude Desktop's chat. Bundles run a program that talks over stdio, so it would need a second program to pass messages to the app, and Claude Desktop doesn't load skills from bundles.

The port, 9730, is fixed so an assistant stays connected after a restart. 973 isn't possible: macOS and Linux keep ports below 1024 for the system. If something else has the port, the gear's dialog says so.

## Debugging the Diagnostics app itself

**For robot performance**, start with `list_logs`, `get_report`, `get_log_events` and `read_signals`. A slow robot, a missed shot or a brownout belongs in that workflow.

**For app developers**, `get_performance_report` and `get_performance_events` measure only the desktop app. They are mainly useful with a local clone of the [greybots-apps Git repository](https://github.com/Team973/greybots-apps). Use them only when investigating the app itself freezing or responding slowly. They cannot tell you how the robot performed.

In the gear, expand **Performance** and start recording. Reproduce the app slowdown, press **Mark problem** or F8, then **Stop and review**. The operator can choose **Share this recording with MCP** with the server running. Assistants may send results to their providers. Unsharing, replacing, discarding, disabling MCP or quitting ends access. Previously returned data cannot be recalled.

Read the report first. Use its recordingId and markId (the mark's id), or start and end in milliseconds from recording start, to inspect events. Each page covers up to 30 seconds and 200 events. Pass nextOffset as offset for more. Check coverage and clock uncertainty before comparing processes. A slow scan alone does not prove that the app froze.
