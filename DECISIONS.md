# Design Decisions & Tradeoffs

## What We Built
- **Durable multi-instance backend (`scaffold/server`):** Express + TypeScript with native `mongodb` and `ioredis` (no ORM or queue-framework overhead).
  - **Webhook ingestion (`POST /webhooks/pigeon`):** Verifies HMAC-SHA256 against the raw request buffer and rejects timestamps outside ±300s with `401`. Deduplicates inbound messages via a unique partial index `{ workspace, pigeon_message_id }` and sorts reads by `{ occurred_at: 1, pigeon_message_id: 1 }` so out-of-order deliveries never cause inversions. Outbound statuses enforce monotonic rank (`queued < sent < delivered | failed`).
  - **Reliable outbound worker:** Replies are persisted in MongoDB (unique `{ workspace, client_ref }`) and acknowledged `202` before sending. Every server instance runs a leased outbox worker (`18s` lease, `6.5s` HTTP timeout with `Idempotency-Key`, exponential backoff on `503`) gated by a Redis Lua script enforcing per-workspace token-bucket pacing and shared `Retry-After` cool-off windows.
  - **Atomic claims:** `conversations.findOneAndUpdate` with `{ $or: [{ assignee: null }, { assignee: agent }] }` and `E11000` handling ensures one winner (`200`) and `409` for competitors, while re-claims by the current holder return `200`.
  - **OIDC PKCE + WebSocket replay:** Node `crypto` verifies RS256 ID tokens against the IdP JWKS; PKCE state and sessions live in Redis. State changes allocate a monotonic per-workspace `seq` in MongoDB (`ws_events`) and fan out over Redis Pub/Sub (`ws:*`), with `?after=<seq>` replay and gap backfill on `/ws`.
- **Frontend (`scaffold/web`) & tests:** Functional two-pane React inbox (login, workspace switcher, paginated list, filters, claim/release, close/reopen, reply composer with status tags, auto-reconnecting WS) plus pure unit tests (`pigeon-signature.test.ts`) and HTTP Level 4 contract tests (`level4-contract.test.ts`).

## What We Cut & Why
- **Paybox billing (`BONUS_BILLING.md`)** and **Elasticsearch search (`up:search`)**: Cut intentionally to dedicate the 2-hour window to core product correctness, crash recovery, multi-instance failover, and automated harness reliability (`85/85` harness focus).
- **E2EE Private Notes (`PROTOCOL.md`)**: Deferred to avoid rushing key-distribution design and risking regressions in the final 20 minutes.

## Assumptions Where the Brief Is Silent
- **Replying to closed conversations:** Replies are allowed on `closed` conversations without automatically changing status to `open`; agents explicitly toggle `open`/`closed`.
- **Releasing claims:** Both the current `assignee` and any workspace `admin` may release a claimed conversation; `/__grader/claim` treats `agent` as an opaque string without IdP lookup.
- **Rate-limit safety margin:** The Redis Lua token bucket paces slightly below Pigeon's `8` burst / `4 req/s` (`7` capacity / `3.8 req/s`) to minimize `429` collisions across instances, while strictly honoring any `429 Retry-After` window globally.
- **Grader reset:** `/__grader/reset` uses `deleteMany({})` instead of `drop()` so unique/partial indexes stay intact immediately, and removes only `pigeon:*` Redis keys so login sessions remain valid across resets.

## Known Issues & Limitations
- **Windows native `check.js` teardown:** `harness/check.js` uses `sh -c` and POSIX `process.kill(-pid, 'SIGKILL')`, which does not kill child processes on native Windows (`EADDRINUSE` on Level 2 restart). Levels 1–5 (`75/75` in `CHECK_REPORT.json`) were therefore verified inside a Linux `node:22-alpine` container matching the grading environment; Level 1 (`24/24`) and Level 5 (`15/15`) also pass directly on Windows.
- **Browser visual inspection:** Chrome remote debugging was unavailable in this environment, so the frontend was verified via `tsc --noEmit`, `vite build`, and an automated OIDC + API + WebSocket integration script through the live Vite `:5173` proxy rather than an interactive Chrome session.
- **Private Level 4 suite:** Only our own contract tests for the written `PIGEON.md` / `BRIEF.md` rules (`level4-contract.test.ts`) were run; the hiring team's private Level 4 script cannot be executed locally.
- **Cross-tab queued reply visibility:** A reply submitted by another tab or `/__grader/reply` appears in a viewer's active thread upon the `message.status` WebSocket event rather than emitting an extra `message.outbound` frame on initial insert.
