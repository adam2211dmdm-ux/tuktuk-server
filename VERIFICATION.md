# VERIFICATION.md — TukTuk v2 online server

Date: 2026-11-28. Run by the server agent (no Vercel account, no
Upstash instance, no deploy from here).

## Test command

```bash
cd ~/workspace/goals/goal/files/tuktuk-server
npm test        # node test/local-test.cjs
```

## Result: 105 passed, 0 failed (94 local + 11 Upstash-path)

Two layers in `test/local-test.cjs` plus a third in
`test/upstash-path-test.cjs` (new, 2026-11-28 — see the incident
section below). Run both with one command:

### (A) Pure-logic tests (24 checks, in-process, `lib/logic.js`, no I/O)

- `normalizePhone`: `+20 100 123-4567` → `01001234567`;
  `201001234567` (12 digits) → `01001234567`; `0100 123 4567`
  unchanged; empty → empty.
- `distanceKm`: same point = 0; 0.01° ≈ 1.47 km (in range 1.4–1.55).
- `hasLocation`: (0,0) false; (0,31) true.
- `nextCaptainNumber`: smallest free with a gap (1,3 → 2); empty → 1.
- `dedupeCaptains`: one record per phone; approved record kept over a
  newer pending duplicate; ratings merged (2+3=5, count 1+1=2).
