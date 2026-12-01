# Juice design

How Juice implements [the spec](spec.md). Section numbers (§) refer to it.

## Shape

```
 boards ──CAN 500k──▶ RS485/CAN HAT (MCP2515) ──mcp251x──▶ can0 (SocketCAN)
                                                            │
 ┌──────────────────────── juice service (Python) ──────────┼──────────────┐
 │ transport.py   receive thread, reopen on failure ◀───────┘              │
 │      │ bounded asyncio queue (drops counted)                            │
 │ protocol.py    pure decode/encode, unit-tested                          │
 │ nodes.py       per-node state, staleness, cadence                       │
 │ store.py       SQLite, one writer thread                                │
 │ alerts.py      conditions → raised/cleared events                       │
 │ commands.py    validate, rate-limit, log, follow outcomes               │
 │ health.py      `ip -details -json link show can0`, /sys                 │
 │ api.py         REST + /api/live WebSocket + the built dashboard         │
 └──────────────────────────────────────────────────────────────────────────┘
                     ▲ HTTP / WebSocket
                     │
                dashboard (Vue, src/)
```

The UI never owns the CAN socket or parses frames (§5.9). The service keeps
collecting if no browser is open.

## Stack

- **Python for the service**, because it has to own a raw SocketCAN socket.
  python-can is the maintained way to do that; Node would need a native
  add-on. It's run with uv, like the repo's other Python (`util/`).
- **Vue 3 + Vite for the dashboard**, like the other apps, but standalone:
  it doesn't use `@greybots/common` or Supabase, and loads no web fonts or
  icon fonts, because the Pi at the charging station may be offline.

## Receive path

`CanTransport` runs `bus.recv()` on its own thread, stamps each frame with UTC
milliseconds, and hands it to the event loop through a bounded queue
(`rx_queue_size`, default 20000). If the queue is full the frame is dropped and
counted, and an alert says so. If the interface goes away (ENETDOWN, the HAT
reset), the bus is closed and reopened every `reopen_s` seconds; each
transition is an event.

Error frames are counted by class (bus-off, controller, no-ACK…), with the
controller problem bits (RX overflow, error-passive…). Separately, `health.py`
reads what Linux says every 2 s: driver, SPI device, bitrate, controller clock,
bus state, error counters, overruns. It flags a driver other than `mcp251x`, a
bitrate other than 500 kbit/s, bus-off or error-passive, `restart-ms 0`, and a
controller clock that doesn't match `expected_oscillator_hz` (the mcp251x
driver reports half the crystal).

## Decoding (§3)

`protocol.py` is pure functions. A frame is one of:

- **telemetry**: in 0x200/0x220/0x240/0x260 + node, standard ID, data frame,
  DLC 8. Non-zero reserved bytes and unknown status bits don't reject the frame;
  they're recorded as quality flags and the raw payload is kept.
- **command**: 0x100–0x10F. Juice doesn't receive its own frames, so one of
  these means something else is sending commands. Counted and logged.
- **malformed**: in a protocol range but remote, CAN FD, or DLC ≠ 8.
- **unknown**: outside the protocol, or an extended ID.

Malformed and unknown frames are stored raw (at most 20 per second; all of
them are counted).

Flags: CNVRF is never a fault. MEMSTAT is a fault when **clear**. The other
INA745 bits in the firmware's fault mask are faults when set. Application
status bits 0–3 are confirmed for firmware 1.0.

## Node state (§5.2–5.4)

Each node tracks the last time it sent each message class, the latest values,
the frame cadence and the last command. Communication and sensor health are
separate:

| comm | meaning |
|---|---|
| online | every class it should be sending is fresh |
| partial | heard from, but some class is stale |
| lost | heard from before, now everything is stale |
| missing | expected, never heard from (alerted after the discovery window) |
| absent | not expected and never heard from (not shown) |

A board with SENSOR_FAULT has no valid measurements, so only its status frames
count for its communication health, and its diagnostic word isn't reported as
faults.

Stale thresholds: fast classes go stale after `fast_stale_periods` × the sample
period (the one Juice requested, or the observed cadence if slower, or the
firmware default), but never sooner than `fast_stale_min_ms`. Accumulator and
status frames go stale after `slow_stale_ms`. A stale value stays on screen,
dimmed and marked, never zeroed. Missing values show as "—".

**Current polarity:** positive = charging, negative = discharging. Inside
±`idle_deadband_ma` a channel is idle.

**Duplicate IDs:** two boards on one ID send the same frames, so the 1 Hz
status frames arrive about every 500 ms. Juice flags a node whose median status
interval is under 650 ms. The status cadence is fixed by the firmware, so this
doesn't depend on the sample period.

## Storage (§5.5)

