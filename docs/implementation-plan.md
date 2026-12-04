# Switchboard — Implementation Plan (90-Minute Assessment)

## 1. Context & Constraints

- **Goal:** Build **Switchboard**, a multi-tenant shared team inbox where human support agents log in via OIDC, receive customer messages from Pigeon, claim/close/reopen conversations, reply reliably, and see real-time updates over WebSockets.
- **Scoring Priority (`BRIEF.md`):**
  - Automated harness (`harness/check.js`, Levels 1–5): **85 / 100 pts** (0 pts if server fails to start via `switchboard.json`).
  - Security beyond the check: **4 pts**
  - Data model, structure, code quality & tests: **5 pts**
  - Frontend & scope/tradeoff decisions: **3 pts**
  - AI workflow logs (`ai-logs/`): **3 pts**
  - Bonus billing (`BONUS_BILLING.md` / Paybox): **+10 bonus pts** (strictly after core + Levels 1–5 are green).
- **Hard Operational Constraints:**
  - Server must listen on `process.env.PORT` and read all URLs/secrets from environment variables (`.env.example` / `scaffold/server/src/config.ts`).
  - `switchboard.json` must start the server cleanly from a fresh clone on Node 22.
  - Stop local dev servers before running `npm run check` / `npm run check:full` (the check binds `:4000` as a load balancer and wipes app data via `POST /__grader/reset`).
  - Built in the `starter/` directory (initialized as our own private GitHub repo while working, made public at submission).

---

## 2. Recommended Stack & Architecture

### Stack Choice (Keep `scaffold/` — Zero Unnecessary Frameworks)
Using the provided `scaffold/` keeps `switchboard.json`, `config.ts`, `db.ts`, `redis.ts`, and Vite proxy wiring working out of the box:

- **Backend (`scaffold/server`):** Node 22 + Express 4 + TypeScript (`tsx`) + native `mongodb` v7 driver + `ioredis` v6.
  - **Minimal additions:** `ws` + `@types/ws` (WebSocket server attached to `http.Server`), `cookie-parser` + `@types/cookie-parser` (or a small helper).
  - **Zero-dependency OIDC + PKCE:** Use Node 22's built-in `fetch` + `node:crypto` (`generateKeyPairSync`/JWK `createPublicKey` for RS256 ID token verification against `/.well-known/openid-configuration` and `/jwks`, plus SHA-256 `S256` PKCE). Avoids heavy OIDC client library version friction.
  - **Zero-dependency Tests:** Use Node 22's built-in `node --test` (`node:test` + `node:assert/strict`) with `tsx` for fast unit tests on signature verification, state transitions, and claim/rate-limit logic.
- **Frontend (`scaffold/web`):** React 19 + TypeScript + Vite 8 + plain CSS (no UI framework setup overhead).
- **Data Stores:** MongoDB (`:27017`) for durable state & outbox; Redis (`:6379`) for shared sessions, PKCE state, distributed per-workspace rate limiting/cool-off, and cross-instance WebSocket pub/sub.
- **Cut for 90-min scope (unless ahead of schedule):** Elasticsearch (`up:search`) and Paybox billing (`BONUS_BILLING.md`). Attempt E2EE Private Notes (`PROTOCOL.md`) only as a clean Phase 5 stretch if Levels 1–5 are already passing.

### Architecture Overview

```
Pigeon (:4010) ──POST /webhooks/pigeon──▶ [ LB :4000 ] ──▶ App Instances (:4001, :4002...)
                                                              │          │
Mock IdP (:4020) ◀── /auth/login & /auth/callback ────────────┤          ├── Redis (:6379)
                                                              │          │    - sessions & PKCE state
React App (:5173) ◀── HTTP /api + WS /ws?workspace=... ───────┘          │    - per-ws token bucket & Retry-After cool-off
                                                                         │    - pub/sub channel ws:<workspace>
                                                                         ▼
                                                                   MongoDB (:27017)
                                                                    - webhook_events (dedup)
                                                                    - conversations (atomic claim)
                                                                    - messages (inbound + outbound outbox)
                                                                    - ws_counters + ws_events (seq replay)
```

