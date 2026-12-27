# Diagnostics instrumentation and optimization

## Progress and next session

**Roadmap paused after Phase 1B.** The operator was satisfied with responsiveness during simultaneous Drive and USB transfers. The branch `diagnostics/library-responsiveness` combines the recorder, the measured inventory fix and the replay results in one PR stacked on [#202](https://github.com/Team973/greybots-apps/pull/202).

**If delays recur**, record the affected workflow from the gear and press F8 when it feels slow. Inspect the marked interval before choosing a change. For slow switches, first measure native confirmation dialog boundaries and time from acceptance to visible feedback in Phase 2A. For a large USB import, look for nested claim replans. The [upload progress idea](#deferred-idea--more-frequent-drive-upload-progress) remains deferred.

| Phase | Status | Evidence or remaining question |
| --- | --- | --- |
| Investigation and design | Complete | Independent review incorporated. Synthetic tests found repeated USB replanning and Vue regrouping on unchanged inventory. |
| 1A · Instrument | Complete | Window, synthetic saturation and HTTP MCP checks passed. Operator baseline below. |
| 1B · Optimize | Complete | Repeat sorts fell from 214 to zero. No recurring stalls during sustained transfers. |
| 2A / 2B · Measure and improve feedback | Conditional | Do controls still feel slow or unclear after the major stalls are gone? |
| 3 · Further cycles | Conditional | Add only the measurement needed for a remaining problem. |

**Handoff rule.** Read this section and the phase scope below, then check the current branch, working tree and recent changes against the tracker. Resume partial work before starting a new phase. When asked to start the next phase, implement the next action above. At each handoff update the table and replace the next action with a concrete task. Record the branch or PR, tests run, workload, before/after measurements, unresolved questions and any missing evidence. Keep private recordings out of git. If the stopping criteria are met, mark the roadmap paused.

### Phase 1B inventory experiment

- Baseline on macOS, Diagnostics 0.1.5, Electron 44.7.0. The operator reported improved responsiveness. Over 293.6 seconds with 382–452 logs, USB and Drive transfers and store switches, 214 of 316 inventory sorts used the same array and consumed 1.60 seconds total. No marks or drops. The longest main delay (27.1 seconds) coincided with a missing-file USB error. The restart includes the separate USB stream fix.
- Vue now checks the files array identity before sorting. A fresh snapshot still rebuilds rows. The isolated [window test](../test/inventory-window.cjs) sent 20 robot updates followed by one replacement inventory. The result was one sort and zero repeats. Run from apps/diagnostics with `../../node_modules/.bin/electron test/inventory-window.cjs` after building.
- Electron's active and idle counters both stayed at zero during idle and deliberate CPU work. Schema 2 reports loop utilization only when counters advance, and separately reports main-thread CPU as a fraction of one core where available. CPU cannot measure blocked waits. The isolated window verified a nonzero CPU sample and unavailable loop utilization. Build, type check and all 32 Node test files passed.

### Operator replay and stopping decision

Both sessions ran on the same Mac. The replay lasted 297.3 seconds with 382 logs. Its transfer log showed 81 Drive downloads, 110 USB publications and 20 Drive uploads. One early USB push encountered a missing file and the app continued. Neither recording had problem marks or dropped events.

| Observed measure | Baseline | Replay |
| --- | ---: | ---: |
| Worst main-loop timer lateness | 27,117 ms | 565 ms |
| Worst scheduled reconciliation wait | 1,228 ms | 16.6 ms |
| Oldest unplanned event | 1,228 ms | 7.4 ms |
| Worst inventory sort | 15.4 ms | 9.3 ms |
| Same-array sorts / all sorts | 214 / 316 | 0 / 180 |
| Worst renderer long task | 1,499 ms | 1,965 ms |

All six replay probe delays over 50 ms occurred in the first 36 seconds, around three switch confirmations. The worst renderer task ended just before Drive Push was enabled. Dialog timing was unavailable, so these are correlations. The replay still exceeded the provisional 500 ms target once. There were no probe delays above 50 ms in the remaining 261 seconds. Main-thread CPU averaged 9.6% of one core.

Workloads differed and the baseline included an exception. The isolated window test supports attributing eliminated repeat sorts to the Vue change. These two sessions cannot establish the change's effect on overall latency. Neither exercised the synthetic USB import claim burst. Click-to-feedback latency remains unknown.

### Initial investigation

- The synthetic 1,000-file USB claim loop produced 999 inline replans and a roughly 1.5 s main-loop stall. See [required saturation tests](#required-saturation-tests) for the reproduction. No physical USB device was involved.
- A Vue microbenchmark with 1,000 unchanged logs spent about 16–18 ms regrouping after a robot progress update, before DOM work. Isolating the file dependency reused the groups. These experiments motivated the operator baseline.

### Phase 1A first replay

On Node 26.0.0, [performance.test.ts](../test/performance.test.ts) used the real engine and USB claim loop with synthetic USB Pull into an empty local store. No device I/O, other stores or clicks. Times below are milliseconds from one full-suite run with a 50-file warmup. Off and on are independent elapsed measurements of the same loop.

| Files | Off | On | Scheduled wait | Probe lateness | Oldest unplanned | Inline plans |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 100 | 18.7 | 17.2 | 17.4 | 3.3 | 0.31 | 99 |
| 500 | 387.8 | 217.9 | 218.1 | 198.9 | 0.26 | 499 |
| 1,000 | 895.2 | 841.5 | 841.9 | 823.6 | 0.48 | 999 |

An earlier focused run measured 895.6 ms off and 969.8 ms on at 1,000 files. The stall reproduces, but overhead remains inconclusive. These single pairs lack randomized repeats and the full suite ran alongside a build.

`npm run test:diagnostics` passed 32 of 32 files. `npm run build:diagnostics` passed. Controls cover a simulated five-second stall without sync work, a responsive simulated scan, coalescing, restart, buffer overflow and private strings. USB timings separate discovery, directory and metadata reads, overall scan, inventory application, grouping, claims and import. The final 1,000-file replay measured 838.6 ms off, 832.2 ms on, 832.6 ms scheduled wait, 814.1 ms probe lateness and 999 inline replans.

### Phase 1A window and sharing checks

- Ran production assets in Electron with isolated local settings, empty logs and robot, Drive and USB sync off. Checked the gear at 820 × 620 with the MCP prompt expanded, the mark button and F8, long tasks, inventory recomputation, sharing, unsharing and JSON export. A five-second artificial main-thread block produced 5,004 ms probe lateness. All 602 marks survived in the events, with 100 in the bounded mark index and zero renderer evictions.
- [HTTP MCP tests](../test/mcp.test.ts) compare the same report used by the gear with the authenticated result. They check redaction, pagination, rejected stale IDs, consent and revocation. Session tests cover wrong windows and frames, calibration, malformed chunks, partial drain and renderer loss.
- Full overhead and peak memory estimates are outstanding. Treat results across sleep, drift or interrupted capture as incomplete. The report flags these gaps. Subsequent operator sessions covered physical USB and Drive. A live robot workload remains untested. No settings, planner decisions or transfer scheduling were changed for the baseline.

## Phased rollout

For future cycles, alternate instrumentation and optimization in separate PRs. Each instrumentation phase answers a specific question. Each optimization phase uses that evidence to select a change, then replays the same workload. Keep measuring with the existing recorder while it can answer the next question. Expand it only when a remaining problem needs evidence we lack.

### Phase 1A — Explain major stalls

The first useful result is a recording someone can mark, stop, inspect in the gear and explicitly share with an assistant through MCP.

- [x] Build opt-in, bounded main and renderer buffers, clock alignment, capture loss reporting, sender validation, privacy checks and teardown. Preserve existing transfer logs.
- [x] Implement the three [saturation measurements](#resource-health-in-standard-recording), main-loop utilization, planner durations and counts, USB scan and synchronous batch spans. Run the USB burst and controls before expanding coverage.
- [x] Add basic IPC timing, snapshot counts, renderer long tasks and inventory recomputation counts and durations. Report only measured resource health fields. Label missing evidence.
- [x] Add gear controls, an in-app problem marker, compact results, sanitized structured export and both [read-only MCP tools](#read-only-mcp-tools) with per-recording consent. Use one analyzer for those outputs.
- [x] Capture a representative baseline before changing application behavior. See [window checks](#phase-1a-window-and-sharing-checks) and the limitations above for the acceptance evidence.

### Phase 1B — Remove measured stalls

Use marked sessions and resource health to rank impact. Reproduce the leading delay, record the build, inventory size, enabled stores and workload, then change one behavior at a time in a separate optimization PR. Candidates include repeated USB claims, unnecessary inventory regrouping and snapshot costs. Treat them as hypotheses. Compare the same workload before and after, including worst stalls, throughput, errors and the operator’s experience. Add a regression test for each retained fix. Revert or revise changes that fail to help. Decide whether to stop, optimize another evidenced problem or instrument a specific gap.

### Phase 2A — Explain remaining interaction delays

If clicks still feel slow or confusing, add only the missing evidence. Options include dialog-aware input timing, pending versus confirmed UI state, command-to-dispatch attribution, snapshot origins, apply sequences and DOM feedback. Validate the relevant audit cases below and capture the affected interaction before changing its behavior.

### Phase 2B — Improve the affected interactions

Use Phase 2A recordings to choose among earlier command acknowledgement, independent busy states, fewer snapshot waits and clearer desired versus observed state. Replay rapid toggles, failures and concurrent transfers. Check that quicker feedback remains truthful when persistence fails. Compare the original marked scenario again.

### Phase 3 — Further cycles only as needed

For each unexplained bottleneck, pair a narrowly scoped measurement PR with an evidence-based optimization PR. Possible additions include a detailed Debug timeline, CLI, Perfetto conversion, deep Chromium traces, exact worker queue attribution or an automated Electron benchmark harness. Select these individually. A worker-thread migration would require evidence that simpler changes cannot meet the goal.

### Deferred idea — more frequent Drive upload progress

The [Drive uploader](../src/main/log-library/drive.ts) advances the byte count when Drive acknowledges each 8 MiB chunk. At 1 Mbps that can leave the progress bar still for about 67 seconds. Revisit if slow connections make an active upload look stuck.

Try adaptive chunk sizes with the existing HTTP requests. Start at 1 MiB, use recent acknowledgement times to aim for 1–2 seconds per chunk, and carry the estimate across files in the same transfer session. Keep chunks between 256 KiB and 8 MiB in [Drive’s required 256 KiB increments](https://developers.google.com/workspace/drive/api/guides/manage-uploads#http---multiple-requests), except for the final chunk. Keep showing only bytes Drive confirms. Avoid middleware or a transport rewrite.

Compare update intervals, total throughput and request counts against fixed 8 MiB chunks on fast Wi-Fi and a throttled hotspot. Verify partial acknowledgements and cancellation before adopting the change.

### When to stop

Pause when representative sessions feel responsive, unrelated transfers stay interactive and no material recurring delay remains. Initial targets are no main-loop stalls over 500 ms in normal use, rare stalls over 100 ms and visible acknowledgement generally within 100 ms. Calibrate these against baseline conditions. Mark unmeasured targets unknown. If the operator is satisfied and no significant issue remains, leave optional phases unbuilt.

## Design reference by phase

The rollout above defines scope. The remaining sections describe the longer-term design. Apply privacy, bounded capture and disabled-path requirements from Phase 1A onward. Detailed interaction attribution belongs to Phase 2A and advanced tooling to Phase 3. All limits and budgets are provisional.

## What the operator sees

Use the upper-right gear in [QuickSettings](../src/renderer/src/components/QuickSettings.vue). Add a collapsed **Performance** section alongside the existing MCP switch. It works with MCP off. Opening Settings never starts a recording.

1. Expand **Performance** and choose **Start recording**. Explain what is collected and that the latest recording lives in memory until exported, replaced or the app quits. Confirm before replacing an unsaved recording.
2. Close the dialog and use the app. Keep a small recording indicator and **Mark problem** beside the [gear](../src/renderer/src/components/NavBar.vue) across routes. Offer an app-focused shortcut checked against [existing bindings](../src/renderer/src/App.vue). Ignore repeats, editable fields and IME composition. A mark records the input timestamp and a sequence number, with no typed annotation. Use the shortcut in ordinary app dialogs when focus permits. Native confirmation and file pickers can block both controls. Mark immediately afterward and offer **Jump to previous dialog** using the recorded bounds. Avoid system-wide shortcuts and changes to dialog behavior.
3. Choose **Stop and review**. Expand **Performance results** right in the gear. Show duration, log count range, sample count, typical and worst feedback latency, marks, capture gaps and the slowest confirmed action. Show p95 when supported by the sample. Allow **View timeline**, **Export**, **Discard** and **Share this recording with MCP**. Keep the dialog scrollable and keyboard accessible with the MCP setup prompt expanded.
4. **View timeline** opens [Debug](../src/renderer/src/views/DebugView.vue) at the selected mark or interaction. Show UI, IPC, planner and device activity on aligned rows. Default to five seconds on either side of a mark. Show gaps, concurrent work and unresolved operations. Reuse the same recording state and results in both places. Keep the existing transfer log available.

A useful first investigation is turning on Drive Push while USB is copying. Did the switch change promptly? Was the command received? Did a plan include the change? Was Drive busy, waiting on a scan, or ready to upload? Did progress reach the window? A valid answer can be “already synchronized” or “unknown due to missing events.”

## Recording contract

- The main process owns one session. Use idle → starting → recording → stopping → ready. Generate a fresh session ID at start. Only the active Diagnostics window participates. Exclude print windows, OAuth pages and other web contents. Capture only after the renderer acknowledges setup. Report failed setup and tear down partial listeners.
- Define a dedicated typed recorder bridge alongside [shared IPC](../src/shared/ipc.ts). Expose only named methods in [preload](../src/preload/index.ts). Register recorder handlers separately in [main](../src/main/index.ts) because the normal handler loop discards the invoking event. For every control, read, grant and chunk, check the current main window's web contents, current top frame and expected app document, then validate schema, session, phase, size and sequence. Reject stale frames after navigation. Do not expose raw IPC or make recorder metadata authoritative for app behavior.
- Keep independent rolling buffers in main and renderer. Start with 16 MiB or 50,000 events per process, whichever comes first. This gives the renderer its own capacity during main stalls without streaming batches or awaiting main acknowledgments during capture. Capacity is finite. Evict oldest chunks, count losses and retain a small bounded mark index. Report each retained interval, their overlap and gaps. Cap pending spans, ID maps and indexes. Sample byte progress up to four times per second per active transfer. Measure peak heap including encoding, IPC copies and analysis.
- On stop, freeze each source at its own cutoff after draining available observer records. Transfer renderer chunks up to 64 KiB with at most two outstanding, yielding between chunks. Acknowledge sequence numbers and verify final counts. Use a two-second **inactivity** watchdog, reset on progress, with a 30-second overall review threshold for the prototype. On failure, keep validated data and label missing intervals and unfinished spans. Ignore late batches. A renderer crash or reload before stop loses its buffered history. Preserve main data and make that limitation explicit in results. No periodic checkpointing unless crash diagnosis becomes a goal.
- Run analysis after stop on a bounded worker. Never count drain or analysis as application activity. On quit, release resources and never resume automatically.
- When off, guard instrumentation before reading clocks or building payloads. No new background timers, observers, trace buffers, disk writes, polling or per-operation IPC. Lazy-load analysis and deep tracing. Test that repeated start/stop cycles return to this state. The existing [transfer logger](../src/main/io-log.ts) continues unchanged.

## Evidence and time alignment

Define a versioned, discriminated event union in shared code. A recording header contains schema and analyzer versions, build ID, Electron version, OS family, capture mode, supported observations, time calibration, counts and loss flags. Each event carries source, source sequence, monotonic time, event kind and only the fields allowed for that kind. Use session-local numeric IDs for interactions, commands, plans, jobs and attempts. Include publication version, store, direction, stage, outcome and counts where relevant.

Use monotonic clocks in each process. At start and stop, exchange several timestamped IPC probes. Estimate offset from the lowest round-trip sample using both send and receive timestamps on each side. Retain uncertainty and check drift. Recalibrate after suspend or large gaps. Keep raw source times. Never infer ordering within clock uncertainty or use batch arrival time as event time. Use the renderer clock for input and DOM durations. Mark cross-process durations unavailable if calibration fails.

### How to establish causality

1. **Command → dispatch.** Pass an optional session-scoped command ID explicitly on instrumented calls. Wrap the main-side settings write and carry its cause through [settings notifications](../src/main/settings-store.ts), the asynchronous followSettings path and relevant dispatch sites. A command may settle before dispatch. Only tag directly attributable changes. Keep unrelated device discovery, timers and automatic work independent. Do not use ambient async context, which can leak through scheduled callbacks.
2. **Dispatch → plan.** Keep a recording-only side list of dispatch sequence numbers and causes consumed at each replan, including inline replans during claim or yield. Leave the engine's own change list and planner inputs untouched. Track coalescing, supersession, no-op and unknown causes. A plan observing a command does not make every task in that plan a consequence of the command. Follow manual work by explicit request ID and worker attempt. Show automatic work alongside the plan unless a causal link is known.
3. **Publication → application.** Record publication version and source. Give each actual snapshot request an ID and caller reason (startup, route, command, recovery or MCP). Record callers joining an in-flight load separately. MCP status can flush dirty changes to the window through [publisher.snapshot](../src/main/sync/publisher.ts), even though the snapshot returns to MCP. Distinguish a flush trigger from who changed the data.
4. **Application → render.** Increment a renderer-local apply sequence on every assignment to the [sync view](../src/renderer/src/stores/sync-store.ts), including equal-version snapshots. Include push or snapshot, request ID where applicable and version. Log pushes skipped while loading, stale snapshots and recovery loads without inventing applications. Tie a DOM flush to the range of applies it covers. Retain independent settings-save acknowledgments for controls outside this view.

### Resource health in standard recording

Use [Brendan Gregg’s USE method](https://www.brendangregg.com/usemethod.html) alongside interaction traces. For each resource, measure time spent servicing work, work waiting for service and errors. Keep one-second summaries plus timestamped outliers and whole-session totals. Preserve the worst interval even when no one clicked. Show units, coverage and unavailable metrics. A busy resource with no waiting work can be healthy.

| Resource | Utilization | Saturation | Errors |
| --- | --- | --- | --- |
| Main event loop | Delta of Node eventLoopUtilization over each observed interval | Timer lateness and renderer-send to main-handler delay | Handler failures |
| Renderer and Vue | Fraction of time in observed handlers and render work | Input delay, late frames and apply-to-DOM wait | Handler and update failures |
| Reconciler | Time in planning divided by observed time, plus pass counts | Scheduled callback delay, unplanned count and oldest unplanned age | Exceptions and repeated-work backoffs |
| USB, Drive, robot and local lanes | Occupied lane time and active upload slots relative to capacity | Ready work waiting and oldest observed eligible age where identifiable | Scan, transfer and verification failures, retries |
| Publisher | Time in readers and serialization | Dirty part count, oldest dirty age and flush queue wait | Read, serialization and send failures |

Count overlapping spans once per resource. Keep elapsed occupancy distinct from CPU use. Do not add nested resources together. Separate intentional publication throttling from delay past the due time. Exclude running and deliberately held tasks from ready counts. Track maxima at transitions so short bursts survive aggregation. Use existing task iteration and bounded counters, avoiding a new inventory scan per plan.

**Three independent delay measurements are required.**

1. **Unplanned events.** At dispatch, track count and earliest outstanding monotonic timestamp. At entry to every replan, including inline passes, record count and age and consume that batch. The engine’s changes array also contains events already planned but awaiting listener notification.
2. **Scheduled reconciliation.** In [SyncEngine.schedule](../src/main/sync/engine.ts), timestamp the first successful scheduling of a setImmediate callback. Record elapsed time at callback entry before run starts. Coalesced calls and inline replans must preserve the original timestamp. Count inline replans separately within each synchronous batch. Never carry a timestamp across recording sessions.
3. **Main event-loop probe.** While standard recording is active, arm a local 20 ms timer. Record elapsed time beyond its expected deadline on callback entry. Rearm from actual execution to avoid catch-up bursts. Aggregate normal samples locally and retain individual delays over 50 ms with deadline and actual time. A delayed callback reveals a missed opportunity to run even when no sync work is pending. Label suspend, missing coverage and incomplete final intervals. A probe cannot identify the cause by itself. Remove it on all shutdown and failure paths.

**USB attribution.** Separate [USB discovery and listing](../src/main/log-library/usb-store.ts), asynchronous [directory and metadata reads](../src/main/offload/readers.ts), synchronous inventory application, grouping and batch claiming, then actual file transfer. Capture counts, elapsed times and nested replan totals. Keep aggregate batch evidence even if individual events roll out of the buffer. Correlate delays with overlapping work. A long asynchronous scan alone does not establish main-thread blockage.

### Transfer timing boundaries

Start with existing [planner](../src/main/sync/planner.ts) evidence. Record manual request acceptance, observed claim, first byte where available, execution outcome and request completion. Report request-to-first-claim separately, leaving unobserved manual wait reasons unknown. Report automatic hold counts by reason from the existing plan. Never charge the full interval between plans to a hold reason.

For individual queued copies, measure **first observed eligible to claim** only for unambiguous continuous eligibility. Use a bounded main-only map from source copy ID, source and destination generations, source stamp, direction and optional request ID to opaque local IDs. The planner key can change after hashing. Never export keys, refs or stamps. Reset the interval on disappearance, replacement, ambiguity, capture gaps or eviction. Record work already eligible at capture start as left-censored. Treat attempts separately. Defer exact pre-eligibility histories, manual hold reconstruction and per-file robot queue latency. Do not modify planner decisions or rescan the inventory to generate trace data. If matching costs too much, keep request and attempt timings only.

| Boundary | Evidence to capture | First code locations |
| --- | --- | --- |
| Input and feedback | Allowlisted action ID, input timestamp, handler start/end, desired switch state, first matching DOM state, disabled state and route name | [Library](../src/renderer/src/views/LogLibraryView.vue), [App](../src/renderer/src/App.vue) |
| Rendering | Group/filter/sort duration and input size, table updates, slow interactions and long frames where supported, visibility changes | Library computed functions and targeted Vue post-update hooks |
| IPC and publication | Command sent/received/settled, snapshot reason, dirty parts, reader and serialization durations, changed parts, version gaps and apply time | [Publisher](../src/main/sync/publisher.ts), [sync store](../src/renderer/src/stores/sync-store.ts) |
| Reconciliation | Dispatch cause, schedule delay, every planning pass including inline replans, task and hold counts, lane occupancy, claim, yield, abort and finish | [Engine](../src/main/sync/engine.ts), [service](../src/main/log-library/service.ts) |
| Transfers | Observed eligibility and claim, first byte where available, sampled bytes, verification, publication, retries and terminal outcome per attempt | [Batch](../src/main/log-library/batch.ts), [copying](../src/main/log-library/copying.ts), [files](../src/main/log-library/files.ts), robot offload workers |

Start with store switches, rescan, manual transfer, stop, navigation, filters and selection. Observe actual rendered control state with stable action IDs and targeted post-update checks. Do not force layout or watch the entire DOM. Reuse serialization already done by the publisher for size estimates. Label JSON lengths as estimates, never as measured IPC bytes. Count an unchanged grouping input by stable inventory identity or explicit revision, and distinguish equal content received in a fresh snapshot from verified unchanged inputs.

### What counts as visible

Keep three measurements separate.

1. **Application feedback** has separate clocks for input, gated actions and confirmation. Preserve input-to-handler delay and total elapsed time. Record blocking confirmation and native folder-picker open/return separately at their actual call sites, including [USB folder selection](../src/main/log-library/usb-store.ts). The surrounding IPC can include persistence and scans. Never subtract the whole IPC or treat all modal duration as human reading time. For gated actions, measure from final acceptance to feedback and report pre-dialog work and intervening waits separately. For ungated actions, start at input. Keep cancelled and incomplete flows out of success distributions and show their counts. Preserve raw browser timing for interactions crossing dialogs in a separate group.

   | Control | First response | Confirmed feedback |
   | --- | --- | --- |
   | Robot Pull and USB Pull | Label the native checkbox change as browser feedback. It can precede the handler. | Require a successful matching settings result with no field errors and the matching rendered state after Vue flushes. |
   | Store switches, Drive Pull/Push and USB Push | Observe the actual optimistic assignment after the deferred timer, then check the control after [Vue flushes](https://vuejs.org/api/general.html#nexttick). | Require success for this command, a matching authoritative setting observed after the command, removal of the optimistic override and the matching rendered state. |

   Track the latest intent per control. A stale response, an unrelated snapshot, a failed or hung save or a replaced intent cannot confirm a click. If pending UI never renders, report it as unobserved. Distinguish session-only changes on failed persistence from saved settings. Confirmation says nothing about transfer completion. Capture disagreement between the displayed value and authoritative state.

2. **Input to next paint** uses [Event Timing](https://developer.mozilla.org/en-US/docs/Web/API/PerformanceEventTiming) when available. Request the 16 ms threshold. Group events by interaction ID and retain the longest duration per interaction. Fast interactions may be missing and timing is rounded. Report coverage and label these as observed samples. The next paint may precede asynchronous feedback.
3. **Frame after a matching change** can be estimated with animation frame callbacks while visible. Label it as an estimate. Neither a DOM commit nor a frame callback proves a specific pixel reached the display. Exclude hidden intervals from foreground summaries.

For short investigations, offer optional **Deep recording** using [Electron contentTracing](https://www.electronjs.org/docs/latest/api/content-tracing). Verify categories, output format and marker alignment against the packaged Electron build. Start with a 30-second limit and 32 MiB trace buffer. Include renderer timing marks for alignment. Keep the native trace separate, local and explicitly saved. Warn that it can include sensitive metadata and affect timings. Exclude screenshots, network payloads and raw arguments where supported. Never expose native traces over MCP. A tracing failure must leave standard recording usable. Defer this mode until the standard baseline passes overhead checks.

## Results and sharing

Include **Resource health** in the gear’s expanded results, Debug timeline, CLI and MCP report. Rank the worst waits per resource and show queue depth, oldest age, errors and overlapping work for the selected interval. Let a stall serve as a timeline anchor without a user interaction. Return its relative time range for use with get_performance_events. Show probe and scheduling delays side by side for the same stall without summing them.

Use one pure analyzer for the gear, Debug, local command-line analysis and MCP. Export a versioned local recording with relative times and sanitized events, plus a reproducible summary. Provide a standard trace conversion for Perfetto. Reject unsupported versions clearly.

- Report pending and confirmed feedback by control and clock origin, handler delay, command-to-plan and eligible-task-to-start separately from transfer duration. Report observed holds separately from measured waits. Report planning time, snapshots by reason, repeated inventory processing, slow frames and transfer throughput. Include cancellations, timeouts, unresolved work and gaps in denominators or explicit exclusion counts.
- Use nearest-rank percentiles with sample counts. Suppress p95 below 20 complete observations. Never blend thresholded Event Timing samples with all-click DOM timings. Report by action and workload. Show a marked interval even when no slow task was detected. Highlight correlations as leads, with links to the underlying events.
- Only allow enumerated fields and bounded numeric values at collection and export. No DOM text, selectors derived from content, keystrokes, search terms, settings values beyond named booleans, URLs, account data, tokens, raw errors, paths, filenames, hashes or robot log contents. Never ingest raw transfer log lines. Seed tests with distinctive private strings and assert absence from every standard output.

### Read-only MCP tools

Extend [the existing server](../src/main/mcp/server.ts) and [tool registry](../src/main/mcp/tools.ts). Reuse the authenticated loopback transport. No extra port or server. Describe the tools in the served skill and [MCP guide](mcp.md).

| Proposed tool | Result |
| --- | --- |
| `get_performance_report()` | Summary, coverage, marks, slow interaction IDs and opaque ID for the currently shared recording |
| `get_performance_events(recordingId, markId or interactionId or time range, offset, limit)` | Sanitized timeline around one anchor or a bounded interval, including related work and gaps |

Require an explicit **Share this recording with MCP** action after stopping. Explain that connected assistants can send results to their providers. Never turn on the server implicitly. Grant access to only that frozen recording. Revoke on unshare, replacement, discard, server disable or app exit. Check the grant on every call and again before returning data. Previously returned data cannot be recalled. No recording controls, file arguments, live capture or access to other sessions. Return a generic unavailable response when unshared. Cap each query at 30 seconds, 200 events and 64 KiB with pagination. Do not include the existing MCP setup prompt in recordings.

## Delivery and validation

### Phase 1A acceptance

- A user can record, mark, stop and inspect a slow operation in a real Diagnostics window. Verify keyboard and layout with the MCP prompt expanded. Manual verification is sufficient for the first window check. The [Node runner](../test/run.mjs) uses an Electron stub.
- A shared recording exposes the same stall times and coverage through the gear, export and MCP. Verify a marked interval and the automatic USB detection below. Extend [HTTP MCP tests](../test/mcp.test.ts) for redaction, consent, unsharing, pagination and stale requests.
- Test overflow, clock uncertainty, interrupted capture, renderer loss, sender rejection and repeated start/stop. Check the disabled path and compare recorder-on versus off overhead on a repeatable workload. Report uncertainty and retain the baseline results.
- Use [fake Drive and temporary USB fixtures](../test/sync.test.ts) for service coverage. Run `npm run test:diagnostics` and `npm run build:diagnostics`. Document checks that require real hardware separately.
- Before optimization, record a real marked session and identify the supporting measurements for the first candidate. If the recording is missing, leave that as the next action in the tracker.

### Required saturation tests

- **USB burst without user input.** Replay the baseline [USB claim loop](../src/main/log-library/usb-store.ts) with the real engine, synthetic inventories of 100, 500 and 1,000 eligible files and no device I/O. Arm the probe first. Independently time the synchronous claim loop. Check that standard results locate the delayed scheduled callback, late probe and nested inline replans even when unplanned event age stays low. Check gear and MCP report agreement. No click or deep trace should be necessary.
- **Reference observation, not a timing threshold.** In one local 1,000-file run the batch took 1,519 ms, the scheduled callback waited 1,519 ms, the probe was 1,501 ms late and the oldest unplanned event waited only 0.19 ms. There were 999 inline replans. Compare with the actual batch duration on each machine. Preserve a deterministic synthetic stall fixture so a faster future engine need not reproduce the performance bug.
- **Controls.** Simulate a blocked main loop with no pending reconciliation, a slow asynchronous scan with a responsive loop and a burst of coalesced dispatches. Verify respectively a probe-only warning, occupied USB time without a false main-stall claim, and preservation of the first scheduling timestamp across inline plans. Verify that stopping and restarting cannot leak a probe or a pending measurement.

### Benchmark protocol

Start with focused disabled-path probes and paired workload comparisons in Phase 1A. Use the full external automation protocol below if manual comparisons are inconclusive or repeatability becomes a bottleneck. For automated window tests, launch production-built assets with isolated settings and local logs. Keep any fake Drive credentials or transport injection in a test-only entry point outside distributed builds.

- **Disabled path.** Microbenchmark hot call sites against baseline with the same Node/Electron build, warmup, repeated paired loops and equivalent inputs. Report added time per dispatch, plan, publication and progress callback. Check observer, timer, allocation and IPC counters with test spies. Include an idle soak and repeat start/stop cycles. A disabled-path integration smoke test catches accidental background work.
- **Standard recording.** Compare off versus on in the same production build using an external driver and the same independent measurement probes in both conditions. Use fixed inventories of 200, 1,000 and 3,000 logs. Replay filtering, rescan and switches. Measure controlled slow transfers and cancellation separately with service fixtures. Keep live network sessions exploratory. Pair runs by workload, machine, refresh rate, data and cache state. Warm up, randomize order within pairs and repeat across launches.
- **Decision rule.** Pilot ten pairs per scenario to estimate variance, then preselect a fixed sample size for a fresh comparison. Use the median of paired differences in run medians with a 95% bootstrap interval resampling independent run pairs. Include CPU, peak and retained memory, throughput, dropped frames, long stalls and lost events. Report p95 and worst cases descriptively with counts. A median can hide intermittent freezes. Avoid a 2 ms pass/fail threshold on frame-quantized observations. Set meaningful tolerances before the comparison based on pilot precision and user impact. If the interval crosses a tolerance or the probe lacks resolution, report inconclusive. Keep recorder-on and off throughput comparable within the original proposed 5% tolerance, subject to pilot validation.

## Audit decisions and falsification tests

Run each test when its corresponding capability enters scope. The automated window harness in item 8 is deferred pending evidence that manual checks are insufficient.

| Finding | Decision and rationale | Test before relying on the metric |
| --- | --- | --- |
| 1. Dialog time | Adopt separate clocks. Keep total time to expose real work around prompts. | Hold confirmation for five seconds, then accept. Only modal and total duration should grow. Cancel and verify no success sample. Delay folder persistence separately and check it stays visible. |
| 2. Checkbox feedback | Adopt control-specific evidence. Browser, optimistic and confirmed states answer different questions. | Delay, fail and hang saves for both kinds. Reverse the intent rapidly. Check stale results cannot confirm the latest click. |
| 3. Main stall | Adopt local buffers for standard mode. Accept loss on renderer crash to remove steady trace traffic. | Block main for five seconds in a fixture. Generate over 256 paired renderer events locally, independent of main-driven automation. Verify all emitted starts and ends within capacity survive. Separately test real input delivery delays, overflow and crash reporting. |
| 4. Publication identity | Add apply sequence and caller IDs. Publication version still serves gap detection. | Apply the same version twice, skip a push during load, then trigger an MCP snapshot with dirty changes. Verify distinct applies and correct origins. |
| 5. Command attribution | Use explicit IDs only on known paths. Avoid ambient inheritance and speculative links. | Let a settings command settle before its follow-up dispatch during an existing USB copy. Include an inline replan. Verify the dispatch is linked and USB completions remain independent. |
| 6. Queue times | Keep manual request and execution evidence. Defer missing hold reasons and unstable joins. | Hash a queued copy, replace it and reconnect the store. Verify no double counting or joined intervals across generations. |
| 7. Budgets | Replace the p95 gate with disabled-path probes and paired estimates. Preserve tail diagnostics. | Replay a known added delay and occasional stalls. Verify both are visible and underpowered comparisons are inconclusive. |
| 8. Window harness | Start with a manual local window check. Keep fake credentials outside the distributed app. | Verify an isolated production-renderer run without Google access and a separate service run with FakeDrive. |
| 9. IPC sender | Dedicated registration is worth the small cost. The generic wrapper loses sender identity. | Reject calls from a print window, child frame, stale document and expired recording, including read and share operations. |
| 10. Modal marks | Use a retrospective mark and dialog bounds. Avoid system hooks or changing the baseline dialogs. | Mark after dismissing a native prompt. The timeline must distinguish the actual mark from the earlier modal interval. |