SQLite in WAL mode (`/var/lib/juice/juice.db` on the Pi). All writes go through
one writer thread fed by a queue, in batched transactions, so the event loop
never waits on the SD card. The schema is versioned with `PRAGMA user_version`;
add a migration to `MIGRATIONS` and never edit a shipped one.

| table | holds |
|---|---|
| samples | raw frame + decoded values + firmware + quality flags |
| status_snapshots | every change to a node's DIAG word, status byte or firmware |
| commands | every command, written **before** sending, then its send result and observed outcome |
| events | interface transitions, nodes appearing/returning, alerts raised/cleared, settings changes, startup/shutdown |
| bad_frames | malformed/unknown frames, raw |
| settings | operator settings |

At 10 Hz × 12 boards, every frame would be ~23 M rows a day, too much for an
SD card. By default Juice records at most one frame per message class per node
per second (`record_period_ms`), which still keeps every 1 Hz accumulator and
status frame, and deletes samples older than `retention_days` (14). Commands
and events are kept. Set `record_period_ms = 0` to record everything.

CSV export (`/api/export.csv`) writes UTC ISO timestamps, the raw payload, and
signed values in V, A, W, °C, Ah and Wh.

## Alerts (§5.7)

Re-evaluated every 250 ms; each is keyed by (code, node), and raising and
clearing are logged as events. Over-current and the optional voltage limits
must hold for `alert_debounce_s` first. The current limit defaults to 6 A. The
voltage limits are off by default: there's no agreed AGM profile yet, and they
are operational alerts, not a battery-health diagnosis.

Codes: `can_down`, `can_bus_off`, `can_error_passive`, `can_config:*`,
`rx_dropped`, `db_dropped`, `node_missing`, `node_lost`, `node_partial`,
`unexpected_node`, `duplicate_id`, `app_*` (the status bits), `diag_*` (INA745
faults), `firmware_mismatch` (expected 1.0), `over_current`, `voltage_low`,
`voltage_high`.

## Commands (§3.5, §3.6, §5.8)

The protocol has no ACK, so a command is never "successful" because it was
sent. Each one is validated, rate-limited (one per node per 0.5 s, since the
board's queue holds 4; five a second overall; one reset per node per 5 s),
written to the database, sent, and then followed:

| command | outcome |
|---|---|
| identify | `awaiting_visual` until someone answers "Is the LED blinking?" (`observed` / `not_observed`); `unconfirmed` once the blink time is over |
| set sample period | `observed` when the voltage/current cadence after the command is within 25% of the request; otherwise `not_observed` after 8 periods + 3 s |
| reset accumulators | `observed` when the next accumulator frame shows energy back near zero; `reset_fault` if the board reports RESET_FAULT; `not_observed` after 6 s |

A reset needs the operator to type the node ID (the API checks it too), logs
an event with the values before the reset, and is never sent automatically.
Commands only go to one node; there's no broadcast. Juice tracks the sample
period it requested and shows it next to the observed cadence.

## Settings

The **install config** (`/etc/juice/juice.toml`, see
`service/juice.example.toml`) covers the CAN interface, storage and web server.
The **operator settings** (channel labels, which nodes are expected,
thresholds, timeouts, expected firmware) are edited on the Settings and
Commission pages and stored in the database; the TOML's `[settings]` only
gives their starting values. A node's label is installation configuration:
Juice never assumes node ID = charger slot.

## Dashboard

| page | what |
|---|---|
| Dashboard | active alerts and a card per channel |
| Channel | live readings, charts (15 min to 7 days), commands, telemetry freshness and cadence, decoded flags with raw words, command and status history |
| History | one measurement across channels; CSV export |
| Log | active alerts, events, every command with its frame bytes, odd frames |
| Commission | label each node with its charger slot, mark expected nodes, Identify with a seen/not-seen answer, sign check, the bring-up checklist (§7) |
| System | Linux interface details and problems, receive path counters, storage |
| Settings | thresholds and timeouts; your name for the command log |

Live state comes over one WebSocket (`/api/live`): a full snapshot at least
every 500 ms, sooner when something changes. Charts and logs are fetched over
REST.

**Flavors** (`src/lib/theme.ts`, `src/styles/main.css`): each flavor sets four
tokens (`--juice`, `--juice-deep`, `--juice-foam`, `--on-juice`) on top of a
light and a dark base, chosen per browser. Status colors (ok/warn/crit) don't
change with the flavor. The juice words ("Filling up", "Gone flat") always sit
next to the plain ones ("Charging", "No telemetry"), never instead of them.
Animations stop under `prefers-reduced-motion`.

## Not done yet

- Pushing charge sessions into Preflight's battery records (its
  `PreflightBatteryMeasurement.source` leaves room for charger telemetry).
- A Hub button: Juice lives on the shop network, not Vercel.
- Logins. Anyone on the network can send commands; each one is logged with
  the name the operator typed.
