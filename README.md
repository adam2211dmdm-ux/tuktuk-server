# TukTuk Borg El Arab — v2 Online Server

Online (v2) backend for the TukTuk Borg El Arab app (Egypt, Arabic RTL,
cash-only rides). Replaces the v1 on-phone backend (`LocalBackend`) with
one shared state that every phone polls, so a customer on one phone and
a captain on another phone see the same queue, offers and trips in real
time (well — poll time; see Honest limits).

- Plain Node.js serverless functions, **zero dependencies** (global
  `fetch` only; Upstash is plain REST, no SDK needed).
- Storage: **Vercel serverless + Upstash Redis** — the same proven
  pattern as the CineReels points server (`lib/redis.js`: env-var
  family search + in-memory fallback for local tests).
- One Redis key holds the whole state; one GET per poll = 1 Redis
  command. Writes are GET state → mutate → SET state, guarded by a
  short NX lock.

## Honest limits — read this first

1. **Polling, not push.** There are no push notifications and no
   websocket. Phones poll `GET /api/state` every few seconds; an offer
   appears on the captain's phone on the next poll (a few seconds of
   delay is normal). The 30-second offer timer runs on the server
   (lazy `tick()` on every request), so timing is fair even if a phone
   is slow to poll.
2. **Single-document state.** The whole world (all captains, requests,
   complaints) is one JSON value in one Redis key. That is fine for a
   neighbourhood fleet (tens of captains, tens of live requests) and
   keeps every poll to a single Redis command — but it is not a design
   for hundreds of concurrent captains. If the fleet ever grows that
   big, the state must be split per entity.
3. **The write lock is best-effort.** A `SET NX EX 5` lock serialises
   writers, retried 3×, always released with a plain `DEL` (no token
   check). With 5 s TTL and millisecond-long critical sections the
   stale-lock risk is negligible at this scale, but two truly
   simultaneous writes can still interleave if the lock is lost.
4. **In-memory fallback does NOT persist on Vercel.** Without the
   Upstash env vars the server uses a per-instance `Map` (dev/test
   only). On Vercel each serverless instance has its own empty store —
   captains and requests would vanish between calls. Always set
   `UPSTASH_REDIS_REST_URL` / `UPSTASH_REDIS_REST_TOKEN` in production
   (the deploy steps below do this automatically via the integration).
5. **ID photos live in Redis, 30-day TTL, 250 KB cap.** A photo that is
   never re-uploaded disappears after 30 days. The client downscales
   to 800 px, quality 60, before uploading; the server rejects
   anything that still decodes to more than 250 KB or is not a JPEG.
6. **The admin hash is a hash, not a secret password store.** The seed
   hash below is already public in the v1 app source. Anyone who knows
   the admin *password* can compute the hash and call admin actions —
   that is the same security model as v1 (the hash *is* the credential
   here). Adam should change the admin password from inside the app
   after the first deploy (`changeAdmin`).
7. **No live Vercel deploy was done from here** — deployment is Adam's
   phone steps below. The Upstash REST path is written against the
   documented Upstash REST API (POST a JSON command array,
   `Authorization: Bearer <token>`, `{ "result": ... }`) but was only
   exercised against the in-memory fallback. Run the curl smoke test
   after the first deploy.
8. **No card payments, ever.** `payment` is `cash` or `transfer` only;
   anything else (e.g. `visa`) is rejected with `400 invalid_payment`.

## API contract

Base URL after deploy: `https://<project>.vercel.app`
(e.g. `https://tuktuk-server.vercel.app`).

All responses are JSON. Errors: `{ "error": "..." }` with HTTP
`400 / 401 / 404 / 405 / 429 / 500`. Business-rule failures for
`rate` / `cancel` return HTTP 200 with `{ "ok": false, "reason": "..." }`
instead (the client shows a message, it is not an error).

### Endpoints

