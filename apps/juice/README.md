# Juice

Juice watches the battery chargers. It runs on a Raspberry Pi at the charging
station, listens to the 12 inline monitor boards on the CAN bus, and shows
every channel on one dashboard: voltage, signed current (positive =
charging), power, sensor temperature, charge and energy since the last reset,
and any faults. It stores the history, raises alerts (like charging over 6 A),
and sends the boards' three commands: identify, set sample period, and reset
accumulators.

- **The hardware and protocol:** [docs/spec.md](docs/spec.md)
- **How Juice is built:** [docs/design.md](docs/design.md)
- **Setting up the Pi:** [deploy/README.md](deploy/README.md)

Two parts:

- `service/`: the Python service (python-can, FastAPI, SQLite). It owns the
  CAN socket, decodes frames, keeps state, stores data, raises alerts and
  sends commands. It also serves the dashboard.
- `src/`: the dashboard (Vue 3, Vite). It only talks to the service's API.

## Flavors

The dashboard comes in Orange, Grape, Lime, Fruit punch and Blue raspberry,
in light or dark (the swatch at the top right). Each channel is a battery
that's also a juice box, with terminal posts and a straw: it fills with the
charging current as a share of the 6 A limit, bubbles rise while charging and
sink while discharging, a stale reading goes flat, and charging over the limit
foams over the top. The fill is about current, not state of charge: Juice
doesn't know a battery's state of charge.

## Developing without hardware

The service has a simulator: 12 boards on a virtual CAN bus, following the
firmware's behavior (cadence, commands, no ACKs) and covering every state the
dashboard shows: charging, over the limit, idle, discharging, a sensor fault,
a flaky node and a missing one.

You need [uv](https://docs.astral.sh/uv/) and Node 20.

```bash
# terminal 1: the service, against simulated boards (http://127.0.0.1:8973)
cd apps/juice/service
uv sync
uv run juice sim

# terminal 2: the dashboard with hot reload (http://localhost:5180)
npm run dev:juice
```

Vite proxies `/api` to the service. `uv run juice sim` also serves the built
dashboard at http://127.0.0.1:8973 after `npm run build:juice`. The simulator's
database is `service/juice-sim.db`; delete it to start fresh.

## Checks

From the repo root:

| What | Command |
|---|---|
| Dashboard type-check | `npm run type-check:juice` |
| Dashboard build | `npm run build:juice` |
| Service tests | `cd apps/juice/service && uv run pytest` |

The service tests include an end-to-end run against the simulator through the
HTTP API.
