# Log sync redesign

**Status:** proposed, nothing built. Written as a handoff for whoever does the refactor. The starting point is commit `20f62d8` on `diagnostics/log-library-drive`, where all 24 test files pass.

**Read first:** `docs/log-library.md` (what the user is promised) and "Log download" in `docs/design.md` (how robot downloads work).

## Summary

Logs move between four places: the robot, this computer, a USB drive and Google Drive. Today several timers each decide what to copy, and they share flags, a lock and each other's state. Replace that with:

1. **One state** in the main process: what the user wants, and what's known to be true.
2. **Observers**, one per place, that only report facts.
3. **One planner**, a pure function from state to the work that's needed, with a reason for everything not done.
4. **Workers**, in a queue per device, that do the work and report what happened.
5. **State pushed to the window**, instead of each page polling.

Any change to the state runs the planner again. Resuming after a replug, a restart or a failure needs no code of its own: the plan still has work in it.

This isn't an actor framework. Rules spread over actors' mailboxes would be harder to test, and "why didn't this upload?" harder to answer, than one function.

## What's wrong now

- **Timers that drive behaviour.** `offload-service.ts` looks for the robot every 10 s, with a 60 s listing inside that. `usb-service.ts` polls drives every 3 s. `log-library/service.ts` ticks every 2 min. Work waits for whichever tick notices it.
- **One lock for the library.** `controller` in `log-library/service.ts` covers scanning every store, every transfer and most settings. Reading a slow USB stick blocks Drive and the robot, and greyed out the Push checkbox until USB was given its own way round the lock (`changeUsb`).
- **Flags that patch over missing events.** `logsCame`, `usbChanged`, `usbMoved`, `usbCopying`, `needsLocalRefresh`, `lastDriveSync`, `lastCheck`, `checking`. Each stands for "something changed while I was busy".
- **Rescanning from nothing.** `inventory()` rebuilds every store's listing each time. File hashes are only kept in memory, so every launch reads every local and USB log again: about a minute with 2.9 GB on a slow stick.
- **Several answers to "is this log already here?"** See the table below.
- **Two USB import paths.** `usb-service.ts` `importFromDrive` (all drives, by name and size) and the library's `usb` `pull` (the chosen folder, by hash). Both are switched by `usbAutoImport`.
- **The index has no single owner.** `index/offloaded.json` is loaded, changed and stored whole by `offload/offload.ts`, `offload-service.ts` (`noteLive`), `import/importer.ts` and `signals-service.ts`. Two at once can lose one's changes. This is from reading the code; it hasn't been reproduced.
- **The window polls.** Log Library polls every second, and other pages and the nav bar every 1 to 3 s. The only event the main process sends is `share-request`.

| Where | What counts as the same log |
|---|---|
| `records` in `log-library/service.ts` | SHA-256 |
| `index/offloaded.json` | origin, origin path and local path; then size and time |
| `dealtWith` in `offload-service.ts` | robot path, size and time, since the robot connected |
| `index/usb-seen.json` | path on the drive and size |
| `storedLogs()` in `usb/seen.ts` | name and size |

## Scope

**In:** automatic and selected transfers between robot, local, USB and Drive; live logs; connection state; how all that reaches the window.

**Stays a direct command, outside the planner:**
- **Clearing logs off the robot** (`offload/clear.ts`). It deletes, so it's never automatic. Its candidates come only from the last download.
- **Turbo download** (`offload/turbo.ts`). It pauses the robot program, so only a person starts it. It takes the robot's lane while it runs.
- **Exporting chosen logs** to USB or a zip (`usb/copy-to-drive.ts`, `event-zip-service.ts`), and importing dropped files. They report what they changed as facts.