| Endpoint | Method | Request | Response |
|---|---|---|---|
| `/api/health` | GET | — | `200 { "ok": true, "mode": "upstash", "redis": "ok", "time": <ms> }` when Redis answers the PING; `200 { "ok": false, "mode": "upstash_error", "redis": "error", "redisError": "<code>", "time": <ms> }` when the env vars are set but Redis is unreachable (see "Diagnosing a 500" below); `200 { "ok": true, "mode": "memory", ... }` with no Upstash env vars. Health **actually PINGs Redis** — the old version reported `mode:"upstash"` from env vars alone, which hid a dead token/URL while every real endpoint 500'd (incident 2026-11-28). |
| `/api/state` | GET | — | `200 { "ok": true, "state": {...}, "serverTime": <ms> }` — runs `tick()` first (lazy tick). In this response every captain's `idPhotoUri` is `""` (photos are fetched separately). |
| `/api/action` | POST | `{ "action": "...", ... }` (see below) | `200 { "ok": true, ... }` per action |
| `/api/idphoto` | POST | `{ "captainId": "...", "data": "<base64 JPEG>" }` | `200 { "ok": true }` — `400` if too big / not a JPEG |
| `/api/idphoto?id=...&adminHash=...` | GET | adminHash required | `200 { "ok": true, "data": "<base64 JPEG>" }` — `401` wrong/missing hash, `404` no photo |

### State shape (the single Redis key `tuktuk:v1:state`)

```json
{
  "captains": [ ... ],
  "requests": [ ... ],
  "complaints": [ ... ],
  "adminHash": "712af347c7918c53b90bfb927195aa07496dfb41517fafb8523a83d69440ff2b",
  "updatedAt": 0
}
```

`adminHash` is the SHA-256 hex of the admin password (seed = the hash
Adam set in v1; it is a hash, not a password, and it is already public
in the v1 app source). `updatedAt` is bumped on every write that
actually changes the state.

**Captain** — exact field names: `id, number, name, phone, idPhotoUri,
tukPhotoUri, available, lat, lng, locUpdatedAt, status
(pending|approved|rejected), rejectReason, createdAt, suspended,
ratingSum, ratingCount`. `number` is `0` until the admin approves.

**Request** — exact field names: `id, customerName, customerPhone,
pickup, pickupLat, pickupLng, destination, price, counterPrice, status
(waiting|offered|countered|accepted|done|cancelled), assignedCaptain,
rejectedBy` (comma list of captain numbers), `createdAt, assignedAt,
retryAt, payment (cash|transfer only), rating, ratingComment,
cancelledBy, cancelReason`.

**Complaint** — exact field names: `id, captainNumber, captainName,
customerName, customerPhone, requestId, destination, price, payment,
reason, details, createdAt, status (new|warned|suspended|resolved)`.

### Actions (`POST /api/action`, all run `tick()` first)

