# Switchboard

Shared multi-tenant customer-support inbox built on Express, TypeScript, MongoDB, Redis, WebSockets, and React.

## Prerequisites

- **Node.js** `>= 22`
- **Docker & Docker Compose** (for MongoDB, Redis, Pigeon, Mock IdP, and Paybox), or local MongoDB/Redis with `npm run mocks`

## Run From a Clean Clone

1. **Start infrastructure and simulators:**
   ```bash
   npm run up
   npm run doctor
   ```

2. **Install dependencies** (also configured in `switchboard.json`):
   ```bash
   npm run scaffold:install
   ```

3. **Start the backend and React frontend in development:**
   ```bash
   npm run scaffold:server   # Express + WebSocket server on http://localhost:4000
   npm run scaffold:web      # Vite + React app on http://localhost:5173
   ```

4. **Open the app:** Visit `http://localhost:5173` and sign in via the Mock IdP (`u_asha`, `u_ben`, `u_chloe`, `u_dev`, or `u_eli`).

All environment variables default to the harness values in `.env.example` (via `scaffold/server/src/config.ts`), so no `.env` file is required locally. To override settings, copy `.env.example` to `.env`.

## Production Start (`switchboard.json`)

```bash
npm run scaffold:install
npm --prefix scaffold/server start
```

The server reads `PORT` from the environment and exposes `GET /healthz` (`200` once MongoDB indexes, Redis ping, WebSocket subscriber, and outbox worker are ready).

## Tests & Verification

Stop any running dev server on port `4000` before running the harness check.

```bash
# Typechecks & frontend build
npm --prefix scaffold/server run typecheck
npm --prefix scaffold/web run typecheck
npm --prefix scaffold/web run build

# Unit & Level 4 HTTP contract tests
npm --prefix scaffold/server test
npm --prefix scaffold/server run test:integration

# Grading harness
npm run check         # Level 1
npm run check:full    # Levels 1, 2, 3, and 5 -> writes CHECK_REPORT.json
```

## Architecture Summary

- **`scaffold/server/src/routes/webhooks.ts` & `pigeon.ts`**: Raw-body HMAC-SHA256 verification (`x-pigeon-signature`) with 5-minute replay rejection (`401`), JSON validation (`400`), idempotent `message.inbound` / `message.status` handling, and `200` ignore rules per `PIGEON.md`.
- **`scaffold/server/src/services/inbox.ts` & `outbox.ts`**: MongoDB-backed durable outbox with instance leases (`18s`), `Idempotency-Key` retries, and Redis Lua per-workspace rate limiting + shared `Retry-After` cool-off; atomic `findOneAndUpdate` conversation claiming (`200` / `409`).
- **`scaffold/server/src/services/oidc.ts` & `routes/auth.ts`**: OIDC Authorization Code + PKCE (`S256`) flow with JWKS RS256 ID-token verification and Redis-backed sessions/PKCE state for multi-instance compatibility.
- **`scaffold/server/src/ws.ts` & `events.ts`**: Authenticated, workspace-isolated WebSocket `/ws?workspace=<id>&after=<seq>` backed by per-workspace monotonic `seq` counters in MongoDB (`ws_events` replay) and Redis Pub/Sub cross-instance fan-out.
- **`scaffold/web/src/`**: React inbox UI with workspace switching, paginated conversation list, status filters, ordered message timeline, claim/release, close/reopen, reply status badges, and auto-reconnecting WebSocket sync.