**Out:** `cloud-sync.ts` (the team's dashboards and settings, not logs), live signals, the console, reports. `shared/library-sync.ts` in cloud sync already uses a pure `planSync`, and is a good local example of the style.

**Keep as they are:** the code that moves bytes. `receiveFile`, `publishFile` and `targetPath` (`log-library/files.ts`), `Drive.upload` (`drive.ts`), `offloadLogs` (`offload/offload.ts`) and the readers are careful about partial files, checksums and links. Change who calls them, not what they do.

## Design

```
 observers ──facts──▶ ┌───────┐ ──state──▶ planner ──tasks──▶ lanes (workers)
 user ──intent──────▶ │ store │                                   │
                      └───────┘ ◀────────────results──────────────┘
                          │
                          └──state──▶ window
```

### Rules for the whole system

1. **Only the store changes state**, in one synchronous `apply(event)`. No `await` inside it.
2. **Observers don't act.** They report facts. They never start a copy.
3. **The planner does no I/O.** It doesn't read files, the network or the clock (`now` is an argument). If it needs a fact, it plans a task to find it.
4. **Plan from state, not from events.** An event says "look again", not "do this". Missing or repeating one is harmless.
5. **Unknown isn't absent.** A store that hasn't been listed since it connected is `unknown`. Nothing is copied into it on the guess that a log is missing.
6. **Check again before writing.** A plan can be out of date when its task starts. The worker checks the device and file, and the existing checksum rules still apply.
7. **Everything not done has a reason**, as a typed value the window can show.
8. **Polling only refreshes facts.** It never decides anything.

### State

A sketch; adjust names to fit.

```ts
interface SyncState {
  wanted: {
    robotPull: boolean;
    usbLibrary: boolean; usbPull: boolean; usbPush: boolean;
    drive: boolean; drivePull: boolean; drivePush: boolean;
    driveWorkers: number;
    offloadDays: number;
    usbFolder: UsbMemory | null;       // log-library/usb-memory.ts
    // Logs someone selected to transfer. Gone once done, failed or cancelled.
    requests: TransferRequest[];
  };
  stores: Record<Source, StoreFacts>;
  copies: Map<CopyId, Copy>;
  // From versions.ts: this content is the start of that longer content.
  startOf: Map<Sha256, Sha256 | 'none'>;
  robot: { live: Set<CopyId>; mayFetch: 'yes' | RefusalReason; goneSince: number | null };
  tasks: Map<TaskKey, RunningTask>;
  failures: Map<TaskKey, { at: number; count: number; message: string; retry: 'after' | 'reconnect' | 'asked' }>;
}

interface StoreFacts {
  connection: 'absent' | 'connecting' | 'here' | 'error';
  // Goes up each time it connects. Results from an earlier one are dropped.
  generation: number;
  listing: 'unknown' | 'listing' | 'known';
  listedAt: number | null;
  error?: string;
}

interface Copy {
  store: Source;
  ref: string;                         // path, or Drive file ID
  name: string; bytes: number; modified: string; robot: string;
  hash?: Sha256;                       // the robot's have none until fetched
  origin?: { path: string; bytes: number; modified: string };
}
```

`wanted` is saved where each part is now (`settings.json`, `usb-folder.json`, the Drive session). What's in `stores`, `tasks` and `failures` isn't saved.

**Same log or not:** by SHA-256 when both have one. A robot copy has none, so it's matched to a local copy by the origin path, size and time in the index. Name and size alone may group rows in the table, as `≈` does now, but must never be the reason to replace or delete a file.

### Events

`apply` takes one union type. At least:

- **Facts:** `storeConnected`, `storeGone`, `listed` (a complete listing), `copyAdded`, `copyChanged`, `copyGone`, `hashed`, `compared`, `liveChanged`, `mayFetchChanged`.
- **Intent:** `optionSet`, `usbFolderChosen`, `transferRequested`, `cancelled`, `refreshRequested`.
- **Results:** `taskStarted`, `taskProgress`, `taskDone`, `taskFailed`.

A partial listing (the connection dropped, a folder couldn't be read) must not be reported as `listed`, or every log it missed looks deleted.

### Planner

`plan(state, now) → { tasks: Task[]; held: Held[]; wakeAt: number | null }`

Tasks are `list`, `hash`, `compare` and `copy`. Each has a key made from what it does (`copy|local→drive|<hash>`), so planning the same thing twice can't run it twice. `wakeAt` is when a time-based rule next changes (a retry, a log settling), so one timer replaces the rest.

For each log and each destination that's switched on, the first line that applies wins:

| # | When | Result |
|---|---|---|
| 1 | The destination is off, and it wasn't selected | nothing |
| 2 | The source or destination isn't here | held: `disconnected` |
| 3 | The destination isn't listed yet | `list` it; held: `checking` |
| 4 | The destination has this log, or a longer version | nothing |
| 5 | The source also has a longer version | nothing: that one goes |
| 6 | Not hashed yet, or not compared with one of the same name | `hash` or `compare`; held: `checking` |
| 7 | The robot's still writing it, and it wasn't selected | held: `live` |
| 8 | From the robot, and the robot is enabled, on a field or can't be read, and it wasn't selected | held: `robot enabled` and so on |
| 9 | From the robot: older than the date window, or named `WPILIB_TBD_` | held: `too old`, `unnamed` |
| 10 | From the robot: already dealt with since it connected | nothing |
| 11 | It failed, and it isn't time to try again | held: `failed` |
| 12 | Otherwise | `copy` |

Robot files have no hash before they're fetched. For them, 4 compares origin path, size and time, and 5 and 6 don't apply.

**Row 10 matters.** Without it a log deleted from this computer comes straight back while the robot's connected, because the plan always sees it missing.

**Row 11 matters more.** Today a failure waits for the next tick. A reconciler has no tick, so a failure with no wait would retry in a tight loop. Every failure must set when it may be tried again.

- A file's own fault (`LogFileError`): on the next change to that file, or when asked.
- The service or disk (`DriveError`, a full disk): stop that lane, then wait longer each time.
- The robot: on reconnecting, as now.

### Lanes

One queue per device, each with its own cancel:

| Lane | At once | Notes |
|---|---|---|
| Robot | 1 session | `offloadLogs` already fetches 4 files at once in a session. Give it the whole set of paths (`only`), rather than a task per file: matches are reported as each completes |
| USB | 1 | Copies and hashing. Slow sticks gain nothing from more |
| Drive | 1 to 4 | `driveUploadWorkers`, changeable during an upload. Downloads one at a time |
| Local | 1 | Hashing and comparing |

A copy between two devices belongs to the slower one's lane (USB or Drive). Changing `wanted` never waits for a lane.

Turning off a direction cancels its running copies. **Stopping a Drive transfer also turns that direction off**, on purpose, so it doesn't start again on limited Wi-Fi (`stopDrive`).

### Observers

| Place | How it's watched |
|---|---|
| Robot | Port check every 10 s, as now. While connected, a listing every 60 s, run through `LiveWatch`. `fetchRefusal` when there's something to fetch |
| USB | List drives every 3 s, as now. The chosen folder is found by its ID (`findFolder`). List its files on connecting, and after a copy, update only that file |
| Drive | List on connecting or `refresh`, then every 2 min. After an upload, add that file to the state rather than listing again. Drive's changes API could replace full listings later: check first that it works with the scopes used (`drive.readonly`, `drive.file`) |
| Local | List at launch and when the data folder changes. After that, the app's own writes are reported as they happen. A slow full check (every 10 min, say) catches files added by hand |

### Remembering hashes

Save hashes in `index/hashes.json`, so a launch doesn't read every log again.

- **Local:** by path, with size and modified time.
- **USB:** by the folder's ID and the path inside it, with size and modified time. Not by mount path, `dev` or `ino`: those change on replugging.

This is only for deciding what to copy. Every copy is still checked against its hash as it's made, so a wrong entry causes a failed copy, not a bad file. On that failure, forget the entry.

### One owner for the index

All changes to `index/offloaded.json` go through one module that keeps it in memory and writes it in order. This is worth doing early: it stands alone, and it closes the lost-update gap above.

### The window

- `getSyncState()` returns the whole state for display. A `sync-state` event then sends changes, each with a version number. If one is missed, the window asks for the whole state again.
- Expose the event as `onShareRequest` is in `src/preload/index.ts`. The window never gets `ipcRenderer`.
- One Pinia store holds it. Log Library, Log Import, Log Export and the nav bar read from it, instead of each polling.
- Send progress at most about 4 times a second. Send switches and connection changes at once.
- A switch shows its new position on the click. It changes back, with a message, only if saving it failed.

## Behaviour to keep

Each of these was a bug or a decision once. Before moving a rule, write it as a planner test.

**Never lose or damage a log**
- Nothing is ever deleted from Drive, and nothing on the robot is deleted automatically.
- A local or USB file is replaced only by a longer one that starts with every byte of it.
- Two different logs with the same name are both kept.
- A partial file never appears under a real log's name.
- A USB drive is written to only if the ID file in its folder matches. A different drive with the same name or mount path is left alone.

**Versions**
- A longer version is pushed beside a shorter one. A shorter one is never pushed when a longer one exists.
- When the longer copy is only on Drive, 64 KB at each end is compared, not the whole file. If it can't be compared, treat them as separate logs and try again later.

**Live logs**
- A log still being written isn't pushed by itself. Selecting it pushes it.
- It's fetched when the robot connects or when someone clicks **Fetch again**, not over and over.
- It's finished when a newer one replaces it, when it hasn't grown for 2 min, or when the robot has been gone for 60 s. A short dropout doesn't count.
- Finished isn't enough: it's held until the full version has been fetched, so the short one isn't pushed first.
- During a download, which logs are live isn't known yet, so nothing is pushed automatically.
- The live mark is kept in the index, so it survives a restart.

**Robot**
- Finished logs aren't fetched while the robot's enabled or on a field, or when that can't be read. If nothing is listening for NetworkTables, fetching is allowed. The full download on connecting doesn't check this today. Keep that unless Andrew decides otherwise.
- It may be a roboRIO or a SystemCore (`shared/robot-controller.ts`). Turbo never pauses code on a SystemCore.
- A cut-off download carries on from where it stopped.

**USB and files**
- `._` files from macOS are ignored everywhere (`isMacCompanion`), in zips too.
- Push resumes when the same drive comes back, under any mount name, and after a restart.
- The remembered folder belongs to one data folder. Another data folder's logs aren't pushed to it.

**After logs arrive**
- Reports run once for each new log, and again for one that grew (`afterNewLogs`, `afterMatchDownloaded`). During a robot download, each match's reports run as soon as that match is complete.
- Imported logs go through `import/importer.ts`, which works out the team and folder. The library's own USB pull doesn't. Choose one path (see Questions).

**Diagnosis and privacy**
- Transfers go to `io.log`, and the exported version leaves out paths and private errors (tests in `log-library.test.ts`). Log the planner's reasons there too, but only when they change.

## Steps

The app must work, and all tests pass, after each step. Commit each separately.

1. **One owner for the index.** No change in behaviour. *Done when* only one module calls `storeIndex`, and a test runs an import and a robot download at once without losing entries.
2. **Remember hashes.** *Done when* a second launch reads no unchanged file. Count the reads in a test.
3. **Store and events to the window.** Fill the store from the current services. Move Log Library first, then the nav bar and the import and export pages. *Done when* those pages have no polling timers.
4. **Planner, watching only.** Write it with a test for every table row and every item above. Run it beside the current code and log where they disagree, without acting on it. *Done when* the disagreements left are explained and intended.
5. **USB.** Observer, lane and planner in charge. Delete `usbCopying`, `usbChanged`, `usbMoved`, `changeUsb`, and one of the two import paths.
6. **Drive.** The same. Delete `controller`, `lastDriveSync`, `driveActivity` and the 2 min tick.
7. **Robot.** The same. Delete `dealtWith`, `lastCheck`, `checking`, `logsCame` and `onLogsReady`.
8. **Clean up.** Remove `libraryAction('automatic')`, `usb-seen.json` and `storedLogs` if nothing needs them. Fold what's still true here into `docs/design.md` and `docs/log-library.md`, and delete this file.

USB goes first because it can be tested fully without a robot or the internet. Never let the old and new code both write to the same store.

## Testing

`npm run test:diagnostics` from the repo root, and `npm run type-check` in `apps/diagnostics`.

- **Planner:** plain tests, state in and plan out. Also check with random states that carrying out a plan and planning again ends with nothing to do, and that no plan ever copies into an `unknown` store.
- **Races:** unplug during a copy, replug during a listing, switch off during an upload, choose a folder during a scan.
- **USB drives:** on a Mac, disk images are good stand-ins. `hdiutil create -size 700m -fs ExFAT -volname GBTEST stick.dmg`, then attach and detach. Make a second with the same name to check it isn't written to.

Things that caught us out:

- **Don't test with the real profile.** Pass `--user-data-dir` and set `dataDirectory` to a temporary folder. The real one has a signed-in Drive session and real logs, and starts syncing as soon as it opens.
- **A test copy can open real windows.** A file dialog from one was mistaken for the user's own app. Hide its window and stand in for `dialog.showOpenDialog`.
- **`usbDrives()` on a Mac returns everything in `/Volumes`**, including mounted installers and the user's real stick.
- **A robot simulator may be running** on port 5810 of the development computer. Tests that ask whether a robot at `127.0.0.1` is enabled will get its answer. Pass in the check, as `live-logs.test.ts` does.
- **Don't clear logs from the SystemCore or restart its robot code** without asking Andrew.

Not yet tried for real: a physical USB stick being replugged (disk images only), waiting while the robot is enabled (tests only), and anything against a real roboRIO since the SystemCore work.

## Questions for Andrew

Suggested answers are what to do if there's no reply.

1. **One USB import path: which?** Today every drive plugged in is imported from, and the chosen folder is also synced. *Suggested:* keep importing from any drive, through `importer.ts`, and drop the library's own USB pull.
2. **Should a log deleted from this computer come back?** Today it does, on the next Drive pull or robot reconnect. *Suggested:* no change in this refactor.
3. **Should the full download on connecting also wait while the robot is enabled?** *Suggested:* no change in this refactor.
4. **Should each log show why it's waiting in the table?** *Suggested:* yes, once step 4 provides the reasons.