| Action | Body (besides `action`) | Response / rules |
|---|---|---|
| `create` | `{ req: {<full Req JSON, client-generated UUID id>} }` | Runs `assignNext`, returns `{ ok: true, req }`. **Idempotent:** if the id already exists the existing request is returned, no duplicate. |
| `save` | `{ req: {...} }` | Upserts the request as-is (accept / counter / done mutations), returns `{ ok: true, req }`. |
| `assignNext` | `{ id }` | Manual re-offer: clears `rejectedBy`, starts a fresh round, returns `{ ok: true, req }`. `400 not_offerable` unless the request is `waiting`/`offered`; `404` if unknown. |
| `rate` | `{ requestId, stars, comment }` | Only if the request is `done`, `rating == 0`, `assignedCaptain > 0`, stars 1–5. Sets the rating and adds to the captain's `ratingSum`/`ratingCount`. Returns `{ ok: true, req }` or `{ ok: false, reason: "not_done" \| "already_rated" \| "no_captain" \| "invalid_stars" }`. `404` if the request is unknown. |
| `cancel` | `{ requestId, by, reason }` | Only if status is `waiting`/`offered`/`countered`/`accepted`. Sets `cancelled`, `assignedCaptain 0`, `retryAt 0` — a cancelled request is never re-offered. Returns `{ ok: true, req }` or `{ ok: false, reason: "not_cancellable" }`. `404` if unknown. |
| `setLocation` | `{ number, lat, lng }` | Updates the captain's `lat`/`lng`/`locUpdatedAt`. `{ ok: true }`. `404` if the number is unknown. |
| `register` | `{ captain: {...client id, number 0, status pending} }` | **One phone = one record.** Phones are normalised (spaces/dashes stripped, `+20`→`0`, `20xxxxxxxxxxxx`→`0...`): a re-registration with the same phone merges into the existing record (approved > pending > rejected, then newest; ratings merged) and returns it — if an approved record exists it is returned as-is and **no new number** is issued. Returns `{ ok: true, id, captain }`. |
| `approve` | `{ captainId, adminHash }` | Admin only (`401` otherwise). Pending only (`400 not_pending`). Grants the **smallest free number** (1, 2, 3…; a deleted captain's number is reused), status `approved`, `available true`. Returns `{ ok: true, number }`. |
| `reject` | `{ captainId, reason, adminHash }` | Admin only. Pending only. Returns `{ ok: true }`. |
| `delete` | `{ captainId, adminHash }` | Admin only. Removes the captain (his number is freed for the next approval) and deletes his stored ID photo. `{ ok: true }`. |
| `setAvailable` | `{ number, available }` | The captain's own toggle. If the captain is suspended and `available` is `true`, availability stays `false`. Returns `{ ok: true, available: <actual> }`. |
| `suspend` | `{ number, suspended, adminHash }` | Admin only. Suspending also sets `available false`. `{ ok: true }`. |
| `complaint` | `{ complaint: {...client id...} }` | Appends (deduped by id). `{ ok: true }`. |
| `complaintStatus` | `{ id, status, adminHash }` | Admin only. Status must be `new`/`warned`/`suspended`/`resolved`. `{ ok: true }`. |
| `checkAdmin` | `{ hash }` | Returns `{ ok: <hash === state.adminHash> }` (HTTP 200 either way). The client sends the SHA-256 hex of the password, never plaintext. |
| `changeAdmin` | `{ oldHash, newHash }` | `oldHash` must match (`401` otherwise); `newHash` must be 64 hex chars. Sets `adminHash`. `{ ok: true }`. |

### Queue logic (ported faithfully from v1 `LocalBackend`)

- `assignNext` offers to the **nearest available approved captain
  first**. Distance decides **only** when the request has GPS **and
  both captains have GPS**; otherwise tuk-tuk number order wins (a
  captain without GPS is never pushed behind a higher-numbered captain
  just for lacking GPS). Skipped: pending / rejected / suspended /
  unavailable / already-rejected captains, and busy captains (a captain
  with another `offered` / `countered` / `accepted` request is never
  double-booked).
- If nobody is eligible: status `waiting`, `retryAt = now + 15 s`.
- `tick()`: an `offered` request unanswered for **30 s** → the captain
  is added to `rejectedBy` and the request moves to the next captain.
  A `waiting` request whose `retryAt` has passed → `rejectedBy`
  cleared, offered again from the top (new round). This also picks up
  a captain approved *after* the request was created.
- `nextCaptainNumber` = smallest positive integer not used by any
  captain that still exists (deleted captains free their number).

### Redis key layout (Upstash)

| Key | Value | TTL |
|---|---|---|
| `tuktuk:v1:state` | JSON `{captains, requests, complaints, adminHash, updatedAt}` | — (permanent) |
| `tuktuk:v1:lock` | `"1"` (write lock) | 5 s |
| `tuktuk:v1:photo:<captainId>` | base64 JPEG | 30 days |

## Files

```
tuktuk-server/
  package.json          # no dependencies; "npm test" runs the local tests
  vercel.json           # {"functions": {"api/*.js": {"maxDuration": 10}}}
  api/
    health.js           # GET  /api/health
    state.js            # GET  /api/state  (lazy tick)
    action.js           # POST /api/action (all actions)
    idphoto.js          # POST/GET /api/idphoto
  lib/
    redis.js            # Upstash REST client + in-memory fallback
    logic.js            # pure queue/state logic (port of LocalBackend/Store/Geo)
    state.js            # load/save + NX write lock
    util.js             # json() / readBody() / sleep()
  test/
    local-test.cjs      # 89 local tests (pure logic + live HTTP harness)
    serve.cjs           # local HTTP harness (serves api/ on localhost, no Vercel)
  README.md             # this file
  VERIFICATION.md       # what was actually tested here
```

## Local test (no deploy, no Upstash)

```bash
npm test        # runs test/local-test.cjs — 89 checks, in-memory fallback
```

Result: **89 passed, 0 failed** (see VERIFICATION.md for the list).

To run the harness by hand and poke it with curl:

```bash
node test/serve.cjs 18731
# in another terminal:
curl -s http://localhost:18731/api/health
curl -s http://localhost:18731/api/state
```

## Deploy — Adam's phone steps (خطوات النشر من الموبايل)

Nothing is deployed from here — no account was created and no terms
were accepted. Do these steps on your own phone, in your own accounts.

### Step 1 — Put this folder in a GitHub repo (حط الملفات في repo على GitHub)

1. On your phone browser go to **github.com** and sign in.
2. **+ → New repository**. Name: `tuktuk-server`. Public or Private —
   either works (Private is fine). **Do NOT** tick "Add a README".
3. Open the new empty repo → **Add file → Upload files**.
4. Upload **all files from the `tuktuk-server` folder**, keeping the
   folders (`api/`, `lib/`, `test/`). The repo root must contain
   `api/` directly — Vercel looks for `api/` at the top level.
   (Uploading from a phone: use the GitHub app or the browser upload;
   if a folder upload is awkward, upload `api/` files first, then
   `lib/`, then the rest — the structure is what matters.)
5. **Commit changes.**

### Step 2 — Create the Vercel project (اعمل المشروع على Vercel)

1. Go to **vercel.com** and sign in (you can sign in with GitHub).
2. **Add New → Project → Import** the `tuktuk-server` repo.
3. Framework preset: **Other**. Leave the build command empty
   (functions-only project, no build needed). Root directory: the repo
   root (default).
4. **Do not deploy yet** — first add the database (Step 3), so the
   env vars are there for the first deploy.

### Step 3 — Create the Redis database (اعمل قاعدة بيانات Redis)

1. In the Vercel dashboard: **Marketplace → Upstash** (or
   **Storage → Create Database → Upstash Redis**).
2. Create a database (the **free tier is enough** for this). Pick any
   region close to Egypt (e.g. EU).
3. **Link it to the `tuktuk-server` project.** That automatically adds
   `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN` to the
   project's env vars.
4. Check: Project → **Settings → Environment Variables** — the two
   `UPSTASH_REDIS_REST_*` vars should be there. If they are not, copy
   them from the Upstash dashboard into Vercel manually.

### Step 4 — Deploy (انشر)

1. **Deploy** the project.
2. Note the production URL, e.g. `https://tuktuk-server.vercel.app` —
   that is the base URL the app calls (`/api/health`, `/api/state`,
   `/api/action`, `/api/idphoto`).
3. **Change the admin password from inside the app** (admin panel →
   change password) so the seed hash is replaced by your own.

### Step 5 — Smoke-test (جرّب إن السيرفر شغال)

Replace `BASE` with your real URL:

```bash
BASE=https://tuktuk-server.vercel.app

# 1. health (expect ok:true, mode:"upstash" — NOT "memory" and NOT "upstash_error")
curl -s $BASE/api/health

## Diagnosing a 500 on /api/state (or /api/action)

If every Redis endpoint returns `{"error":"server_error"}` while
`/api/health` says `mode:"upstash"`, read `/api/health` carefully —
after the 2026-11-28 fix it reports the real Redis status:

| `/api/health` says | Meaning | Fix |
|---|---|---|
| `mode:"upstash"`, `redis:"ok"` | Redis reachable — the 500 is something else; check the Vercel function logs | Look at the logged error, not the env vars |
| `mode:"upstash_error"`, `redisError:"unauthorized"` | The REST token is wrong, revoked, or belongs to another database | In the Upstash console, open the database → copy **Token** → Vercel project → Settings → Environment Variables → set `UPSTASH_REDIS_REST_TOKEN` → Redeploy |
| `mode:"upstash_error"`, `redisError:"unreachable"` | The REST URL is wrong (e.g. the `rediss://` connection URL was pasted instead of the HTTPS REST URL) | In the Upstash console, copy the **HTTPS REST URL** → set `UPSTASH_REDIS_REST_URL` in Vercel → Redeploy |
| `mode:"upstash_error"`, `redisError:"http_404_non_json"` | The URL points at something that is not the Upstash REST API | Same fix as `unreachable` — check the URL |
| `mode:"upstash_error"`, `redisError:"timeout"` | Upstash does not answer within 4s | Check the database status/region in the Upstash console |
| `mode:"memory"` | No Upstash env vars at all in this deployment | Link the database to the project (Step 3) → Redeploy |

An empty Redis database is **not** a cause of a 500: a missing
`tuktuk:v1:state` key returns an empty state (`captains: []`, …) with
HTTP 200 — verified by the Upstash-path tests (`npm test`).

## Redeploying after a code change

Push the changed files to the `tuktuk-server` repo (`main` branch) —
Vercel auto-deploys on push. Or, in the Vercel dashboard:
Deployments → ⋯ on the latest deployment → Redeploy. After either,
re-run the smoke test above and confirm `/api/health` says
`mode:"upstash"` before testing the app.

# 2. empty state (expect ok:true, empty captains/requests/complaints)
curl -s $BASE/api/state

# 3. wrong admin hash (expect 401)
curl -s -X POST $BASE/api/action -H 'Content-Type: application/json' \
  -d '{"action":"checkAdmin","hash":"0000000000000000000000000000000000000000000000000000000000000000"}'
# expect: {"ok":false}

# 4. register a captain (use a test name/phone; delete it later from the admin panel)
curl -s -X POST $BASE/api/action -H 'Content-Type: application/json' \
  -d '{"action":"register","captain":{"id":"test-cap-1","name":"Test","phone":"01000000000"}}'
# expect: {"ok":true,"id":"test-cap-1",...} — then check GET /api/state shows him as pending
```

If `/api/health` says `"mode":"memory"`, the Upstash env vars are
missing — go back to Step 3 and link the database, then **Redeploy**
(Deployments → ⋯ → Redeploy); env vars only take effect on a new
deployment.

## Test with curl (after deploy, full flow)

```bash
BASE=https://tuktuk-server.vercel.app
ADMIN=712af347c7918c53b90bfb927195aa07496dfb41517fafb8523a83d69440ff2b
# ^ the seed hash (already public in the v1 app source). After you change
# the admin password in the app, use the SHA-256 of YOUR new password instead.

# register + approve two captains (numbers 1 and 2)
curl -s -X POST $BASE/api/action -H 'Content-Type: application/json' \
  -d '{"action":"register","captain":{"id":"cap-1","name":"Ahmed","phone":"01001112222"}}'
curl -s -X POST $BASE/api/action -H 'Content-Type: application/json' \
  -d "{\"action\":\"approve\",\"captainId\":\"cap-1\",\"adminHash\":\"$ADMIN\"}"
curl -s -X POST $BASE/api/action -H 'Content-Type: application/json' \
  -d '{"action":"register","captain":{"id":"cap-2","name":"Mohamed","phone":"01002223333"}}'
curl -s -X POST $BASE/api/action -H 'Content-Type: application/json' \
  -d "{\"action\":\"approve\",\"captainId\":\"cap-2\",\"adminHash\":\"$ADMIN\"}"

# create a request (expect offered to captain #1 — number order, no GPS)
curl -s -X POST $BASE/api/action -H 'Content-Type: application/json' \
  -d '{"action":"create","req":{"id":"req-1","customerName":"Ayman","customerPhone":"01009998888","pickup":"موقعي الحالي","pickupLat":0,"pickupLng":0,"destination":"الجامعة","price":60,"payment":"cash","status":"waiting","createdAt":0}}'

# see it in the state
curl -s $BASE/api/state

# cancel it (expect ok:true, status cancelled)
curl -s -X POST $BASE/api/action -H 'Content-Type: application/json' \
  -d '{"action":"cancel","requestId":"req-1","by":"customer","reason":"test"}'
```

## Not verified here

- **No live Vercel deploy** — deployment is Adam's dashboard steps
  above (no account exists here).
- **No real Upstash instance** — the REST client (`lib/redis.js`,
  Upstash path) is written against the documented Upstash REST API
  but was only exercised against the in-memory fallback. Verify with
  the curl smoke test above right after the first deploy; if Upstash
  rejects a command, the handlers surface it as a 500.
- **No load test** — the single-document state + best-effort lock are
  documented limits above; they only matter at a scale this fleet
  does not have yet.
- **No Android client test** — the client is built by a sibling agent
  against this same frozen spec; the two sides meet at the API
  contract above.

