# Team 973 greybots-apps

npm-workspaces monorepo:

- `apps/greyscout`: GreyScout, the scouting app
- `apps/preflight`: Preflight, the offline-first pit crew app (see `apps/preflight/docs/architecture.md`)
- `apps/workshop`: Workshop, the shop management app: tickets, session plans, and milestones (see `apps/workshop/README.md`)
- `apps/diagnostics`: Greybots Diagnostics, the robot diagnostics desktop app for Windows, Linux and macOS (see `apps/diagnostics/docs/design.md`). [Privacy policy](apps/diagnostics/privacy-policy.md) and [terms of service](apps/diagnostics/terms-of-service.md)
- `apps/juice`: Juice, the battery charging monitor that runs on a Raspberry Pi at the charging station (see `apps/juice/README.md`)
- `apps/hub`: the launcher for all the apps
- `packages/common`: shared Vue components, styles, and the Supabase client
- `supabase/`: the shared Supabase project

How we work on this repo (branches, PRs, review, checks, database changes)
is in [CONTRIBUTING.md](CONTRIBUTING.md).

## Installation

1. Clone the repo
2. Install all npm dependencies: 
```bash
npm install
```
3. (optional) Install all python util dependencies:
```bash
cd util
uv sync
```
4. Set the `TBA_API_KEY` secret on the linked Supabase project — required for the `tba-proxy` Edge Function (in-app TBA sync and OPR/DPR display) to work. Use the same key as `util/private_credentials.json`'s `tba.api_key`:
```bash
supabase secrets set TBA_API_KEY=<your-tba-api-key>
```

## Development 

To start GreyScout in development mode:
```bash
npm run dev
```

To start Preflight in development mode (or use `serve:preflight` to test the offline service worker at http://localhost:4173):
```bash
npm run dev:preflight
```

To start Greybots Diagnostics (a desktop app) in development mode, or build an installer for the computer you're on into `apps/diagnostics/release`. In development mode, changes to the window reload it, and changes to the main process or preload script restart the app:
```bash
npm run dev:diagnostics
npm run dist:diagnostics
```

To work on Juice without hardware, run its service against simulated boards and the dashboard's dev server (see `apps/juice/README.md`):
```bash
cd apps/juice/service && uv run juice sim
npm run dev:juice
```

To format the code:
```bash
npm run format
```

To update the event/team database:
```bash
cd util
uv run python main.py
```

## Running in Production

To start in production mode:
```bash
npm start
```