### Key Reliability & Contract Design Decisions

1. **Webhook Ingestion (`POST /webhooks/pigeon`):**
   - Capture raw request bytes (`express.raw({ type: 'application/json' })` or `express.json({ verify })` storing `rawBody`) before parsing.
   - Verify `x-pigeon-signature: t=<unix>,v1=<hex>` using `crypto.timingSafeEqual` against HMAC-SHA256(`"${t}.${rawBody}"`, `PIGEON_WEBHOOK_SECRET`).
   - Reject missing/malformed signature, bad HMAC, or `Math.abs(nowSec - t) > 300` with `401` (never `5xx`).
   - Reject unparseable JSON (after valid signature) with `400` (never `5xx`).
   - Return `200` and ignore unknown `type`, unknown `workspace`, or `message.status` for an unknown `client_ref` (`PIGEON.md` Level 4 rules).
   - **Idempotency & Ordering:**
     - Unique index on `webhook_events.event_id` (and `messages` unique sparse index on `{ workspace, pigeon_message_id }`) prevents duplicate inbound rows even under concurrent bursts or duplicate deliveries.
     - Store `occurred_at` as a `Date`; always query inbound messages sorted by `{ occurred_at: 1, pigeon_message_id: 1 }` so out-of-order webhooks produce **0 inversions**.
     - Status transitions obey monotonic rank (`queued < sent < delivered | failed`) so an out-of-order `sent` webhook never overwrites `delivered` or `failed`.
     - Persist first, then return `200` quickly (target p95 < 100ms, well below the 1000ms threshold).

2. **Durable Outbound Pipeline & Shared Rate Limiting (Levels 1, 2, 3):**
   - `POST /__grader/reply` and agent reply endpoints **never call Pigeon inline**. They validate the workspace, upsert the conversation `{ workspace, contact }`, insert/dedup the outbound message by unique `{ workspace, client_ref }` (`status: 'queued'`), and return `202` immediately.
   - A background outbox loop runs on **every server instance** (woken immediately on local enqueue + polling every ~250ms):
     - Atomically acquires a short lease (`lease_owner`, `lease_expires_at = now + 20s`) via `findOneAndUpdate` on due `queued` messages (`next_attempt_at <= now`). If an instance dies (`kill -9` in Level 2 or permanent death in Level 3), remaining/restarted instances reclaim expired leases well within the 60s failover window.
     - Checks a **Redis Lua script** before calling Pigeon: enforces shared per-workspace `cooloff:<workspace>` (set whenever any instance receives `429` + `Retry-After`) and a shared per-workspace token bucket (`capacity: 8`, `refill: 4/s`—configured slightly conservative e.g. `7` / `3.8/s` to avoid `429` bursts).
     - Calls `POST /v1/messages` with `Idempotency-Key: ${workspace}:${client_ref}` and an HTTP timeout (e.g. `8000ms`) so Pigeon's 12s slow-response simulation does not stall the worker; on retry, Pigeon replays the original `200` without double-sending.
     - On `503` / network error (outages), backs off with jitter (e.g. `1s, 2s, 4s`, capped at `5s`) without hammering Pigeon (`requestsDuringOutage` penalty check).
     - On `200`, atomically updates `queued -> sent` (guarded by `status: 'queued'` so earlier status webhooks are preserved) and stores `pigeon_id`.

3. **Atomic Claim (`POST /__grader/claim` & UI Claim):**
   - Single atomic `conversations.findOneAndUpdate` with filter `{ workspace, contact, $or: [{ assignee: null }, { assignee: agent }] }`, `$set: { assignee: agent }`, `$setOnInsert: { workspace, contact, status: 'open', ... }`, `upsert: true`.
   - Catch MongoDB duplicate key error (`code === 11000`, which occurs when another agent already holds the conversation and `$or` misses) and return `409`; return `200` on success (including idempotent re-claim by the current holder).

