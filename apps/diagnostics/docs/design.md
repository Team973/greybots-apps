# Greybots Diagnostics: design

The robot diagnostics app ([tracking issue #104](https://github.com/Team973/greybots-apps/issues/104)). It runs on the pit laptop next to Preflight, talks to the robot directly, and keeps what it pulls off the robot on that computer. This document records the decisions made when it was scaffolded ([#102](https://github.com/Team973/greybots-apps/issues/102)).

See [Log Library and Google Drive setup](log-library.md) for log locations, sync controls, and the team's Google client.

See the [Diagnostics instrumentation and optimization plan](performance-recording-plan.md#progress-and-next-session) for the current phase, performance evidence and next session handoff.

## Why it isn't part of Preflight

Preflight is a web app, and a browser can't do what diagnostics needs: mDNS discovery, SFTP/FTP log offload from the robot controller and coprocessors, plain `ws://` NetworkTables connections, and running robot tests. A desktop app has none of those limits.

## Stack: Electron

Electron, with a Vue 3 window and a TypeScript main process.

- **One language.** The robot-network code (mDNS, SFTP, log parsing) is TypeScript like the rest of this repo. The alternative considered, Tauri, would put that code in Rust: a second language to maintain and a Rust toolchain on every build machine.
- **Proven for this job.** AdvantageScope does NT4, `.wpilog`, and roboRIO log download on the same stack.
- **Reuses `@greybots/common`**: styles, themes, and input components.
- **Runs on Windows, Linux and macOS** from one codebase.
- The cost is a large install (about 110 MB). That doesn't matter on a pit laptop.

It lives at `apps/diagnostics` in this monorepo, built with [electron-vite](https://electron-vite.org) and packaged with [electron-builder](https://www.electron.build).

## How the code is split

```
src/shared/     Types and plain logic both sides use. No Node, no DOM.
src/main/       The main process: files, network, windows. Node.
src/preload/    The bridge. Exposes window.diagnostics to the window.
src/renderer/   The window: a Vue app, like the other apps here.
```

The window is treated as a web page: `contextIsolation` and `sandbox` are on and `nodeIntegration` is off, so it has no Node access. Everything it needs from the computer goes through one typed interface, `DiagnosticsApi` in `src/shared/ipc.ts`:

1. Add the function to `DiagnosticsApi` and its name to `ipcChannels`.
2. Implement it in `handlers` in `src/main/index.ts`.
3. Call it from the window as `window.diagnostics.<name>()`.

The preload script builds itself from `ipcChannels`, so it doesn't need editing.

All packages are `devDependencies`, on purpose. electron-vite bundles everything the app needs into `out/`, and electron-builder packages only that. Anything listed under `dependencies` would also be copied into the installer as `node_modules`, which goes wrong with this repo's hoisted workspace install. A package with native code (one that can't be bundled) will need this revisited.

Electron is pinned to an exact version in `package.json` because electron-builder requires it.

**Keeping the window responsive.** The window waits on the main process for everything, and on Windows a busy main process hangs the window too. So nothing long runs there in one go: data logs and Hoot logs' exports are parsed in turns of about 25 ms (`parseLogInTurns`; a big export took 1.6 s whole), a signal is read with a turn before it (reports and the fault scan read dozens), and the monitors (most of a second over a match) run in a worker thread. On mttd Q9 they took 1.8 s before: building each alarm's text at every 20 ms step, and sorting for medians, were most of it; now 0.9 s, off the main process.

**Tests:** `npm run test:diagnostics` from the repo root (`npm test` here) runs `test/*.test.ts`: each bundled with esbuild, with the app's `@shared` and `@main` aliases, and run with Node (`test/run.mjs`). They're plain asserts over code that doesn't need Electron: signal matching, library items and the starters, energy and pies, poses and records (from data logs written by `test/wpilog-writer.ts`), match phases and faults, Driver Station logs, the roboRIO console's framing. They're type-checked with the main process's code (`tsconfig.node.json`), and run in Diagnostics CI and before every release.

**Releasing** (`.github/workflows/diagnostics-release.yaml`): on GitHub, Actions → **Diagnostics release** → **Run workflow**, on `main`. It takes the next patch, minor or major version after the last release (`diagnostics-v*` tags; the first goes up from `package.json`'s), or an exact version, and can be marked a prerelease. It runs the unit tests, type-checks and packages the app on Windows, macOS and Linux with that version, and only when all three pass does it tag the commit and publish a GitHub Release with the installers, with notes listing the app's commits since the last release and how to install an unsigned build. A failure anywhere leaves no tag and no release. `package.json`'s version isn't changed in the repository: the release's version is set for its build only.

## Robot connection settings

Kept in `settings.json` in the app's per-user folder (`%APPDATA%\Greybots Diagnostics`, `~/.config/Greybots Diagnostics`, `~/Library/Application Support/Greybots Diagnostics`). How to reach the robot (team number, a set address, mDNS) is edited on the Log Import page, the rest on the Settings page. The type and its validation are in `src/shared/settings.ts`.

Both pages save each change as it's made (`src/renderer/src/settings-draft.ts`): a switch or a choice at once, a text or number box once typing pauses (600 ms). A change with something wrong with it shows why and isn't saved until it's put right; the top of the page says which.

| Setting | Default | Meaning |
| --- | --- | --- |
| `teamNumber` | 973 | Used to work out the robot's addresses. |
| `addressMode` | `team` | `team`: use the team's addresses. `manual`: use `manualAddress`. |
| `manualAddress` | (empty) | An IP address or hostname, for a bench network or a simulator. |
| `mdnsEnabled` | on | Whether to also look for the robot by its mDNS name. The operating system resolves the name (Windows 10 and later, macOS, and Linux with Avahi do). Finding coprocessors by mDNS is still to come ([#91](https://github.com/Team973/greybots-apps/issues/91)). |
| `robotLibrary` | on | Show the robot in Log Library and allow automatic offload. |
| `driveUploadWorkers` | 1 | Concurrent Drive file uploads, from 1 to 4. |
| `usbLibrary` | on | Show USB in Log Library and allow automatic USB imports. |
| `usbAutoImport` | on | Import logs when a drive appears. |
| `autoOffload` | on | Whether to offload the robot's logs as soon as it shows up. |
| `offloadDays` | 7 | Only logs recorded in this many days are pulled; older ones are left where they are. 0 pulls everything. |
| `ctreLicenseAccepted` | off | Whether CTRE's licence was accepted, so owlet can be downloaded to read Hoot logs. Set only by the Settings page's accept button. |
| `dataDirectory` | (empty) | Where data is kept. Empty means the default folder. |
| `shortcuts` | Ctrl+K, Ctrl+Shift+K | Keyboard shortcuts that work on any page (`src/shared/shortcuts.ts`): the robot's live signals, and a simulator's. Set on the Settings page by clicking one and pressing the keys (with Ctrl, Alt or Cmd); Backspace turns one off. Two actions can't share keys. |

The robot can have a roboRIO or a SystemCore; there's no setting for which. In team mode it's looked for at each address either could have (`src/shared/robot-address.ts`):

| Address | Controller |
| --- | --- |
| `10.TE.AM.2` (973 → `10.9.73.2`) | either |
| `roboRIO-<team>-FRC.local`, when mDNS is on | roboRIO |
| `robot.local`, when mDNS is on | SystemCore |
| `172.22.11.2` (USB) | roboRIO |
| `172.27.0.1` (USB on macOS and Linux), `172.26.0.1` (USB on Windows) | SystemCore |
| `172.30.0.1` (its own Wi-Fi) | SystemCore |

A set address could be either.

**Check connection** on the Log Import page tries a TCP connection from the main process to each address on the NetworkTables port (5810) and the SSH port (22). It only says whether something answered; it doesn't speak either protocol yet.

## Local storage layout

Everything the app pulls off the robot or works out is kept under one data folder: `Documents/GreybotsDiagnostics` by default, changeable in Settings. Changing it doesn't move existing data. The folders are created on launch (`src/main/storage.ts`); names and path helpers are in `src/shared/storage-layout.ts`.

```
<data folder>/
  logs/<robot>/<yyyy-mm-dd>/<source>/<original file name>
  results/<kind>/<id>.json
  notes/<log>.json
  library/<kind>/<id>.json
  reports/<id>.json
  models/<model>/config.json, model.glb, model_0.glb, ...
  index/
  README.txt
```

- **`logs/`** holds files exactly as they came off the robot, under their original names, and they are never edited. `<source>` is where the file came from: `roborio`, `driver-station`, `ctre-hoot`, `coprocessor-<name>`, `custom-<name>`. The day is the local date the file was recorded.
- **`results/`** holds what the app computes from the logs (match summaries, test runs), one JSON file each. Results can always be rebuilt from `logs/`.
- **`notes/`** holds notes people add while reviewing a log, one file per log, named for its path under `logs/` (see Log review). Unlike `results/`, these can't be rebuilt.
- **`library/`** holds saved views, report templates and auto reports (`<kind>` is `view`, `template` or `pipeline`), one file each, shared with the team when signed in (see Reports).
- **`reports/`** holds reports made from logs, each with the data it shows, so it reads the same later.
- **`models/`** holds robot models for the 3D robot plot, one folder each, as AdvantageScope keeps them (see Other plots).
- **`index/`** records what has been offloaded and what each file belongs to: `index/offloaded.json` (see Log offload). `index/hashes.json` remembers each log's SHA-256 for the Log Library, and can be deleted: the logs are read again.

Which event, match, or test run a log belongs to is recorded in the index, not in its path. That is often only known after the file is pulled (from FMS data inside the log, or from timestamps), and a path that had to change afterwards would mean moving files that are meant to stay put.

The folder is self-contained: copying it backs it up or moves it to another computer.

## Pages

- **Signals** (what the app opens on): logs and live signals, plotted, with a field, the console, pies and the robot in 3D in tabs beside the chart; saved views.
- **Reports:** reports by log, report templates, and auto reports (automatic report generation).
- **Autos** (`/autos`, `AutosView.vue`, `src/shared/auto-compare.ts`): several robots' autonomous paths on one field, to compare alliance partners' and opponents' autos with ours. Each row is a team, one of its logs, and a pose signal (the fused pose to start with); the path is read over the log's auto and drawn whole, with the robot moving along it. A shared timer (play, or drag) runs every auto from its own start. Each row picks the **alliance** and **side** (left or right, as that alliance's drivers see it) to try the auto from, or as it ran: where it started says where it ran (the half of the field, and the side). Moving it to the other alliance turns or mirrors it as the season's field is symmetric (Choreo's flipper for the year: 2026, 2025 and 2022 turn 180° about the middle; 2024 and 2023 mirror), and to the other side mirrors it across the long axis. A **start offset** (0–20 s) delays a row's auto: the robot waits where it began until then (`delayPath`), to try combinations of delays; the timer runs long enough for the latest. Up to 6 rows, kept between visits on this computer.
- **Log Import** (`/import`; it was called Offload, then Download, and `/offload` and `/download` still go there): logs coming in. The robot's connection (how to reach it, where it's looked for, Check connection) and **Download from Bot** (automatically or not, how many days back, **Turbo download**, and the last download's counts as badges with when it finished, its failures opening in place); importing files dropped or picked; **Transfer from USB Drive** (importing one when it's plugged in, as badges with when, the failed files and why opening in place); and **Latest imported logs**: every log downloaded or imported, 10 to a page, sorted by when it last changed or by match (event, then practice, qualification and elimination, then number), either way.
- **Log Export** (`/export`; it was Storage, and `/storage` still goes there): logs going out. Copying logs to a USB drive (or a folder), **Zip an event**, and **Recently exported logs**: what's been copied since the app opened, newest first (kept only while it's open, `recentExports`).
- **Debug** (`/debug`, `DebugView.vue`, `src/main/io-log.ts`, `src/shared/io-log.ts`): the transfer log. Every file operation while logs come in or go out (each file downloaded from the robot or the Driver Station's folder, imported, imported from a USB drive, copied to one or zipped, and each skipped (here already, too old) or failed, with why), and the steps around them (logging in to the robot, pausing and resuming its code), newest first, live. Filtered by where from, by result (every line, skipped and failed, failed) and by text; the filter is in the address, so a **failed** badge's "Every line in the Debug log" opens it set. The main process keeps the latest 5,000 lines and appends each to `io.log` in the app's logs folder (**Show log file**; started again as `io.1.log` past 10 MB), tab-separated, to tail during a transfer.
- **The window's title** is the page, the app and its version (Log Import | Greybots Diagnostics 0.1.5), on every page.
- **The gear** (`QuickSettings.vue`): light or dark, the MCP server for Claude Code and Codex ([mcp.md](mcp.md)), and the way to the Settings page.
- **Settings:** the data folder (where it is, what's in each of its folders, open or change it); keyboard shortcuts; CTRE's licence; the team account; and the app's version. Explanations are on hover, so each card is mostly its settings. The Signals page's tape runs the full width of the chart (the pinned time is in the chart's readout).

## Log download

**Newest first.** Files are pulled newest first by when the robot last wrote them (a Hoot log can be named by the roboRIO's unset clock), among what's been found so far, whatever folder or kind: the match that just finished comes first, its data log and Hoot logs together. **Reports as each match comes in:** once the search is over and a match's files (by the match in their names) are all here, with no file still to come that the robot wrote while it was on (a Hoot log named by the clock), the auto report runs on that match at once (`onMatchDone`, `afterMatchDownloaded`) while the rest download; the end of the download leaves those logs out. When the download brings several matches and the auto report runs on only the newest, or none, it waits for the end, which knows them all. A match with a file that didn't come waits too. **Interrupted:** the robot going away part way is one interruption (`interrupted`), not an error a file: the Log Import page says **Download interrupted** and that the rest comes with the next download, and the robot is looked for again (a download starts by itself when it's back, with automatic download on). **The robot badge** at the top right of every page says whether the robot answered when last looked for (every 10 s), **Downloading N/M** while it is, and **Download interrupted** after one was; it opens the Log Import page.

The Log Import page shows how a download is going. It was called Offload, then Download; the code, settings (`autoOffload`, `offloadDays`), pipelines' `onOffload` and `index/offloaded.json` keep that name, so nothing saved needed changing. The work is done in the main process (`src/main/offload-service.ts`, `src/main/offload/`).

**Finding the robot.** Every 10 seconds the app checks the SSH port at each robot address (the same addresses as Check connection). When the robot appears, and `autoOffload` is on, it downloads. It downloads everything new once per appearance. While the robot stays connected, only logs that finish are downloaded (below), until it goes away and comes back, or someone presses **Download now**. Every address is tried at once, and the robot is taken to be at USB as soon as any USB address answers, without waiting for the others to time out (`find-robot.ts`). **Download now** just after the robot was found (within 10 s) goes straight to where it was found.

**Which controller.** The login that works says (`connectToRobot`, `readers.ts`; the logins and log folders are in `src/shared/robot-controller.ts`). At an address that could be either, the one that last worked there is tried first (remembered until the app closes), otherwise SystemCore then roboRIO. Only a login the robot refuses moves on to the next: one that times out or can't be reached fails there. A SystemCore asked for `lvuser` hangs up without an error, so a connection closed during login counts as refused. The page names the controller once a login has.

**Logs that finish while it's connected** (`live-logs.ts`, and Log sync below). Once a minute the robot's logs are listed, and those that have finished since are fetched. A log is still being written if it's the newest data log, or in the newest Hoot session, until it hasn't changed for 2 minutes; or if it's grown since the last look, whatever its time says (the robot's clock may not be set). Restarting the robot or its code starts new logs, which finishes the ones before: a new data log or Hoot session that wasn't there at the last look means an older one that grew since then isn't still being written. Fetching waits while the robot is enabled or on a field (its control word on NetworkTables, which a SystemCore publishes in its own format), or if that can't be read while robot code may be running; with no robot code running it goes ahead. A log already dealt with isn't fetched again until the robot reconnects, so one deleted here doesn't come straight back.

A log still being written is fetched, as it is then, only when the robot connects or someone asks. It's marked `live` in the index, and automatic pushes to Drive and USB leave it alone: each would be another, slightly longer, copy. The mark goes when the log finishes, or once the robot's been gone for a minute, since what's here is then the best there is. If the robot comes back with more of it, the longer version is fetched and pushed then. Logs that have come in or finished are pushed straight away if Push is on.

**Starting straight away.** Downloading used to list every folder on the robot (one at a time), check every file against the data folder, and only then start pulling; a robot with a folder per Hoot session took a long time to start, with nothing on the page meanwhile. Now:

- Folders are listed six at a time, and each folder's files are checked and queued as soon as it's listed. Four workers pull from the queue as files arrive, so the first file starts while the rest are still being listed.
- The logs folders are listed once for data logs and Hoot logs together (they used to be listed once for each).
- Files already here are checked all at once rather than one after another.
- Driver Station logs (on this computer) are pulled alongside the robot's, not after. Both share one index, as does everything else that changes it (`offload-index.ts` keeps the only copy and writes it in order), so nothing writes over another's entries.
- The scan of the data folder for auto reports (which logs are new) runs while the robot is found, not before.
- The page shows each stage: the addresses being tried, logging in, then for each part (the robot, Driver Station logs) the folders looked in, logs found and how many are new, while files are already being pulled.

**What is pulled.** Over SFTP with [ssh2](https://github.com/mscdex/ssh2), as `lvuser` (no password) on a roboRIO, or `systemcore` (password `systemcore`, WPILib's public default) on a SystemCore:

| What | On a roboRIO | On a SystemCore | Filed under |
| --- | --- | --- | --- |
| WPILib data logs (`.wpilog`) | `/home/lvuser/logs` and `/u/logs` (USB drive), up to two folders down | `/home/systemcore/logs` and `/u/logs`, the same | `roborio` |
| CTRE Hoot logs (`.hoot`) | the same | the same | `ctre-hoot` |
| The robot program's output (`.log`) | `/home/lvuser` | not pulled: it's in the systemd journal | `roborio` |

A SystemCore's data logs go under `roborio` too: the folder means the robot controller's data logs, so nothing that reads the archive needs to know which it was. A SystemCore mounts a USB drive at `/U` and links `/u` to it.

On Windows, Driver Station logs (`.dslog`, `.dsevents`) are also copied from `C:\Users\Public\Documents\FRC\Log Files`, for when the pit laptop is also the driver station. They're filed under `driver-station`, with the robot's name.

Data logs are named `FRC_…`, or `WPILIB_…` from WPILib 2027; both are read whichever controller is connected. Those still named `FRC_TBD_…` or `WPILIB_TBD_…` are skipped. WPILib renames a log once the Driver Station sets the robot's clock, so such a file is either still being written (and would be pulled again under its new name) or from a boot that never saw a Driver Station, with no times or match in it.

**Filing.** A file goes under the day it was recorded: from a data log's name (`FRC_20260315_142201_…`, in UTC), otherwise from its time on the robot. A roboRIO that hasn't been given the time by a Driver Station has a clock in 1970, so times before 2020 are taken as unknown and the file goes under the day it was downloaded. The robot's name is `frc<team>` in team mode and the address in manual mode.

**Matches.** Once FMS has told the robot which match it is, WPILib adds it to the data log's name (`…_CASJ_Q42.wpilog`). That event and match are recorded in the index. Associating other files (Driver Station and Hoot logs) with a match is still to come.

**Not pulling twice.** `index/offloaded.json` has one entry per offloaded copy: where it came from, its size and time there, and where it was put. A file is skipped when it's already on disk at the same size and time. A file that changed (still being written last time, or the program log on a new day) is pulled again; if it now belongs to a different day it gets a new copy, and the old one is kept. If the index is lost, files already in `logs/` are recognized by their size and not pulled again.

**Order and age.** Of what's been found so far, data logs are pulled first, then the robot program log, then Hoot logs; newest first within each. A robot can hold gigabytes of logs (team 973's held 6.4 GB in 230 files in October 2026, mostly Hoot logs of 100-250 MB each), so the small files with the most in them shouldn't wait behind those. Logs recorded more than `offloadDays` ago aren't pulled at all, so an old backlog doesn't hold up today's matches.

**Clearing the robot** (#139, `src/main/offload/clear.ts`). Downloading only reads from the robot. Afterwards, the Log Import page offers to clear the logs that download just pulled (data logs and Hoot logs, never the program's own log or Driver Station logs), and only those, for two hours or until the next download. It asks twice: **Clear from the robot…** opens the list, and its delete only works once **Yes, delete these logs from the robot** is ticked. The main process checks the request names that download and its count, then logs in again, only with the login of the controller the logs came from (a different one there now means nothing is deleted), and checks each file before deleting it. A log stays on the robot when:

- it's still named `FRC_TBD_` or `WPILIB_TBD_`;
- it's the newest log in its folder, or for Hoot logs (a folder per session, its logs written together) in the newest session: kept whole, since the newest file in every session would otherwise stay for good;
- it changed within 5 minutes of the newest log on the robot (the robot's clock may be unset, so its own latest file stands for now);
- it has changed on the robot since it was downloaded, or is gone;
- the copy on this laptop is missing or a different size.

A Hoot session folder left empty is removed (the logs folders themselves never are). The page says what was deleted, and each log left and why.

**Speed.** Four files are pulled at once. Over the radio, round trips are what's slow rather than bandwidth. ssh2's own read stream waits for each 32 KB chunk before asking for the next, so the app keeps 32 reads in flight per file instead (as ssh2's `fastGet` does) and puts the chunks back in order. The index is written at most once a second while files come in, and again at the end.

Measured in October 2026: against a local OpenSSH server the app's reader runs at 70-80 MB/s inside Electron, so the app isn't the limit. Against team 973's roboRIO over the radio it got 2.7 MB/s with one connection and only 3.2 MB/s with three, so the limit is shared (the link, or the robot's CPU while robot code runs) rather than one core per connection, and more connections aren't worth it. The roboRIO's SSH server has compression switched off. A faster cipher for the roboRIO's CPU (ChaCha20) would need ssh2's native add-on, since Electron's crypto library doesn't have it.

From team 973's SystemCore over USB in December 2026, a 36 MB Hoot log came at about 33 MB/s, whether as one file on one connection or eight on four, with the robot's CPU at 14-30%. Ethernet and the radio haven't been measured.

**Resuming.** A file is downloaded to `<name>.part` and renamed when complete. The index notes each download in progress, so if the connection drops, the next run carries on from the end of the `.part` file, provided the file on the robot hasn't changed. A download that started less than a second before the app stopped may not be noted yet; it starts over.

## Log sync

Logs move between the robot, this computer, USB drives and Google Drive. One planner decides every automatic copy, and every one someone selects in Log Library (`src/main/sync/`). What the user is promised is in `docs/log-library.md`.

```
 stores and watchers --facts--> state --> planner --tasks--> a queue per device
 what someone clicks --wants-->   |                                 |
                                  |  <-----------results------------+
                                  +--> window
```

- **State** (`state.ts`): what's wanted, and what's known of each store. Only `apply(state, event)` changes it, at once and with no I/O.
- **Planner** (`planner.ts`): a pure function, `plan(state, now)`, run after every change. It gives the tasks to do, every copy still to be made, a reason for every log left waiting, and when to look again. The table's rows are marked with these (`rows.ts`), and the cards count the rows (`storeCounts`), so the two always agree.
- **Engine** (`engine.ts`): one queue each for the robot, USB, Drive and this computer, so a slow stick holds nothing else up. Copies between two devices go in the slower one's queue.
- **Stores** (`log-library/local-store.ts`, `usb-store.ts`, `drive-store.ts`, and `offload-service.ts` for the robot): report what they hold, and do the copying.
- **Publisher** (`publisher.ts`): sends the window what's changed, at most four times a second. Log Library, Log Import, Log Export and the nav bar never ask on a timer.

Resuming after a replug, a restart or a failure needs no code of its own: what didn't get copied is still missing, so it's in the next plan.

**Rules to keep when changing it:**

1. Watchers and stores report facts. They never start work themselves.
2. A store that hasn't been listed since it connected is unknown, not empty. Nothing is copied into it.
3. A listing that couldn't be finished is reported as failed, never as a short list, or every log it missed looks deleted.
4. Workers check again before they write. A plan can be out of date by the time its task starts.
5. Every failure says when it may be tried again. There's no timer to slow a retry down, so one without a wait would spin.
6. With Drive off (`driveLibrary` in the settings, and the default), its saved sign-in is never read. `drive-off.test.ts` checks. On a Mac or Linux, Drive never calls `safeStorage`, on or off: that's what makes the system ask for a keyring password. [Where the sign-in is kept](log-library.md#where-the-sign-in-is-kept) has the tradeoff.

**What's copied.** For each log and each place it could go, the first line that applies wins:

| # | When | Result |
| --- | --- | --- |
| 1 | That direction is off, and it wasn't selected | nothing |
| 2 | Where it goes isn't connected | waits |
| 3 | Either store hasn't been listed, or has changed since | list it, and wait |
| 4 | It's there already, or a longer version is | nothing |
| 5 | The source has a longer version too | nothing: that one goes |
| 6 | Not hashed, or not compared with one of the same name | hash or compare it, and wait |
| 7 | The robot's still writing it, and it wasn't selected | waits |
| 8 | On the robot, which is enabled, on a field or can't be read | waits |
| 9 | On the robot, and too old or not named yet | stays there |
| 10 | From the robot and dealt with since it connected, or from USB and brought here before | nothing |
| 11 | It failed, and it isn't time to try again | waits |
| 12 | It's coming here from another store already | waits |
| 13 | Otherwise | copy it |

**The same log** means the same SHA-256. The robot's logs have none until they're fetched, so they're matched by path, size and time in the index. A matching name and size is only good enough to share a row in the table. The hashes are kept in `index/hashes.json`.

**Failures.** One file's own fault (a mismatch, a different log in its place) is tried again when that file changes. A service, disk or drive failing stops everything to it for 30 seconds, then longer each time, up to 10 minutes. Selecting a log tries it straight away.

**Not the planner's:** turbo downloads, clearing the robot, exporting to USB or a zip, and importing dropped files. Someone starts those, and automatic copies to and from the same device wait for them.

**Tests:** `planner.test.ts` has each line of the table, and random states whose plans must run out. `sync.test.ts` runs the real services against temporary folders and a Drive in memory. `live-logs.test.ts` does the same for the robot. Never test with a real profile: it syncs as soon as it opens. Pass `--user-data-dir`, and set `dataDirectory` to a temporary folder. On a Mac, disk images (`hdiutil create -fs ExFAT`) stand in for USB drives.

## Importing logs

Logs from anywhere (a teammate's laptop, a USB drive, a download) are filed into the archive on the Log Import page: dropped on it, or picked with **Choose files…** or **Choose a folder…** (`src/main/import/`). Data logs, Hoot logs and Driver Station logs are taken, loose, in folders (eight deep), or in zip files, which are read as they are (`zip.ts`: stored and deflated files, zip64 too). Each goes where an offload would have put it, `logs/frc<team>/<day>/<source>/`, by the same day rules, and is recorded in the index (`origin: 'import'`). A file already there with the same bytes is skipped, and so is a shorter version of it. A longer version replaces it, once every byte of the one here has been seen at its start. A different log of the same name is left alone and reported.

**Which team.** A log rarely says outright, so, in order:

1. **Its path**, from what was dropped on: `frc973`, `roboRIO-973-FRC`, `team973`. The folders above what was dropped aren't looked at; a person's own folders say nothing about the log. `frc2015` to `frc2049` are taken as seasons.
2. **The log itself:** addresses on a robot's network are `10.TE.AM.x`, and robot code logs its cameras' and the Driver Station's. Team 973's Q39 data log has `10.9.73.11`, `.12`, `.13` and `.23`. The team seen most wins. Data logs and Driver Station logs are searched.
3. **A Hoot log's CANivore,** if its id was seen in a team's Hoot logs here or in the same import, or **the Hoot log it started with** (a robot's rio and CANivore logs start within a second of each other).
4. **Otherwise the team given** on the Log Import page (Settings' team to start with), and the results say which logs that was.

Each file is copied into `index/importing/` first, since a zip's files can only be read through once, looked at, then moved into place. Driver Station logs don't name a team or an address, so they usually take the team given.

### USB drives

The USB cards are mostly status badges. On Log Import: the drives plugged in, and the last import from one (**Importing…**, **Interrupted** if the drive was taken out part way, and how many log files were **loaded** (green), **already here** (amber) and **failed** (red), and when; **failed** opens which files and why, with a link to the Debug page); On Log Export: the last copy to one (**Cancelled** or **Interrupted**, then **copied**, **already on the drive** and **failed**, and when, with what went wrong folded away).

**Turbo download** (`src/shared/turbo.ts`, `src/main/offload/turbo.ts`) is for the roboRIO only: nothing on a SystemCore is ever paused, its button is hidden once the controller is known to be one, and if it's pressed before then the download goes on as an ordinary one. It pauses the robot program (SIGSTOP) while its logs download, so the download has the roboRIO's CPU and disk to itself, and lets it go again (SIGCONT) when the download ends, however it ends. Only when someone presses it, never an automatic download, and only when robot code's control word on NetworkTables (`/FMSInfo/FMSControlData`) says the robot is disabled and not on a field (FMS); if it can't be read, it isn't paused, and the download goes on as usual. The robot program is found over the download's SSH login (as lvuser, which runs it) by its executable: a program in /home/lvuser, WPILib's Java, or Python; only process ids go into the kill command, and each is checked stopped (state T) after pausing and running after resuming. A stopped process stays stopped only while it lives, so rebooting the robot, Restart Robot Code in the Driver Station or deploying code all start it again; if resuming fails (the connection's gone) the page says the code is still paused, with **Resume robot code**, and quitting the app tries to resume it first. Each step is in the transfer log. The explanations are on hover. **Recently exported logs** is below it; the data folder is in Settings.

Log Export's **Zip an event** card saves one team's logs from an event in one zip file, to hand to a teammate or keep (`src/shared/event-zip.ts`, `src/main/event-zip-service.ts`, `src/main/export/zip-writer.ts`). It defaults to the default team (as Reports and Signals do) and its newest event, and the official field matches: practice, qualification and playoff. The team (or **All teams**), event, kinds of match, logs not from a match recorded on the event's days (from the first day one of its matches was recorded to the end of the last), and whether each log's Hoot and Driver Station logs go in can be changed. A save dialog picks where (Downloads, named `MTTD-frc973-logs.zip`). Files keep their place in the data folder below one folder named for the zip, so the zip imports back to the same team and day. The zip is written a file at a time, deflated as it's read (zlib, so the window stays responsive), Zip64 where sizes or places don't fit in 32 bits, into a `.part` file renamed once done; Cancel stops it and removes what was written. Progress shows while it's written, then **Saved** with its size and **Show in folder**.

Log Export's **USB drives** card copies logs onto a drive, and Log Import's imports from one as soon as it's plugged in (`src/main/usb-service.ts`, `src/main/usb/`, `src/shared/usb.ts`, `src/main/log-library/usb-store.ts`).

**Finding drives** (`usb/drives.ts`), every 3 seconds, with nothing extra installed. On Windows, the drive letters D: to Z: (but the system drive) are checked each time, which is cheap, and only when they change is Windows asked, once, through PowerShell, which of them are removable or on a USB disk. A USB SSD is a fixed disk to Windows, so the second question is needed. On macOS, the volumes in `/Volumes` but the startup disk; on Linux, what's mounted in `/media/<user>`, `/run/media/<user>` or `/media`.

**Copying to a drive.** The logs are picked by event, kind of run (practice, qualification, playoff, or not a match) and how many days ago they were recorded, then copied with each session's Hoot and Driver Station logs into a `GreybotsDiagnostics-logs` folder on the drive (or in a folder picked). Below it they keep the data folder's layout, `logs/frc<team>/<day>/<source>/<file>`, so an import on another computer finds the team in the path and files each log where it was here. A file already on the drive at the same size is skipped, so copying again only adds what's new. Each file is written beside its place and renamed into it when whole, so a drive pulled out leaves no half logs, and keeps its last-changed time. The room needed is checked before anything's copied. Each file is copied by the system's own file copy (CopyFile on Windows, what Explorer uses): copying it ourselves crawled on a USB stick, which Windows writes to without caching. That copy runs in a process of its own (`workers/copy-files.ts`, an Electron utility process), so **Cancel** stops it part way through a file: the process is ended, the file's part is removed, and the files done stay, so copying again carries on. The system's copy doesn't say how far it's got, so within a file the progress is estimated at the speed so far, never past its end; the speed and time left shown are only ever measured from files done. Files are copied smallest first, so there's a speed to show within seconds.

**Importing from a drive**, on unless turned off on that card (`usbAutoImport`). A drive seen for the first time, plugged in or in when the app starts, is looked in at its `GreybotsDiagnostics-logs` folder and its `logs` folder, where a roboRIO (and CTRE's signal logger) write to a USB stick. A drive with neither is left alone. Its log files go through the same import as Storage's, with the drive's root as where a team in the path is looked for from, and the fallback team is Settings'. Only logs not already here are imported, however they got here (Log sync, above). One with the name or size of a log here is hashed to tell; the rest needn't be read twice. Files imported from a drive, or found to be here already, and files copied to a drive's root from here, are also remembered by their path on the drive and size (`index/usb-seen.json`), so a log deleted here isn't brought back by plugging the drive in. A file that couldn't be read isn't remembered, so it's tried again next time a drive is plugged in. Importing waits while someone's importing or copying to a drive by hand. When it's done, the system shows a notification.

ssh2 has two optional native add-ons (faster ciphers and CPU detection). The build leaves them out (`electron.vite.config.ts`) and ssh2 uses its plain JavaScript code, so there's still nothing native to build for each system.

## Signals

One signal layer serves log review, live view, and automated tests (#92), so a dashboard works with any of them. The Signals page plots it from offloaded data logs.

**The Signals page.** The chart is the main part, with the log's signals beside it. It's framed, as reports' charts are, so it's plain where scrolling zooms it and where it scrolls the page.

- **Picking a log:** newest first, by when each was recorded: the time in its name, unless that's days away from the file's time on the robot (kept in the offload index), as when a Hoot log is named with the roboRIO's unset clock (`2024-12-18`). Then the robot's time (`trustedTime`, `src/shared/offload.ts`). Downloaded files keep the robot's time as their own.
- **Filtering the list:** a **team** (starting at the default team in Settings until another, or all, is picked), an **Event** (from the match in each log's name, e.g. MTTD) and **Real matches only** (practice, qualification and playoff matches: logs FMS named; Driver Station logs on their own don't say, so they're left out). Kept between visits. The open log stays in the list either way. `src/shared/log-filter.ts`.
- **Deleting a log** (🗑 beside the list, after asking): its data log, Hoot logs and Driver Station logs go to the Recycle Bin (the Trash), and its notes, cached Hoot exports and index entries are removed. A Driver Station log another log also has is kept. Nothing remembers what was deleted, so a log still on the robot comes back with the next download.
- **The signal list** is one tree of the signals' own paths. A folder holding only one folder is shown as one (`Robot / robot`), each folder shows how many signals it holds, and the filter opens everything that matches; a folder can still be closed while filtering, until the filter changes. The top level starts open. Signals with no values in the log aren't listed unless **Show signals with no values** is on, and a short note under the list says how many are hidden, with **Show** (why, on hover): DogLog writes a value only when it changes, so in a continuation log (Team 9973's mttd Q30.2) a motor sitting still can have an entry and no values at all.
- **Adding signals:** drag a signal onto the chart. While dragging, there's a drop zone for each axis (L1, L2, … and R1, …), for a new left or right axis, and for the top and bottom bands (only the bands, for text). The zone under the pointer is highlighted. Clicking a signal adds it to L1. **Right-clicking** one (in the list) opens a menu of where it goes: each axis, with its units and a tick by the one it's on, a new left or right axis, a band above or below the chart, or off the chart.
- **Axes:** L1 is next to the plot and L2 outside it, and the same on the right. Each axis fits the values of its signals in the span shown, and is labelled with their units. An axis with nothing left on it goes away.
- **Bands:** text signals (subsystem states) are drawn as bands of labelled spans in the signal's colour, above the plot or below it. Any other signal can go in a band too, to show a number as states: a 0/1 flag as false/true (true darker), or a mode number. A value repeated is one span.
- **Under the chart:** a list of what's plotted, with each signal's colour, its axis or band (changeable, including to a new axis), and its value: the latest while following live, otherwise at the right edge of the span shown. **Show** adds its min, max or mean over the span shown; the choice is kept between visits. Four signals show before the list scrolls. Rows can be dragged onto the chart to move them. The eye beside each hides it from the chart for now (and an axis left with nothing shown goes too); it stays in the list with its value.
- **Values in the signal list:** each signal in the tree shows its value too, at the same moment as the list under the chart, a few times a second at most. They're read for just the rows showing (`readValues`). A Hoot signal's shows once it's been exported (plotted), since exporting is slow.
- **Room:** the sidebar can be hidden to a thin strip, and the log's details at its top folded away to give the signal list more room. Both are kept between visits.
- **Fitting to the match:** a log opened afresh is fitted to its match once its phases are known: from the start of auto to the end of the endgame after it, and 5 s either side (`matchFit`, `src/shared/events.ts`), so the minutes of the robot sitting disabled before and after, or enabled again in the queue (mttd Q47, ten minutes later), don't squash the match into a sliver. A log with no endgame (not a match) is fitted to every time it was enabled; one never enabled shows whole. **Match** beside **Show all** fits it again; a log returned to keeps its span, and a view saved with the match span uses the same fit.
- **Zoom:** scroll to zoom around the pointer, Shift+scroll to pan, drag across the plot to zoom to that span, and double-click (or **Show all**) to see everything. Zoom buttons do the same. Each change re-reads only the span shown, at about two points a pixel, so zooming in shows full detail.
- **Hover:** shows every signal's value at that moment (the last value at or before it).
- **Pinning a moment:** a click on the chart pins that moment with a dashed line, and its values stay in their own readout at the bottom of the plot while hover reads elsewhere (with how far it is from the pin) and, live, while the chart moves along. Once the moment's out of view, its readout keeps the values last seen. A click elsewhere moves it; its ✕ or Escape lets it go. Clicks and double-clicks are told apart from pointer-ups rather than the browser's click events, which don't fire while the chart redraws under the pointer (live).
- **Copying as an image:** the copy button (Material's two-sheets icon) puts the chart on the clipboard as a PNG, for pasting into a PR or a message: a caption naming the log and span, the chart (with any pinned readout), and a legend of every signal with its colour and value. It's drawn off screen (`src/renderer/src/chart-image.ts`): the chart's own SVG, with the page's styles copied onto it, on a canvas at twice the size for sharpness, with the caption, readout and legend drawn around it. So nothing on the page moves while it's made, and it's the same however the page is scrolled. The main process only puts it on the clipboard, and only a PNG.
- **Warnings:** opening a log warns when DogLog's queue filled up (its `QueueRemainingCapacity` reached 0), since DogLog drops values while it's full.
- **Colours:** up to 16 signals, in the reference palette's fixed order: its eight hues, then the same eight again, darker in light mode and lighter in dark (each at least 4.5:1 against its card). A signal keeps its colour while it's on the chart. Clicking a colour in the list under the chart picks another palette colour or any colour; the choice is kept by signal, between visits, so the signal gets it back when added again. Any colour picked is the same in both themes. Light and dark each have their own steps, validated against the card colours. Three of the light ones are under 3:1 against white, so every signal is also named in the list under the chart.
- **What's kept:** the log or live session open, the signals plotted (axes, bands, colours, which are hidden) and the span shown are kept going to another page and back, and saved for the next time the app opens (`src/renderer/src/stores/plot-store.ts`). Live sessions follow again when returned to. An earlier live run is gone once the app closes, so the newest log opens instead. Saving charts by name, and reports of several charts, are dashboards (#95).

**Reading data logs.** `src/main/signals/wpilog.ts` reads WPILib data logs (`.wpilog`, [format](https://github.com/wpilibsuite/allwpilib/blob/main/wpiutil/doc/datalog.adoc)) in plain TypeScript, with no Node or Electron. `structs.ts` decodes `struct:` values (Pose2d, team-defined structs) from the schemas the log carries: nested structs, fixed arrays, enums, and bitfields. A 15 MB log of about 1M values opens in about 250 ms. The log is held in memory whole, one at a time.

**The catalog** (`src/shared/signals.ts`, built by `src/main/signals/log-source.ts`) is built from what the log holds, not hard-coded, so team-defined subsystem metrics show up on their own. Each signal has:

- **A key:** the entry's name, such as `/Robot/robot/shooter/state`.
- **A subsystem:** the first path segment after container segments such as DogLog's `/Robot/robot/`, AdvantageKit's `RealOutputs/`, and `SmartDashboard/`.
- **A display name:** the rest of the path.
- **Its type and kind:** number, boolean, string, or other.
- **A unit:** from the metadata (DogLog's `unit`, NetworkTables' `properties.unit`), or from how the name ends (`MPS` is m/s, `Rot` is rot, `Deg` is °). Fields of WPILib's geometry structs have known units: a translation in m, a rotation in rad.
- **How many values it has:** DogLog creates entries that may never get a value.

Each numeric field of a struct, and each element of a numeric array (up to 32), becomes its own signal, keyed by path: `…/pose/translation/x`.

**Time series.** `read(key, { start, end, maxPoints })` gives times in seconds from the log's first value, and values as numbers (booleans are 0 and 1) or strings. It also gives min, max, and mean over every value in the range. Past `maxPoints`, it keeps each stretch's smallest and largest value, so spikes and dips still show. When the log has DataLogManager's `systemTime`, the catalog also gives when the log started by the clock. Live signals (below) offer the same `catalog()` and `read()`.

**Values hold until the next one.** WPILib's log entries, which DogLog writes through, skip a value equal to the last one, so a signal only has a record when it changes. A motor stopped at 0 for five minutes is one record. So:

- the chart draws every signal as steps, with the last value held to the end of the log;
- stats count the value carried into a span from before it;
- the mean is weighted by how long each value held, not by how many times it was logged.

Few records for a signal usually means it rarely changed, not that data is missing.

**Built-in groups.** Power, CAN / motor controllers, Robot performance, and Drivetrain, with the metrics listed in the requirements (§3.2), are found by name patterns (`builtInGroups`), so no robot code is assumed. They were tuned on team 973's logs (DogLog, CTRE swerve). A log summary carries them for dashboards and match summaries (#95, #97); the Signals page lists signals by path instead.

**What's not in data logs.** Team 973's data logs carry battery, CAN bus, rails, CPU temperature, gyro, poses, and module targets. Motor temperatures, currents, and faults are in the CTRE Hoot logs (below).

### Sharing an offline Signals view

With a WPILOG open, **Get Share Link 📋** copies the current chart layout,
active tab, event filters, time range and pin. Send the WPILOG separately
if the recipient doesn't have it. Anyone with the link can read the view
settings, including signal names. The link omits file paths, notes and log data.

Paste the link into **Go To Share Link 📋** or open it with the installed app.
Diagnostics looks for a local WPILOG by size and SHA-256, so renaming a file
is fine. **Locate WPILOG…** checks and imports a copy if needed. Companion
files and custom models must be available separately.

The app reads a compressed versioned snapshot from the `#view=` fragment of
a `greybots-diagnostics://open/` link. Pasted HTTP(S) links with the same
fragment work offline too. Diagnostics never visits their addresses.

## CTRE Hoot logs

Hoot logs (`.hoot`) are CTRE's format for what Phoenix devices report: TalonFXs, CANcoders, and the Pigeon, with about 110 signals per TalonFX at up to 250 Hz. They're read with CTRE's **owlet** tool, which converts them to `.wpilog` for the signal framework. AdvantageScope reads them the same way (`src/main/electron/owletInterface.ts` there).

**Getting owlet.** CTRE's licence says owlet "may be re-distributed only with expressed permission from the Company", so it isn't in our installer. Instead, each computer downloads it from CTRE:

- **Accepting the licence:** on the Settings page, the person accepts [CTRE's licence](https://raw.githubusercontent.com/CrossTheRoadElec/Phoenix-Releases/refs/heads/master/CTRE_LICENSE.txt). That records `ctreLicenseAccepted`, which only this step can set.
- **What's downloaded:** CTRE's index (`https://redist.ctr-electronics.com/index.json`) lists builds, each checked against CTRE's SHA-1. The app gets the newest build for each stable *compliancy*, and for any compliancy the Hoot logs here need. A Hoot log can only be read by the owlet of the compliancy that wrote it, recorded in the log's byte 70.
- **Where it goes:** the app's per-user folder (`owlet/`). From then on it works offline.
- **Updates:** the app checks CTRE for newer builds at start and every 6 hours.

**Exporting only what's plotted.** Converting a whole Hoot log is too big: 52 MB of Hoot became 1.09 GB of `.wpilog`. Instead (`src/main/hoot/`):

- **Signal list:** `owlet --scan` lists a log's signals (about a second), and `--check-pro` says whether it has a Phoenix Pro device. Without one, owlet only exports some signals, and the Signals page says so.
- **Plotting a signal** exports just that signal (`-s <ids>`): about 6 s for a 52 MB log, since owlet reads the whole log each time. Signals asked for within 250 ms of each other share one export. Progress shows on the Signals page.
- **The cache:** scans and exports are kept under `results/hoot/<hash of the log's path>/`, with a `manifest.json`, and start afresh if the Hoot log or the owlet changes. The folder names are short on purpose: owlet can't write past Windows' 260-character path limit, and Hoot log names are long.
- **One owlet at a time:** each run reads a whole log.
- **Cut-off logs:** a Hoot log whose end is cut off (the robot switched off while logging) makes owlet fail after writing everything before that. That output is used, with a note.

**Sessions.** The Signals page's log list is of sessions: a data log and the Hoot logs from the same match or time. A Hoot log goes with the data log of the same robot and match, or, outside a match, the one whose name time is within 2 minutes of its own. Hoot logs with no data log are sessions of their own. A Hoot log's signals sit under `Hoot rio` or `Hoot CANivore 17E61D98` in the signal tree. The name is the same in every match, so a chart keeps its signals when the match changes.

**One timeline.** Hoot times count from when the Hoot log started; data log times from when the robot program started. Team 973's Q39 logs were 27 s apart. Each Hoot log is put on the data log's timeline (or, without one, the first Hoot log's):

- **By the first enable:** the Hoot log's `RobotEnable` against the data log's first enable signal (`DS:enabled`, `DriverStation/Enabled`, or code's own `isAutoEnabled` / `isTeleopEnabled`).
- **Precision:** a few hundredths of a second, as close as the robot code logs its enable. On Q39, both Hoot logs came out at +16.27 s, and a motor's current rises at the same moment as the enable in both logs.
- **By the file names' times**, to the second, if either enable is missing, or if the two methods disagree by more than 2 minutes (different enables).
- **On screen:** the Signals page says which method was used.

A Hoot signal's type and unit come from owlet's export, so the list guesses them from the name until the signal is first read.

## Live signals

The Signals page's list starts with two live sessions: **the robot**, and **a simulator on this computer**. Either shows the signals robot code publishes to NetworkTables as they change, on the same chart as logs. From any page, **Ctrl+K** opens the robot's and **Ctrl+Shift+K** the simulator's, unless changed in Settings. DogLog publishes everything it logs under `/Robot`. `src/main/live/`:

- **Connecting:** the robot's addresses (the same as Check connection) are tried at once on port 5810, and the first in order that answers is used. A simulator is `127.0.0.1`. Until one answers, the page says so and keeps trying every 1.5 s.
- **The protocol:** NetworkTables 4 (`nt4-client.ts`), over Node's own WebSocket, with a small MessagePack reader (`msgpack.ts`). It asks for every topic and every change (`all`), not only the latest each period, so nothing between two reads is missed. NT4 version 4.0 is used rather than 4.1, which needs WebSocket pings Node can't send; a dead connection is found by time sync replies stopping for 6 s instead.
- **Time:** seconds since connecting, by the robot's clock (NT4's server time). A value set before connecting starts at 0, since that's what was holding.
- **What's kept** (`live-source.ts`): the last 10 minutes of every topic, and the value still holding before that. Struct values are decoded with the schemas the robot publishes under `/.schema/`, and struct fields and array elements are signals of their own, as in a data log.
- **Dropouts:** what was kept stays through a dropout, and the connection comes back on its own. The signal list stays as it was, dimmed and marked stale, with each signal's last value.
- **A new run:** if the robot's clock went back (robot code restarted), a new run starts on a new timeline. Until it's had 1.5 s to say what it has, the last run's list stands (with the new run's signals added as they come), so the list doesn't empty and refill.
- **Letting go:** the window asks for the connection's state ten times a second while it's showing a live session. When it stops for 15 s (another page, another session, closed), the connection is closed.
- **Earlier runs:** a run isn't thrown away when a new one starts or the connection is let go. The last three are kept, until the app closes, as **Earlier live runs** in the log list: any signal in them can be plotted after the fact, as from a log, before the robot's logs are pulled. Coming back to a robot whose clock carried on (it wasn't restarted) picks its run up again.

**Following.** While live, the chart shows the last 30 s up to now and moves along. Scrolling the wheel, or Zoom in and Zoom out, show more or less of the latest and keep following; **Show all** (or double-click) follows everything kept. Shift+scrolling back, or dragging across the chart, holds it still to look at something; **Follow live**, or Shift+scrolling back to now, follows again. New signals appear in the list as robot code first publishes them.

**Testing without a robot.** Team 973's robot code runs in simulation (`./gradlew simulateJavaRelease` in the robot repo, with `ROBOT_SIM_NO_GUI=1` for no window) and publishes the same `/Robot` signals. Its `test/` tools enable it through the simulated Driver Station.

## Other plots

The Signals page's chart has tabs (#144): the line chart's, then one for each other plot open, in the same space. **+** at the end opens another (up to six): another line chart, a 2D field, the console, a pie chart, or the robot in 3D; ✕ on its tab closes it. The first line chart's tab is always there. Each line chart has its own signals and axes, and all of them share the span, the pin and the playhead: the one in play (shown, or last shown) has its signals in the store's `axes` and `traces`, so everything the chart does works on any of them, and the others keep theirs (`src/shared/line-charts.ts`). Clicking a signal in the list adds it to the line chart shown. A saved view keeps every line chart; reports draw its first. Each plot shows the moment the chart does (the pin, the playhead while playing back, or now when following live) over the span it shows, so the zoom buttons and playing back work on every tab. The tabs are kept with the chart (through other pages and restarts) and in saved views; a view saved before them leaves the plots as they are. Each has its settings, and a signal dragged from the list onto one is added to it. `src/shared/plots.ts`, `src/renderer/src/components/PlotTabs.vue`, `PanelView.vue` and `*Panel.vue`.

**Whole values.** A line needs numbers, but a pose is a struct and a trajectory a list of them. `readRecords` sends a signal's values whole (structs as their fields, arrays as lists) over a span, with the one holding at its start, at most 20,000 (the latest kept). A plot that shows the moment (the 3D robot, and the field's robots, points and trails) reads a window around it instead of the whole span (`poseWindow`): over a long span the 20,000 kept are only the latest, so playing a long log from the start used to show no robot. The window moves 30 s at a time, so playing back reads again every 30 s rather than every frame, and it is read again as the span moves while following live. Paths are still read over the span. Data logs and live sessions have them; Hoot and Driver Station signals don't. Poses are read from WPILib's `Pose2d`, `Pose3d`, `Translation2d`, `Translation3d` and lists of them, and Field2d's `double[]` (x, y, degrees for each).

**2D field.** WPILib's field images, by season (2022 to 2026; the season's picked from when the log was recorded), with where each field is in its image and its size from WPILib's JSON. WPILib's images are drawn from the red end, so they're turned 180° to put each element where WPILib's coordinates (and its AprilTag layouts) have it: the blue wall at x = 0. **Turn** turns the whole view 90° at a time. Each pose is drawn as a **robot** (a square of the robot's size with a coloured border, a fill as solid as chosen, and a mark at the front, with a trail of where it's been), a **path** (a trajectory's poses; for one pose, where it went over the span), or **dots**. Pointing at the field says where that is in metres.

**Console.** What the robot code printed, over the span, with the line at the moment shown marked and kept in sight; clicking a line pins its moment. From a data log it's `console`, which WPILib's DataLogManager logs. Live from the robot, it's the robot controller's console (TCP port 1741, the same on a roboRIO and a SystemCore, as the Driver Station and RioLog get it; `src/main/live/net-console.ts`), added to the live session as `console` so the same plot works on both. A simulator has none. Errors and warnings are coloured; lines can be filtered and copied.

**Pie charts.** Over the span shown, either each number's share of their total, or how long one signal held each of its values (time in each state, mode or zone; the value carried in from before the span counts). Shares are of the numbers as they are (their means times the span: amp-seconds for currents), or of **energy**: each current times a voltage, added up over time, in watt-hours, with the average power (the same as reports' energy pies; the voltage is one signal, the battery's, or each current's own `…Voltage`). A slice is a signal, or a named group of them added up (a subsystem's motors), up to 24, with a total under them. A pie can be named, for its tab. Shares' slices take the palette's colours in a fixed order by slice, so they don't change as the span moves; past the palette, the smallest are grey, each still its own slice. States past eight are folded into Other. The **Energy** starter view has the battery on the chart and energy by motor and by subsystem in two pie tabs.

**3D robot** (three.js). The robot's pose (a `Pose2d` or `Pose3d`) places it on the season's field, or a plain grid. Its model is a folder as AdvantageScope keeps them, so a team's models work in both: `config.json` (`rotations`, applied in order, then `position`, to stand the model on the field the WPILib way; and for each moving part, `zeroedRotations` and `zeroedPosition`), `model.glb` (the robot) and `model_0.glb`, `model_1.glb`, ... (the parts, posed by a `Pose3d[]` signal relative to the robot). **Add a model** copies a model's folder into the data folder's `models/`; with none, a box the size of a robot shows. Drag to turn the view, right-drag to move it, scroll to zoom; **Follow** keeps the robot in the middle. The field and the 3D view can be copied as images.

## Log review

The Signals page is also where a log is reviewed (#94): what happened in it is found, marked along the top of the chart, and listed under it.

**Events** (`src/main/signals/events.ts`) are found by the signals' names, the way WPILib, DogLog, AdvantageKit and CTRE log them, so they turn up for any robot without the app knowing its code:

| Kind | From |
| --- | --- |
| Enable and mode | The Driver Station's own record (`DS:enabled`, AdvantageKit's `DriverStation/Enabled`, or a Driver Station log), else CTRE's `RobotMode` in a Hoot log, else robot code's own flags (`isAutoEnabled`, `isTeleopEnabled`) |
| Brownouts | `.../BrownedOut` true; a Driver Station log's brownout flag. With the battery near the brownout voltage the flag goes on and off every tenth of a second or so: on and off within 2 s is one brownout, which says how long it was browned out in all and how many times the flag came on (mttd Q19: 8 brownouts, the flag on 156 times, 19 s browned out). A report's summary counts brownouts so (`brownoutCount`), the same one in the data log and a Driver Station log once |
| CAN | `CANBus/ReceiveErrorCount` and `TransmitErrorCount` above 0; `OffCount` and `TxFullCount` going up; a Hoot log's `CANBusIsUp` false. The CANivore's (a signal named for it, or its Hoot log) are all errors |
| Device faults | Every CTRE device's `Fault_*` and `StickyFault_*` signals in the Hoot logs (`faultSeverity`). Current limits (stator and supply) are information, routine: the motor doing as it was told; so are a motor controller's or CANcoder's sticky faults (the fault itself is listed while it happened). Otherwise a motor controller's (TalonFX, ...) are warnings: motors fault often and the robot carries on. The Pigeon's are errors, sticky or not: everything is driven and aimed by its heading. Any other device's (a CANcoder) is an error while it's set; another device's sticky fault is a warning (it stays set until cleared, so says only that it happened, maybe before the log) |
| Loop overruns | "Loop time of … overrun" in the console |
| Network | NetworkTables clients leaving (console); the Driver Station going away (`DS:IsDSAttached` in a Hoot log); a Driver Station log's robot lost (an error if it was enabled) and a poor link while enabled (half the packets lost, or a 100 ms trip) |
| Alerts | WPILib Alerts (`Alerts/errors`, `warnings`, `infos`) and DogLog's faults, from when each appears until it goes |
| Console | Other `Error` and `Warning` lines, and the errors and warnings in a Driver Station's `.dsevents`; ones that differ only in numbers or past their first 40 characters are one event, titled with `#` where the numbers differ |
| Subsystem states | Text signals named `state` (or `currentState`, `wantedState`, ...): each change, titled with the subsystem (the name above it) and the new state |
| Driver input | Booleans under a controller (`driverStick/`, `operatorController/`, `joystick0/`, ...), each from press to release; WPILib's and AdvantageKit's joystick button bits |

- **Merging:** the same event less than 2 s apart is one, with a count and its span (overruns loop after loop, a fault that flickers).
- **Severity:** errors (red), warnings (amber) and information (blue); notes are purple. The list can be filtered by level (Errors, Warnings, Info, each with its count) as well as by type; notes show by their type alone. Both are kept between visits. Information other than enables, states and driver input is routine (current limits, Team 973's Q39 had hundreds): hidden unless **Routine too** is ticked.
- **Many and ordinary:** subsystem states and driver input are listed only once their kinds are picked (Q39 has 323 state changes and 44 presses). Which subsystems and buttons matter to a team comes with dashboards (#95).
- **Hoot logs:** device faults need owlet to export about 450 signals from each Hoot log, which takes about 12 s the first time a log is opened (once for both of a match's Hoot logs, kept like any export). Until then the list says it's still looking; everything else shows at once.

**Match phases.** Auto and teleop are where the robot was enabled in each mode; in a match (a match name, or FMS attached per the Hoot log), the last 30 s of teleop is the endgame (`endgameSeconds` in `src/shared/events.ts`, 2026's game). They're shaded behind the chart, and times show with the phase clock ("Teleop 1:05").

**Moving about.** Clicking an event (in the list, or its mark on the chart) pins its time and brings it into view. **Previous** and **Next** (or `[` and `]`) step through the errors and warnings shown, from the one picked, the pin, or the edge of the span shown. Which kinds show is kept between visits.

**Field heatmaps.** A pose on the 2D field can be drawn as a **Heatmap** (`src/shared/field-heat.ts`), a point cloud over the span shown: a point for each sample, where the pose was then, weighted by time spent there, by a counter's rise there, or carrying a signal's value (its average there). Drawn, the points pile up in bins three pixels across, each spread a little over its neighbours (a small Gaussian), so where they're thick is a hotspot and a lone point is faint but there (`heatDensity`, `binShares`). The signal is picked beside it, or by clicking a number in the signal list while the field's tab is shown.

**Playing back.** Play (or Space) moves the pin through the log at 0.25× to 8×, and the chart moves along to keep it in sight. **The tape** (`TimeTape.vue`) under every tab is coloured and named by what the robot was doing (`tapeSegments`: disabled, auto, teleop, endgame, or enabled outside a match's phases), in two parts. A thin **overview** of the whole log has the span shown as a window: drag it to move the span, drag its edges to widen or narrow it, click elsewhere to move it there. Under it the **tape** proper, a strip of film, is the span shown, zoomed as the line chart is: scroll on it to zoom about the pointer (as gently as the line chart: by how far it scrolled), Shift+scroll to pan, double-click a phase (auto, teleop, endgame, a second either side) or a disabled or enabled stretch to fit it (again for the match, `matchFit`, or the whole log when there is no match; **Show all** for the whole log), right-click for a menu of the same, the teleop an endgame is part of, the match (`matchFit`) and the whole log (`tapeZoomChoices`). Reports' tapes do the same. The span is the line chart's, so zooming either zooms the other, and the field's paths and heatmaps follow it. Clicking or dragging on the tape (or the arrow keys, Shift for a second; + and - zoom) pins that moment, and the line chart's span moves to keep it in sight. There is one moment for the whole page: the line chart's pin, the field, the 3D robot and the console all show it, whichever tab it was picked on. With nothing pinned, the other tabs show the right edge of the span, and the tape marks that. The values under the chart are at the pin when there is one.

**Copying the events.** **Copy as image** puts the events listed on the clipboard as a PNG, the way the chart's copied (`src/renderer/src/events-image.ts`): a caption naming the log, the counts and which kinds are shown, then every event listed, not just those scrolled into view, so filter to what matters first. Past 200 events the rest are counted.

**Notes** are added at the pin (or the middle of the span shown), changed and deleted from the list, and kept in the data folder (`src/main/notes-store.ts`). The first line is the note's title. Live sessions and earlier live runs can't have notes, since they aren't kept.

**Min, max and mean of a range:** Shift+drag across the chart picks a range (shaded, with its length), and the stats columns are of it, read at full detail, until **use the span shown** or Escape (after the pin). Picking one shows the stats columns if they were off. A plain drag still zooms.

### Post-match monitors

Automatic checks over a log (`src/shared/monitors.ts`), run once per log's data log in a worker thread (`src/main/workers/monitors-worker.ts`, which reads the log itself; in the main process if the worker can't run), and again when its enabled and auto spans change (`sessionMonitors`, `signals-service.ts`). Each steps through the log every 20 ms within its gate, and raises an alarm when its condition holds for its persistence. Alarms are events of the kind **Monitors** (warnings; a surf near miss is information), so they show on the Signals page's events and chart, and count in reports' errors and warnings and the Reports cards' flags. Every bound is in `monitorSettings`:

| Monitor | Signal | Alarm | Persistence | Gate |
| --- | --- | --- | --- | --- |
| Paired-motor imbalance | stator current of 60/61 (intake rollers), 50/52 (intake arm), 58/59 (shooter); 40/41 are two mechanisms, left out | more than 30% and 10 A apart | 1 s | enabled, the pair running (either over 5 A) |
| Intake arm twist | `intakeArm/leftMinusRightMotorRot` | over 2.0 rotations | 500 ms | enabled |
| Intake arm skipping (an **error**) | each arm motor's `currentPositionMotorRot` | more than 5% past the configured hard stop (a soft stop, so a little past it is fine): the deployed end, 28.65 motor rotations (`HOMED_PRESET`, where homing drives the arm and sets its position), so past 30.08 | 100 ms | enabled |
| Swerve module outlier | each drive motor's current and velocity against the other modules' | over 2× their median (current also over 5 A) | 1 s | enabled, median commanded module speed over 1 m/s |
| Path tracking (position) | `driveWithTrajectory/X` and `Y Position Error` | over 0.3 m | 500 ms | auto; a value over 0.1 s old doesn't count (it's only logged while following a path) |
| Path tracking (heading) | `Theta Position Error` (radians: its largest is about π) | over 10° | 500 ms | auto |
| Wheel slip | how far each module's wheel turned (`Drive Motor/positionRot`) against how far swerve kinematics says it should have gone for how the robot moved, over the last second | wheel faster by over 0.5 m/s | 500 ms | enabled, moving |
| Wheel drag | the same | wheel slower by over 0.5 m/s | 500 ms | enabled, moving |
| Vision pose disagreement | each camera's own measurement (MegaTag2 for where, MegaTag1 for which way; under 0.5 s old, not (0, 0)) against the fused pose | over 0.5 m or 10° | 1 s | enabled |
| Surf detection | pitch and roll | over 8° | 150 ms | enabled, the fused pose in the pile zone |

The pose is logged about 5 times a second, so speeds are taken between samples at least 0.2 s apart; a jump faster than 6 m/s is a reset, not motion. Wheel slip and drag use swerve kinematics (`moduleSpeed`, `wheelGaps`): each module's expected travel is the robot's travel in its own frame plus its turn about its centre at the module's place (`monitorSettings.slip.modules`, from `RobotInfo`: mod0 front left, mod1 front right, mod2 back left, mod3 back right), so a robot spinning in place has fast wheels and no slip. They compare **travel** (each drive motor's position, read at the pose's moments, times `metresPerRotation`, DRIVE_GEAR_RATIO × π × WHEEL_DIAMETER_METERS) rather than speeds: the wheel speeds are logged only about as often as the pose, so a snapshot can't stand for a hard acceleration between samples, while a position includes everything in between. Fitting each module's place from the logs put each within a few centimetres of `RobotInfo`'s, and the logs' metres per rotation within 1.5% of the config's. The longest alarms (seconds, a diagonal pair, one slipping and one dragging) line up with surfs: the robot up on the pile, one corner's wheel in the air. They compare with odometry because vision moves the fused pose in jumps; comparing each camera's own estimator (`…LLOnly`) instead found mostly its drift between measurements.

**The intake arm skipping.** The arm can't really be past its hard stop, so a position read past it says its gears or belt slipped teeth. Through mttd and CAVEN1 it reads past it most matches while homing (driving into the stop, before homing sets the position right), by up to 9 rotations: it had skipped since it was last homed. Q47's right arm read up to 70 rotations past it, again and again; CAVEN1 Q39's right arm stayed about 5 past it for five minutes in closed loop, and Q51's arms and Q47's left stayed about 3.5 past it for minutes. The bound is `monitorSettings.armSkip`.

**Surfing** (the robot riding up on the fuel pile). A tilt with the fused pose in the pile zone (`surf.pile`, a guess for now: the fuel in the middle of the field) is confirmed within 0.5 s by wheel slip (a module unlike odometry, or the modules more than 0.5 m/s apart) or path error over 0.3 m and rising: a **surf**, else a **near miss** (kept apart: they show how close it came). Each is auto (with how many seconds in) or teleop, and says what explains it: the intake rollers' speed against target (roller bog), the commanded spin (in auto, from 1 to 4 s in), and the yaw kick (how fast it turned against how fast it was told to). A command it can't reach isn't a hit (autos ask for up to 2,500°/s and turn about 100°/s), so "hit?" is only marked when it turned more than told, or the other way, by over 150°/s. On CAVEN1 Q21, Q27 and Q39 it finds the auto surfs 1.7 to 2.5 s in, with 571 to 777°/s commanded.

### Vision System

For each camera the robot reads (`providers/llLeft` …), from the counters it logs, which only go up (`src/shared/vision.ts`): frames **used** (`data received`), **thrown out** (`rejected gyro not level`, `too spinny`, `needs init`, …, by why), **no targets** (`rejected no tags`) and **no sample data** (`rejected stale heartbeat`, `no data`); the share used of the frames it had targets in; a heatmap of the four over time (a cell a second, each as solid as its share of that second's frames; hovering a cell marks its second across every camera's rows and shows all of that column's counts in one readout, as the charts' hover does; clicking it pins that moment for the charts and the field below, and the moment pinned, from either, is marked down the heatmap). Under the cameras, two context bands: **Match** (auto, teleop, endgame, disabled) and **Field zone**: the alliance's own zone, the neutral zone or the other's, and left or right as its drivers see it (right striped). The alliance is taken from where the robot was when auto started (`allianceFrom`), since the logs don't record it; the zones end at each hub's line (`fieldZones`, 4.63 m from each wall: check against the game manual); and its measurements against the fused pose (average and largest distance), with the pose disagreement alarms. Each measurement is kept in the report (MegaTag 2's x and y, MegaTag 1's heading where it gave one, and how far each was from the fused pose), with the fused pose over the span, so the report draws two charts, **distance** (metres) and **heading** (degrees) from the fused pose, one line per camera, zoomed and pinned together. Below them, the field (`FieldCanvas.vue`, which the Signals page's field panel draws with too) at the moment pinned: the fused pose as a robot with its last two seconds behind it, and each camera's latest measurement (up to half a second old) as an outline in its colour, with a table of where each put the robot and how far off it was. Above the charts, **where each camera had valid targets**: each camera's frames used as a point cloud, a point for each rise of its counter where the fused pose was then (`validHeat`), overlaid on one field in the camera's colour on one scale, each camera shown or hidden by its button. Clicking either chart picks the moment; until then it's the largest disagreement, which is what the PDF shows. Reports made before this have no charts or field. On mttd P5 the cameras used 89 to 96% of the frames they had targets in.

### Driver Station logs

The Driver Station writes a `.dslog` while it's open (a record every 20 ms) and a `.dsevents` beside it (`src/main/signals/ds-log.ts`). Both are version 4: a LabVIEW time, then big-endian records.

- **Signals:** trip time, packet loss, battery voltage, roboRIO CPU, CAN use (and Wi-Fi and bandwidth when the Driver Station fills them in, which it only does on a field), each while the robot was there; and as flags or a band, whether it was there, enabled, the mode, brownout and the watchdog. They're under **DS log** in the signal list.
- **What's not read:** each record ends with power distribution data (33 bytes for a CTRE PDP), whose packing isn't documented and couldn't be checked; its length is skipped. Other types (REV's PDH) are measured from the file.
- **Dropped packets:** a record with nothing from the robot is usually one packet that didn't arrive, many times a match. Up to 0.25 s of them takes the record before's mode, so a match isn't split into hundreds of enables; past that, the robot was lost.
- **.dsevents:** the robot's errors and warnings (with where they came from: a CTRE device's name and bus heads the message, so each device's are their own), its printed lines, and the Driver Station's own coded messages, less the ones a DS log says already (lost communication, 44004) or that say nothing (time since boot, radio detection). It writes them down every 2 s or so, so repeats up to 5 s apart are one event. "FMS Connected: Qualification - 12" makes it a match, for the endgame. With a data log that has the robot's console, the robot's messages here (a copy) are left out.
- **Which logs:** only ones a robot was connected to (most are the Driver Station open with no robot). One goes with a data log of the same robot that started while it was being written, or within a minute before; the rest are sessions of their own ("DS log only"), listed in a group of their own below the other logs: Team 973 has 170 of them. Each is read whole once and kept by size and time.
- **Lining up:** by the first enable in both, if that's within 120 s of what the clocks say, otherwise by the clocks (the data log's `systemTime` against the DS log's own start). With a data log, the DS log doesn't stretch the timeline (it runs while the Driver Station's open, often many minutes either side), and only its events in the timeline are listed.
- **Checked:** against Team 973's DS logs (297, 2024–2026: practice and the pit, none on a field) and a copy of one shifted onto Q39 to test pairing. A real match's FMS line and a REV PDH log weren't available.

## Reports

Reports are made quickly from matches and tests (#148). Their parts are kept in the library (`src/shared/library.ts`), checked and cleaned whenever they're read or received (`library-check.ts`).

**Saved views.** **Views** on the Signals page saves the chart as it is (its signals, axes, bands, colours, which are hidden, and which kinds of event show) by name, with the span it shows: the whole log, or the match, autonomous, teleop or endgame. Bringing one back works on any log, and live. The list puts first the views whose signals are most here ("4/5 here"), and finds them by name or by any part of a signal's path.

**Finding signals** (`src/shared/signal-match.ts`). A view or template names signals as the log it was made from did. In another log each is found, in order:

1. by the same name;
2. by the same end of the path: the most trailing parts in common, if no other signal has as many, and at least two (unless the name is one part). Simulation logs `/Robot/robot/drive/speedXMPS` for what the robot logs as `/Robot/drive/speedXMPS`; that's two parts in common, and found. `state` alone is everywhere, and isn't.

**Robot mappings** were dropped (November 2026): they were slow to work through and not used. Signals are found by name and path end only. Mappings already saved in a data folder or the team's library stay there unread.

**Report templates** say what a report is of and what it shows:

- **Of:** the whole match (first enable to last, or the whole log without one), **while the robot is enabled** (every span it was enabled in any mode, merged across drops of up to 2 s; not the time it sat disabled), autonomous only, teleop only, or wherever chosen signals all hold (a test mode: `isTestEnabled` true, say).
- **Sections:** headings and text; a summary (the log, the span, the phases, errors, warnings, brownouts, the battery's lowest and average); charts, copied in from saved views (with the view's span when the log has that phase); stats tables (min, max and mean over the span, weighted by how long each value held, across all its stretches); pie charts, of each slice's share of the total over the span (a slice is a signal, or a named group of them added up: a motor's supply current, say, or a subsystem's motors), either of the signals as they are (their averages times the span: amp-seconds for currents) or of **energy** in watt-hours: each current times a voltage, each held until its next value and added up over time, with the average power beside it. The voltage is one signal for all (the battery's), or each current's own supply voltage, the signal beside it named `…Voltage` for `…Current`, as TalonFXs log theirs in Hoot logs; events, of chosen kinds, errors and warnings only or not; **monitors** (their results: each one's alarms, or that it found none, or that the log hasn't its signals), all of them or those chosen; and **vision system** (see Vision System below); and **symmetry** (`src/shared/symmetry.ts`): pairs of signals that should match, a mechanism's left vs. right motors, or a command vs. its feedback (a target vs. the speed reached), each with both means, the first less the second on average, how far apart on average (and as a share of the larger mean) and at most (with when), and how long they were compared. Each value is held until its next, as the chart draws them. A pair can be compared only while either is above a threshold (a roller pair at 0 A isn't alike, just off), by size (motors facing each other run opposite ways), and only while a state signal has a value: the flywheel's, kickers' and rollers' targets are worked out even while they're off, so they're held to them only in `ClosedLoop`.
- A template can be for one robot only. Made from a report (**Make a template from it**), it's the template the report was made from, as it was then.

**Phase times in a report** ("Teleop 1:38 remaining" or "Teleop 0:42 elapsed", in its charts' readouts and tapes, event times and tables) follow a **Remaining | Elapsed** switch in the report's head: a match's report starts on remaining, as the match clock counts down; any other log's on elapsed (`defaultClockMode`). Remaining is rounded up, as a countdown shows it. A PDF uses the default. The Signals page shows elapsed, with no word.

**Charts in a report** are framed, so it's plain where scrolling zooms the chart and where it scrolls the page, and each has the Signals page's tape under it (the phases; drag, widen or narrow the span shown; click to pin a moment), as do the Vision System's distance and heading charts (not in a PDF). Each signal in a chart's legend says which axis it's on (L1, R1, or Band ↑ or ↓), with its units on hover.

**Reports** (`src/main/reports.ts`) are made by hand (Reports → Run a report, or a card's run button) or by auto reports. Making one waits for Hoot logs to line up and for their faults, then reads everything it shows once and keeps it: each line at about 1200 points. A report says what it couldn't find. Every report starts with its **problems**: the errors and warnings in its span that its own sections check (`reportProblems`). Those are the events its events sections list (of the kinds each picks), and the alarms of the monitors its monitors and vision sections show; its summary counts the same. So the Vision System report flags only the cameras, and the log's device faults (the Hoot logs', the robot code's, the Driver Station's) and every monitor go to the reports that list the log's errors and warnings: the Match Report, Match Review and the match-phase ones such as Autonomous. An events section of every kind lists every kind but the monitors' alarms: those are only in the reports with a monitors or vision section that shows them (tick Monitors to list them anyway), so a wheel slipping isn't in every report's errors. An events section can be **power only** (`isPowerEvent`): the battery's problems, brownouts, and faults, alerts and messages about the battery, its voltage sagging (undervoltage, supply voltage, a bridge brownout) or a breaker. Power Analysis lists only those, not wheel slip, surfing, the cameras, current limits or CAN errors (on mttd Q4, 6 bridge brownouts where it had 163). One can be **Pigeon and CANivore only** (`isPigeonCanivoreEvent`): the Pigeon's faults and the CANivore's bus down, errors and buffer full; the Match Report has one, with the CANivore's use and buffer-full count, and a device health section of the Pigeon alone. A **device health** section (`src/shared/devices.ts`) lists CAN devices (`TalonFX-2, Module 0 drive, canivore`, a line each in the editor) and checks each is in its bus's Hoot log, logging all through the span (a sample of its `SupplyVoltage` at least every 3 s: every device on a bus pauses together for up to about 2 s at times), and without a fault while it's on. Any of those is an error, and so is a log missing or unreadable: the data log, or a Hoot log from a bus the devices are on (its devices are then said once, of the log). A device missing is an error of its own, not a signal missing (mttd Q4's CANivore Hoot log has no Pigeon). Current limits holding and sticky faults are listed as information. The **Device Health** starter lists the robot's 23 devices: the 18 TalonFXs (the intake rollers' on the roboRIO's bus), the four CANcoders and the Pigeon. Events sections further down list what's left (one of only errors and warnings isn't shown again). Reports made before this take their problems from their events sections. A pie with more slices than the palette has colours keeps the largest in colour and the rest grey, each still its own slice, all listed beside it. **Save as PDF** prints the whole report laid out for paper: drawn in a hidden window the width of a Letter page (`/print/report/<id>`, `PrintReportView.vue`), in the light theme whatever the app's, with tables ruled as printed ones are, sections and tables kept whole on a page where they fit, headings kept with what follows them, and the report's name and page numbers along the bottom. Nothing in the app's own window changes while it's made.

**Running reports on many logs.** Run a report (Reports tab) runs one template, or all of them, on the logs selected from the list below it: tick each card, or narrow the list with the filter and **Select all N shown**; **Deselect all** clears the selection (including logs the filter now hides). **All templates** (the default) runs every template that applies to each log's robot instead of one. Reports a log already has are left out unless **Regenerate reports a log already has** is on; when some are, a **Regenerate N existing** button beside Run turns it on, and the Run button says how many it regenerates ("Run 12 reports on 3 logs (8 regenerated)"). A regenerated report replaces the one before. A log's reports run at once, three logs at a time.

**Reports by log.** The Reports tab lists logs as cards, full width, newest first (`src/shared/report-cards.ts`). Each card has the log's match (or name), when it was recorded, its robot, and its reports, each a link by its template's name ("Autonomous", not "Autonomous · mttd P5, Nov 6, 7:09 PM": the card shows the match and time) that opens the report. Flags at the foot of the card count the errors (red) and warnings (amber) its reports found, each problem once however many reports found it, with their titles on hover. A grey flag says how many signals its reports were missing. Errors and warnings are kept in each report's summary (`ReportSummary.problems`), so the list doesn't read whole reports. The cards can be filtered by a search (the log and its reports' names), a **team** (the default team in Settings until another, or all, is picked: Team 973 and Team 9973, say; `cardRobots`), an **Event**, **Real matches only** and **Only logs with reports**; that last is on by default, so the page opens on the logs that have been analyzed. A log missing reports has a button at its card's top right, always in the same place: **Run 3 reports**, or **Run 2 more** when it has some, with **Signals** beside it, which opens the log on the Signals page straight from the list. It runs one report from each template that applies to the log's robot and hasn't made one for it (`missingTemplates`), all at once, and several cards can run at once; the card fills in as each is made. Clicking a card opens that log on its own: its reports with each one's flags, every error and warning with which reports found it (each once, with a ×N chip when found more than once, `groupProblems`: the reports themselves list each with its time; the flags' hover text groups them the same way), **Open in Signals** (which opens the Signals page with **← Back to reports**, back to where it was opened from), the run button, and **Re-run all N reports**, which runs every template that applies to the log again, replacing the reports it has. **← Back** and the trail above (Reports › log › report) go back; each step in is a step in the history, so the mouse's back button works too. A log that's been deleted keeps a card (dashed) while it has reports. 60 cards show at a time, then **Show more**.

**Auto reports** (Reports → Auto reports, headed Auto report generation; they're `pipeline`s in the code and the library, which keeps saved and shared ones working) run reports on new logs by themselves. After a download or an import, the logs that weren't there before are matched against each auto report that's on: offloaded, imported or both; these robots (or any); these kinds of match, or logs that aren't one (or any). Every template runs (one saved for one robot only on that robot's logs): which ones isn't chosen. Each report says it's by "Auto report: <its name>". They run in the background, a log's reports at once and three logs at a time (the main process keeps the three logs used last open, so reports on them don't take turns loading); **Lately** on the Auto reports tab lists what they ran or why they couldn't. An auto report can also be run by hand on any log.

There's **one auto report configuration** (`theAutoReport`: the first made; libraries from before could hold several, and the others are kept but not run). Its tab is the configuration itself, saved as it's changed: an **On** switch (orange when on, grey when off), which new logs (downloaded, imported), **when several new logs come at once** (a backlog after a long time away: run on all of them, on the newest only, or not at all), which kinds of match, and which robots. It runs every template. Choices are pills, orange with a tick when picked. **Run it now on** runs it on any one log.

**Progress and cancelling.** While reports run (Run a report, a card's run button, auto reports, or reports run again after a log grew), a panel at the top of the Reports page adds them all up: a bar, "N of M done", what's running now, and **Cancel**. Cancel stops everything: what hasn't started doesn't, and each report already running stops at its next step (waiting for Hoot logs, exporting signals, each section) without being saved (`cancelReports`: each report notes a count when it starts and stops once it changes). Reports already finished are kept.
**Where reports are kept, exporting and importing.** Each report is a JSON file in the data folder, `reports/<id>.json`: the template as it was, the log's label, robot and match, the spans, the data its charts and tables read, and the errors and warnings it found, so it shows without its log. **Export all reports** (Reports by log) asks for a folder and makes `Diagnostics reports <date time>` in it: a PDF of each report ("mttd Q12 - Match Review.pdf", drawn as Save as PDF draws one), each report's JSON under `reports/`, and a README. **Import reports** reads report JSON files back (from an export, or another computer's data folder): each is checked (`isReport`, `src/shared/report-files.ts`) before it goes in the data folder; one already here is skipped, and a newer run of the same report replaces an older one.
**Logs that grew, and one report of each.** A log still being written when it was downloaded (the robot's active log) is pulled again once it has grown, at the next download. Its reports then run again from the template each was run with, after what's held of its files in memory is dropped (`rerunReports`; listed in Lately as "Run again (the log grew)"). Only the newest report from each template for each log is kept (`duplicateReports`): running one again replaces the one before, and duplicates already there go when the list is next read.

**Starters.** **Add the starters** (Templates) adds a view for each of #95's starter dashboards (Pit Health, Drivetrain, Shooter, Electrical, Match Review, Controls Debug, Automated Test, Battery Health); the **Path Tracking** view (X and Y position error, and heading error, in auto); six templates: **Match Report** (now with every monitor) (Pit Health, Battery Health and the mechanisms together: is the robot ready for the next match?), **Match Review**, **Autonomous** (with path tracking error: the chart, stats, and the path and surf monitors), **Vision System**, and **Power Analysis** (each motor's and each subsystem's share of the energy drawn while the robot is enabled, in watt-hours: from the robot code's supply currents times the battery's voltage, and again from the Hoot logs alone, each TalonFX's own supply voltage and current, its motors found by CAN id; on Q39 the two come to 52.0 and 50.9 Wh); and an auto report for qualification matches, off until it's turned on (`src/shared/starters.ts`). They're named as Team 973's code logs things, and have fixed ids, so adding them again adds nothing. A starter nobody has changed (by "Starter", and stamped with a starter's time: they're all midnight, UTC) is brought up to date each time the starter changes, when the app starts (`starterRevisions`, `outdatedStarter`): Power Analysis now covers only the time the robot is enabled; Autonomous and Match Report have the monitors. One someone has changed is left as they made it. Starters added since (`newStarters`: Path Tracking, Vision System, Device Health; then Network Connectivity, Intake, Shooter and Drivetrain, below, with their views) are put in a library that has the starters, once (`library/offered-starters.json` remembers), so one someone deletes stays deleted.

**The mechanism reports** (starters too):

- **Network Connectivity** (the match): every network event (the robot lost, a poor link, NetworkTables clients leaving, the Driver Station going away), a chart of the Driver Station's trip time and packet loss with whether the robot and its radio were there (`DS log/…`, `RadioStatus/Connected`), their stats with Wi-Fi signal and bandwidth, and a chart of those two (the Driver Station only fills them in on a field). Its errors are the network's.
- **Intake** (while enabled): the intake monitors (skipping, twist, both pairs' imbalance); the arm's left vs. right (position; stator and supply current while running); a chart of both arm motors' position against the target, and their current; the rollers' left vs. right (current and speed while running); their chart; and the rollers' speed, command vs. feedback, in closed loop.
- **Shooter** (while enabled): the flywheel's and both kickers' command vs. feedback in closed loop; charts of each (target, speed, current, at speed, state); the speed error stats; the flywheel's leader vs. follower (current and speed while running); and the shooter pair monitor. On mttd Q35 the flywheel was 1.6 m/s off its target on average in closed loop, the kickers under 0.7.
- **Drivetrain** (while enabled): each module's drive speed and angle, command vs. feedback, a chart of each module (speed on the left axis, angle on the right), and the swerve outlier, wheel slip and wheel drag monitors. The angles are the steer motor's rotations, logged about 5 times a second, so turning shows a gap of a few tenths of a rotation that's only the samples' timing: compare the modules with each other.

**Sharing with the team** (`src/main/cloud-sync.ts`). Signed in to a greybots-apps account (Settings → Team account), the library is kept the same as the team's in Supabase (`DiagnosticsLibraryItem`, `supabase/migrations/20261101120000_diagnostics_library.sql`). Reports and notes aren't shared.

- **Who:** Diagnostics has its own role (`diagnostics_role`), given on the People page like the others, and started at each person's Preflight role. Observers get the library; members and above add to it and change it; only leads and admins delete shared items. The database enforces all three.
- **When:** at start, a few seconds after any change, every five minutes, and on **Sync now**.
- **How** (`src/shared/library-sync.ts`): an item in the cloud only is brought here; one here only, never synced, is sent; one here only that was synced before was deleted by a lead, and is deleted here; one changed on one side takes that side's copy, and one changed on both the copy changed last.
- **The session** is kept in the app's own folder, encrypted with the system's keychain where there is one. Supabase is reached from the main process only: the window's content security policy still allows no other site.

## Installers

`npm run dist:diagnostics` builds an installer for the computer it's run on into `apps/diagnostics/release`. The Diagnostics CI workflow does this on Windows, Linux and macOS for every change and attaches the three installers to the workflow run:

| System | Installer |
| --- | --- |
| Windows | `.exe` (NSIS installer, per user, no admin rights needed) |
| Linux | `.AppImage` |
| macOS | `.dmg`, for Apple silicon and for Intel |

Nothing is code signed. Windows shows a SmartScreen warning on install ("More info" → "Run anyway"), and macOS refuses to open the app until it's allowed under System Settings → Privacy & Security. Before broad macOS distribution, sign and notarize the app with a consistent Developer ID identity across releases. Unsigned builds can trigger repeated Keychain prompts for the account that syncs reports (`cloud-sync.ts`). Drive's sign-in doesn't use the Keychain. See [Electron safeStorage](https://www.electronjs.org/docs/latest/api/safe-storage).

## Left open

- **The rest of log offload** is [#140](https://github.com/Team973/greybots-apps/issues/140): coprocessor and vision logs, custom paths, more match association, Hoot conversion, and reporting to Preflight (#103). Clearing logs off the robot is #139.
- **SystemCore:** its robot program's output, from the journal (`robot.service`); and download speed over Ethernet and the radio.
- **A SystemCore's unset clock.** It has no clock battery, so before a Driver Station gives it the time it starts from the date built into its image (2025-10-13 in `2027.1.0-beta`) the first time, and after that from the last time it saved. A file's time can then be believable and wrong, by however long the robot was off, and nothing in the file says so. Leaving out the image's date alone would only help on a robot's first start, so no rule was added. Data logs aren't affected (they're named once the clock is set), but a Hoot log can be filed under the wrong day.
- **Hoot logs (#142):** the data log reader keeps an object per value, which is fine for single-signal exports (about 136,000 values each) but not for exporting many signals at once. Per-entry typed arrays would fix that.
- **Signals still to come (#92):** scaling (a value's multiplier or offset, set per signal).
- **The rest of the live view** is [#146](https://github.com/Team973/greybots-apps/issues/146): the metric groups of §3.2 as a default "Pit Health" dashboard (with dashboards, #95), and signals that aren't in NetworkTables.
- **The rest of log review (#94):** automated test steps as events come with the tests (#100); syncing notes to other computers with Preflight's data sharing (#103); picking which subsystems and buttons a team cares about with dashboards (#95); a DS log's power distribution currents, once their packing can be checked.
- **Reports (#148):** the Diagnostics migration is applied to the team's database, but sign-in and sync haven't been tried against it yet.
- **Other plots (#144):** the live console is only from a robot (a simulator's goes to its terminal). It's been tried against a SystemCore, not a roboRIO. The 3D robot's moving parts haven't been tried with a log that has them. Plots aren't in reports yet.
- **The index format.** Offload keeps one JSON file, and signals are read from the log each time it's opened. A store for computed results (match summaries, trends) comes with #97 and #98.
- **How this app and Preflight share data** is [#103](https://github.com/Team973/greybots-apps/issues/103).
- **Sign-in.** The app has none: it works with no internet and holds nothing private. If #103 syncs through Supabase, it will need the account link Preflight's kiosk mode uses.
- **Updates.** There is no auto-update; a new version is installed by hand from a CI run.