- `assignNext`: nearest captain first when both have GPS; number order
  when the request has no GPS; busy captain skipped; suspended /
  unavailable / pending skipped (only GPS-less #3 left); nobody
  eligible → `waiting` + `retryAt = now+15000`.
- `tick`: 30 s timeout moves the offer #2 → #1 (`rejectedBy="2"`),
  then → #3 (`rejectedBy="2,1"`), then queue exhausted → `waiting` +
  `retryAt`; after the retry delay the round restarts with
  `rejectedBy` cleared and the offer back on #2. A `cancelled`
  request stays cancelled through `tick()`.

One test bug was found and fixed during this run: the `tick` test
initially failed 3 checks because the request had never been added to
the state's request list (so `tick()` never saw it). The server code
was correct — the test setup was fixed (push the request into
`state.requests` before ticking) and all 3 checks then passed. The
live HTTP tests below had already covered the same paths end-to-end.

### (B) Live HTTP tests (65 checks, real `api/` handlers via `test/serve.cjs` on localhost:18731, in-memory store)

- **health**: `ok:true`, `mode:"memory"`; `POST /api/state` → 405;
  unknown action → 400.
- **create → offered to nearest captain**: pickup (30.0,31.0), #2 at
  (30.01,31.01), #1 far, #3 no GPS → offered to #2. **Idempotent:**
  same id twice → exactly 1 request.
- **30 s timeout → next captain** (via `save` with `assignedAt` 31 s
  in the past + lazy tick on `GET /api/state`): #2 → #1
  (`rejectedBy="2"`) → #3 (`rejectedBy="2,1"`) → queue exhausted
  (`waiting`, `retryAt` in the future).
- **Retry round**: `retryAt` in the past → re-offered to #2,
  `rejectedBy` cleared. **Manual `assignNext`** re-offers an offered
  request; `assignNext` on a cancelled request → 400.
- **Cancel never retries**: cancel → `cancelled`, `assignedCaptain 0`,
  `retryAt 0`; forcing `retryAt` into the past + tick leaves it
  `cancelled`. Cancelling again → `{ok:false, reason:"not_cancellable"}`.
- **Rate once**: rating before `done` → `not_done`; after `done` →
  ok, `rating 5`, captain `ratingSum 5 / ratingCount 1`; second rating
  → `already_rated`; stars 9 → `invalid_stars`.
- **Approve grants smallest free number + delete frees it**: approve
  → 1, 2, 3; delete #3; next approval gets **3** (not 4).
- **Register same phone twice = one record**: `+20 100 111 2222` vs
  `0100 111-2222` → 1 captain; re-registering after approval returns
  the approved record (same id, still #1, no new number).
- **Complaint flow**: append ok; same id twice → 1 complaint;
  `complaintStatus` → `warned`; wrong hash → 401; invalid status → 400.
- **Suspend blocks offers**: #1 made nearest then suspended → new
  request offered to someone else (not #1); suspended captain's
  `setAvailable true` stays `false`; after unsuspend he can go
  available again.
- **AdminHash gating**: approve / delete / complaintStatus with the
  wrong hash → 401; `checkAdmin` correct → `{ok:true}`, wrong →
  `{ok:false}`; `changeAdmin` wrong old hash → 401, bad new hash → 400.
  (A successful `changeAdmin` is NOT tested over HTTP — it would
  change the shared test state; the 400/401 guards are tested.)
- **Reject flow**: pending captain rejected with reason, recorded.
- **idphoto round-trip**: small JPEG upload → ok; GET with admin hash
  returns the identical base64; GET wrong/missing hash → 401; GET
  unknown captain → 404; 260 KB upload → 400 `photo_too_large`;
  PNG bytes → 400 `invalid_photo`; garbage base64 → 400; the stored
  photo is intact after the rejected uploads.
- **`idPhotoUri` is `""`** for every captain in `/api/state`.
- **Payment**: `payment:"visa"` on create → 400 `invalid_payment`.

### (C) Upstash-path tests (11 checks, `test/upstash-path-test.cjs`, stubbed `fetch`)

- **Empty store via the Upstash path is NOT an error:** `GET /api/state`
  on a fresh (key-missing) store returns 200 with an empty state; register
  then returns the captain on the next read. (This is the repro of the
  reported incident — it passes, which rules out the "missing key"
  hypothesis: `loadState()` already handled a null GET.)
- **Auth failure reproduces the live symptom exactly:** bad token →
  `GET /api/state` 500 `server_error` AND `GET /api/health` →
  `mode:"upstash_error"`, `redisError:"unauthorized"`.
- **Network failure (wrong URL):** `GET /api/state` 500; health →
  `upstash_error` + `redisError:"unreachable"`.
- **Non-JSON answer (wrong host):** health → `upstash_error` +
  `redisError:"http_404_non_json"`.
- **Lock-release failure is harmless:** a throwing lock `DEL` in the
  `withState` finally-block no longer fails the read (`GET /api/state`
  still 200).
- **Ping timeout:** a hanging Upstash + 50 ms ping timeout →
  `{ok:false, error:"timeout"}`.

## Incident 2026-11-28 ~21:27 EET — GET /api/state 500 on the live server

- **Observed (confirmed twice, browser + curl):** `GET /api/health` →
  `{"ok":true,"mode":"upstash"}` but `GET /api/state` → HTTP 500
  `{"error":"server_error"}`. `POST /api/action` (`checkAdmin`, wrong
  hash) → also HTTP 500 — so EVERY Redis-touching endpoint failed,
  not just `/api/state`.
- **Ruled out:** (1) an empty/missing Redis key — the stubbed-Upstash
  test above returns 200 on a fresh store, and `loadState()` already
  returned `emptyState()` on a null GET; (2) a code-version mismatch —
  the deployed `lib/redis.js` and `lib/state.js` fetched from GitHub
  `main` are identical to this workspace; (3) a protocol mismatch —
  the POST-JSON-array call matches the official Upstash REST docs
  (verified 2026-11-28) and the same pattern works live in the
  CineReels points server.
- **Root cause:** the deployed Vercel function cannot talk to Upstash
  at all. The first Redis call (`acquireLock` → `SET … NX EX 5`)
  throws before `loadState` is ever reached, and the handler maps any
  throw to the generic 500. The two failure modes that reproduce the
  symptom exactly are a wrong/revoked REST token (Upstash 401
  `{"error":"unauthorized"}`) and a wrong REST URL (fetch throws, or a
  non-JSON answer). Both are deployment configuration — the Vercel
  env vars `UPSTASH_REDIS_REST_URL` / `UPSTASH_REDIS_REST_TOKEN` —
  not application code. The old `/api/health` made it invisible: it
  reported `mode:"upstash"` from env-var presence alone without ever
  contacting Redis.
- **Fix in this change:** (1) `lib/redis.js` — `upstashCmd` maps
  failures to short safe codes (never the URL/token) and a new
  `Store.ping()` (PING + timeout, never throws); (2) `api/health.js`
  — actually PINGs Redis and reports `mode:"upstash"` only when the
  ping succeeds, else `mode:"upstash_error"` + `redisError` code;
  (3) `lib/state.js` — a failing lock `DEL` in the `finally` block
  can no longer turn a good read into a 500.
- **Still needs a human (deploy + env-var check):** after redeploy,
  read `GET /api/health` — `mode:"upstash"` means Redis is reachable
  and `/api/state` should be 200; `upstash_error` + `unauthorized`
  means the token in Vercel is wrong (copy the Token from the Upstash
  console database page into `UPSTASH_REDIS_REST_TOKEN`); `unreachable`
  / `http_404_non_json` means the URL is wrong (copy the HTTPS REST
  URL, NOT the `rediss://` connection URL, into
  `UPSTASH_REDIS_REST_URL`); then Redeploy in Vercel. See README.md
  "Diagnosing a 500 on /api/state".

## Not verified here

- **No live Vercel deploy** (no account here) — deploy is Adam's
  phone steps in README.md.
- **No real Upstash instance** — the Upstash REST path in
  `lib/redis.js` was not exercised against a live database; only the
  in-memory fallback ran. First-deploy curl smoke test in the README
  covers this.
- **No Android client test** — the client is built by a sibling agent
  against the same frozen spec.
- **No load test.**
- **No live Upstash check of the fix** — the new `upstash_error`
  health reporting was verified only against a stubbed `fetch`; the
  first live `/api/health` read after redeploy is the real check.