4. **Auth, Tenant Isolation & Cross-Instance Real-Time (Level 5):**
   - `GET /auth/login`: generate PKCE `code_verifier`, `code_challenge` (`S256`), `state`, `nonce`; store in Redis (`pkce:<state>`, TTL 10m) so `/auth/callback` works regardless of which instance handles the callback; redirect to IdP `/authorize`.
   - `GET /auth/callback`: exchange code at IdP `/token` with `code_verifier`, verify ID token RS256 signature via cached JWKS + `iss`/`aud`/`exp`/`nonce`, create opaque session in Redis (`sess:<id>`), set `HttpOnly; SameSite=Lax; Path=/` cookie, redirect to `config.webOrigin`.
   - Middleware enforces `401` without valid session, `403` if requested `workspace` is not in `user.workspaces`.
   - **WebSocket (`GET /ws?workspace=<id>&after=<seq>`):**
     - Authenticate cookie + workspace membership during HTTP `upgrade` (destroy/401/403 socket before handshake if invalid).
     - Every state change (`message.inbound`, `message.status`, `conversation.assigned`, `conversation.status`) increments a per-workspace atomic `seq` counter in MongoDB (`ws_counters`), inserts into `ws_events`, and publishes JSON to Redis channel `ws:<workspace>`.
     - On connect with `after=<N>`, query `ws_events` for `seq > N` sorted ascending, buffer live Redis pub/sub frames during replay, then flush while tracking `lastSentSeq` per socket so frames are strictly increasing with zero gaps or duplicates.

---

## 3. Prioritized Implementation Phases (90-Minute Timeline)

Follow `BRIEF.md`'s recommended progression (**Level 1 -> Level 5 -> Level 2 & 3 -> Frontend -> Polish/Tests/Docs**), keeping `npm run check` passing from the end of Phase 1 onward.

### Phase 0 — Environment & Baseline Verification (0:00 – 0:10)
- Initialize git repository in `starter/` (`git init`, commit starter baseline, push to private GitHub repo).
- Start services (`npm run up` or `npm run mocks` + local MongoDB/Redis) and run `npm run doctor` to verify `:27017`, `:6379`, `:4010`, `:4020`, `:4030`.
- Install scaffold dependencies (`npm run scaffold:install`) and add `ws`, `@types/ws`, `cookie-parser`, `@types/cookie-parser` to `scaffold/server`.
- Verify `scaffold/server` and `scaffold/web` typecheck and boot.
- **Milestone commit:** `"chore: initialize repo and verify harness services"`

### Phase 1 — Core Data Layer, Webhook Ingestion, Outbox & Grader Contract (0:10 – 0:35)
- Create MongoDB schema/indexes initializer (`conversations`, `messages`, `webhook_events`, `ws_counters`, `ws_events`) run on server startup (and recreated after `/__grader/reset` if collections are dropped).
- Implement `POST /webhooks/pigeon` with raw-body HMAC + 5-min timestamp validation (`401`/`400`/`200` rules), deduplication, and `occurred_at` preservation.
- Implement core domain services shared by both `/__grader/*` and `/api/*`:
  - `enqueueOutboundReply({ workspace, contact, text, client_ref })`
  - `claimConversation({ workspace, contact, agent })`
  - `getSnapshot()` and `resetAll()`
- Implement the durable outbox worker with MongoDB leases + Redis Lua token bucket & `Retry-After` cool-off + `Idempotency-Key` + HTTP timeout + outage backoff.
- Implement `/__grader/reset`, `/__grader/snapshot`, `/__grader/reply`, `/__grader/claim` guarded by `x-grader-token`.
- **Gate:** Stop dev server, run `npm run check` (Level 1). Fix any issues until Level 1 is 24/24.
- **Milestone commit:** `"feat: webhook ingestion, durable outbox, atomic claim, and level 1 pass"`

### Phase 2 — OIDC Auth, Tenant Isolation & Multi-Instance WebSockets (0:35 – 0:55)
- Implement OIDC discovery + JWKS verification + PKCE (`GET /auth/login`, `GET /auth/callback`, `POST /auth/logout`, `GET /api/me`) backed by Redis.
- Implement authenticated workspace-scoped API routes:
  - `GET /api/conversations?workspace=<id>` (paginated, newest activity first, filterable by `open`/`closed`/`mine`)
  - `GET /api/conversations/:contact/messages?workspace=<id>` (ordered by `occurred_at` ascending)
  - `POST /api/conversations/:contact/claim?workspace=<id>`
  - `POST /api/conversations/:contact/status?workspace=<id>` (close / reopen)
  - `POST /api/conversations/:contact/reply?workspace=<id>`
- Implement `GET /ws?workspace=<id>&after=<seq>` with upgrade auth/tenant rejection, MongoDB `ws_events` replay, and Redis pub/sub live fan-out.
- **Gate:** Run `npm run check -- --levels 5` and `npm run check:full` (Levels 1, 2, 3, 5). Verify crash recovery (`kill -9`), multi-instance rate limiting, failover, and WebSocket replay all pass.
- **Milestone commit:** `"feat: oidc pkce auth, tenant isolation, and multi-instance websocket replay"`

### Phase 3 — React Agent Inbox UI (0:55 – 1:15)
- Build a clean, usable 2-pane / 3-pane React UI in `scaffold/web`:
  - **Auth & Workspace Switcher:** Redirect to `/auth/login` when unauthenticated; workspace selector (for multi-workspace users like `u_eli`), user badge, and logout.
  - **Conversation List (Left Pane):** Sorted newest activity first, pagination ("Load more"), status filter (`All` / `Open` / `Closed`), assignee badge, and unread/last-message preview.
  - **Thread & Composer (Right Pane):** Ordered message timeline (inbound + outbound), outbound delivery status badges (`queued`, `sent`, `delivered`, `failed`), **Claim / Release** button, **Close / Reopen** toggle, and reply box generating a stable `client_ref` per send (preventing double-submit).
  - **Live Sync:** Auto-reconnecting WebSocket client tracking `lastSeq` (`&after=${lastSeq}`) to update conversations, messages, statuses, and assignments in real time without refresh.
- **Gate:** Manual end-to-end walkthrough in browser (`npm run scaffold:server` + `npm run scaffold:web` + `npm run drizzle`): login as `u_ben` and `u_eli`, switch workspaces, claim, reply, watch status change, close/reopen, test disconnect/reconnect.
- **Milestone commit:** `"feat: react shared inbox UI with live websocket updates"`

### Phase 4 — Unit Tests, Edge-Case Hardening & Stretch Check (1:15 – 1:35)
- Add focused unit tests (`node --test`) for the 3 highest-risk logic areas:
  1. Pigeon webhook signature + timestamp window + Level 4 response codes (`401` forged/stale, `400` bad JSON, `200` unknown type/workspace/client_ref).
  2. Monotonic message status state machine (`delivered`/`failed` not overwritten by late `sent` or `queued`) and inbound ordering.
  3. Outbox idempotency & atomic claim race behavior.
- Review `PIGEON.md` "How your endpoint must answer" table row-by-row for Level 4 readiness.
- **Optional Stretch (ONLY if Phase 1–4 are complete before 1:20):**
  - E2EE Private Notes (`notes` stored as `{ ciphertext, iv, key_version }` opaque to the server, browser Web Crypto AES-GCM with workspace key / `PROTOCOL.md`). Skip if time is tight rather than risking regressions.
- **Milestone commit:** `"test: add unit tests for webhook verification, status ordering, and claims"`

### Phase 5 — Final Verification, Docs & Submission (1:35 – 1:50 / 2:00)
- Stop all dev servers; run `npm run check:full` to generate final `CHECK_REPORT.json`.
- Run server & web typechecks (`npm --prefix scaffold/server run typecheck`, `npm --prefix scaffold/web run typecheck`) and unit tests.
- Write/update `README.md` (clean-clone setup & commands) and `DECISIONS.md` (what was built, what was cut and why, assumptions, known gaps).
- Export AI session transcripts unmodified into `ai-logs/`.
- Verify clean repo root (no `.env`, no `node_modules` tracked).
- Final commit, push to GitHub, switch repo visibility to **Public**, verify in an incognito browser tab, and submit the form with the exact 40-char `git rev-parse HEAD` commit SHA.

---

## 4. Essential Features & Deliverables

### Essential Product & Contract Features (Must-Have)
- `GET /healthz` returning `200` only after MongoDB/Redis connections & indexes are ready.
- `POST /webhooks/pigeon` with raw-body HMAC verification, 5-min replay protection, deduplication, and full `PIGEON.md` Level 4 status-code compliance.
- Durable MongoDB outbox + Redis distributed rate limiter/cool-off + `Idempotency-Key` + `AbortSignal` timeout handling for Pigeon sends.
- Atomic conversation claim/close/reopen + paginated workspace-isolated inbox API.
- OIDC Authorization Code + PKCE (`S256`) login flow (`/auth/login`, `/auth/callback`, `/api/me`), Redis sessions, strict `401`/`403` workspace isolation.
- Multi-instance WebSocket `/ws?workspace=<id>&after=<seq>` with strictly monotonic per-workspace `seq` and gap-free reconnect replay.
- Grader endpoints: `POST /__grader/reset`, `GET /__grader/snapshot`, `POST /__grader/reply`, `POST /__grader/claim` gated by `x-grader-token`.
- Usable React frontend covering login, workspace switching, inbox list, message thread, claim/close/reopen, reply with status badges, and live WebSocket updates.

### Explicit Scope Cuts (Documented in `DECISIONS.md`)
- **Cut:** Paybox bonus billing (`BONUS_BILLING.md`) — only pursue after 85/85 automated readiness; 10 bonus points do not offset core reliability losses.
- **Cut:** Elasticsearch search (`up:search`) — adds ~1.5 GB container memory and indexing sync complexity for zero automated check points.
- **Stretch / Conditional:** E2EE Private Notes (`PROTOCOL.md`) — implement only if Phases 1–4 finish ahead of schedule.

### Required Repository Deliverables
- `switchboard.json` (verified `install`, `start`, `health`)
- `README.md` (clean-clone instructions)
- `DECISIONS.md` (half-page: built, cut, assumptions, known bugs/limitations)
- `CHECK_REPORT.json` (generated by final `npm run check:full`)
- `ai-logs/` (raw exported AI session transcripts)
- `PROTOCOL.md` (only if E2EE private notes are implemented)

---

## 5. Testing & Submission Checklist

### Automated & Functional Verification
- [ ] `npm run doctor` reports all required services (`mongo`, `redis`, `pigeon`, `idp`) passing.
- [ ] `npm --prefix scaffold/server run typecheck` and `npm --prefix scaffold/web run typecheck` pass with 0 errors.
- [ ] `npm --prefix scaffold/web run build` succeeds cleanly.
- [ ] Unit tests (`node --test`) pass after final edits.
- [ ] All local dev servers stopped before running check.
- [ ] `npm run check:full` completes cleanly and writes `CHECK_REPORT.json` (Levels 1, 2, 3, 5).
- [ ] Every row in `PIGEON.md` *"How your endpoint must answer"* verified (Level 4 readiness).
- [ ] Manual browser test on `http://localhost:5173`: OIDC login, multi-workspace switch (`u_eli`), tenant isolation, claim, reply status lifecycle, live WS updates, reconnect.

### Submission Hygiene (`SUBMISSION.md`)
- [ ] `README.md`, `DECISIONS.md`, `switchboard.json`, `CHECK_REPORT.json`, `ai-logs/` all present at repository root.
- [ ] `PROTOCOL.md` present if and only if encrypted notes were built.
- [ ] No `.env` and no `node_modules/` committed (`git status` / `.gitignore` checked).
- [ ] `git add -A && git commit -m "final" && git push` completed before deadline.
- [ ] `git rev-parse HEAD` copied (exact 40-char commit SHA).
- [ ] GitHub repository switched from Private to **Public** and verified in a private/incognito browser window.
- [ ] Submission form submitted before 2:00 with name, email, repo URL, commit SHA, and AI tools used.
