# TukTuk Borg El Arab — v2.5.4 Online Server

Online (v2) backend for the TukTuk Borg El Arab app (Egypt, Arabic RTL,
cash-only rides). Replaces the v1 on-phone backend (`LocalBackend`) with
one shared state that every phone polls, so a customer on one phone and
a captain on another phone see the same queue, offers and trips in real
time (well — poll time; see Honest limits).

## v2.5.4 (2026-11-29) — photo split + monthly earnings + return fee (Adam 17:08 / 17:15 / 17:22)

- **Photo split — CORRECTION (17:08, supersedes v2.5.3's face
  rules): "الصورة الي هيرفعها مع البطاقه ملهاش علاقه بصورة
  البروفايل".** The verification photo (kind `"face"`,
  `tuktuk:v1:face:<id>`) is now a verification record like the
  ID photo: its delete is **400 `invalid_kind` FOREVER** (the
  v2.5.3 "face delete forces offline" block is REMOVED — the
  `withState` import with it). The NEW kind `"capprofile"`
  (`tuktuk:v1:capprofile:<id>`) is the separate, optional
  PROFILE photo: upload + delete allowed, never touches
  availability or approval. Approve / setAvailable gates stay
  on ID + verification face only (the profile photo is never
  required). `publicCaptain` strips `profilePhotoUri` too.
- **Monthly earnings (17:15):** `state.earnings` — one entry per
  COMPLETED trip (`{requestId, captainId, number, fare,
  completedAt}`), recorded by `recordEarning` on `save(done)`
  (idempotent by requestId; cancelled never recorded) and
  backfilled + pruned to 60 days by `syncEarnings` in every
  `tick()` (prune AFTER backfill, so an old entry is never
  re-added). No ready-made monthly total is stored — the app
  sums the current calendar month from `completedAt`.
- **Return fee (17:22, gate corrected 17:23 + 17:25 FINAL):**
  `SURCHARGE_WAIT_MS = 5 min`, `RETURN_FEE = 20`, `NEAR_KM = 3`.
  `tick()` tracks CONTINUOUS absence of a near captain via
  `noNearSince` (stamped when none is near, reset to 0 whenever
  one exists; a request without GPS never starts the clock) and
  sets `surchargeOffered` (+ `surchargeAt`) only after 5
  continuous minutes with no near captain AND at least one
  offer-eligible captain (zero eligible → never). "Near captain
  exists" (`hasNearCaptain`) = approved + available + not
  suspended + subscription not expired + GPS within 3 km —
  REJECTION OR BUSYNESS DOES NOT CANCEL HIS EXISTENCE.
  `eligibleCaptains` is the shared assignNext filter (used by
  `assignNext` and by the gate's non-empty check). New actions:
  `acceptSurcharge` (`{requestId, surcharge?}` — default 20, or
  a negotiated amount; sets `surcharge`, `price = basePrice +
  surcharge`, clears `rejectedBy`, re-offers at once; without an
  offer → 200 `{ok:false, reason:"not_offered"}`; bad amount →
  `invalid_surcharge`) and `declineSurcharge` (sets
  `surchargeDeclined` — the offer never reappears). `basePrice`
  is the original fare (defaults to `price` for old requests);
  the FINAL price is what earnings record.
  Tests: `npm test` **368/368** (local 287 + crypto 70 +
  upstash-path 11), +41 surcharge checks (12 pure + 29 HTTP).
  **Deploy together with the v2.5.5 app** — the v2.5.3 server
  knows no `capprofile`, no `earnings`, no surcharge.

## v2.5.3 (2026-11-29) — photo gates: captain everything mandatory, customer optional (Adam 16:26, FINAL RULE)

- **Approve gate:** `POST /api/action {action:"approve"}` now
  needs the ID photo AND the face photo together — it checks
  the Redis keys (`tuktuk:v1:photo:<id>` + `tuktuk:v1:face:<id>`)
  directly (the state only carries `""` for both) and returns
  400 `{error:"missing_photo"}` when either is missing. A
  captain missing a photo stays pending (no number, no trial).
- **setAvailable gate:** `{action:"setAvailable", available:true}`
  refuses a captain without a face photo — returns 200
  `{ok:true, available:false}` (same shape as the suspended
  case). Turning OFF always works.
- **Face delete takes the captain offline:** POST `/api/idphoto`
  `{kind:"face", delete:true}` now also forces
  `available=false` in the state (via `withState`), so a
  captain whose face photo is deleted cannot receive requests
  until he adds one again. The customer delete is untouched
  (no availability); kind `"id"` → 400 `invalid_kind` FOREVER.
- No `lib/logic.js` change was needed — `assignNext` stays
  pure; enforcement is via these three gates (+ the app's own
  `assignNext` filter in `LocalBackend`). Tests: `npm test`
  **305/305** (local 224 + crypto 70 + upstash-path 11), +15
  new gate checks (approve/setAvailable/face-delete, incl.
  photos uploaded before every approve in the tests).
  **Deploy together with the v2.5.4 app** — the v2.5.2 server
  would approve a photo-less captain and let him go available.

## v2.5.2 (2026-11-29) — captain face photo delete (Adam 15:04)

- **Delete:** POST `/api/idphoto` with `{captainId,
  kind:"face", delete:true}` deletes the captain's PROFILE
  (face) photo bytes (Redis DEL on `tuktuk:v1:face:<id>`) and
  returns `{ok:true, deleted:0|1}` — idempotent. Delete is
  allowed for kind `"customer"` (v2.5.1) AND kind `"face"`
  (v2.5.2); kind `"id"` → 400 `invalid_kind` FOREVER — the ID
  photo is the approval record and can never be deleted this
  way. No `lib/logic.js` change was needed. Tests: `npm test`
  290/290 (local 211 + crypto 68 + upstash-path 11), +4 new
  face-delete checks. **Deploy together with the v2.5.2 app**
  — the v2.5.1 server rejects a face delete with 400 and the
  old photo would stay on the customer's phone.

## v2.5.1 (2026-11-29) — customer photo delete (Adam 14:47)

- **Delete:** POST `/api/idphoto` with `{customerPhone,
  kind:"customer", delete:true}` deletes the customer's photo
  bytes (Redis DEL on `tuktuk:v1:custface:<phone>`) and returns
  `{ok:true, deleted:0|1}` — idempotent. Delete is allowed ONLY
  for kind `"customer"`; kind `"id"` / `"face"` → 400
  `invalid_kind` (a captain's photos are never deletable this
  way). No `lib/logic.js` change was needed. Tests: `npm test`
  286/286 (local 207 + crypto 68 + upstash-path 11), +9 new
  delete checks. **Deploy together with the v2.5.1 app** — the
  v2.5 server rejects a delete with 400 and the old photo would
  stay on the captain's phone.

## v2.5 (2026-11-29) — customers: face photo + rating (Adam 13:51)

- **Customer records:** the state gains `customers: []` —
  `{phone, name, facePhotoUri, ratingSum, ratingCount,
  createdAt}`, keyed by NORMALISED phone (no id, no status).
  `normalizeCustomer` / `dedupeCustomers` / `publicCustomer`
  mirror the captain helpers (same merge rule: newer non-empty
  name/photo wins, ratings summed). `publicState` strips
  `facePhotoUri` to `""` together with the captain photos —
  photos are never in the state and are fetched separately.
- **`registerCustomer` (`POST /api/action`):** explicit
  (re-)registration — newer non-empty name wins, the photo
  marker is never erased by an empty one, empty phone →
  `400 invalid_customer`. **`create` upserts a customer stub**
  (name fills an empty name only, ratings untouched) so every
  requesting customer has a record even from an old client.
- **Customer face photo:** `POST /api/idphoto` accepts
  `kind:"customer"` (id sent as `customerPhone`, alias of
  `captainId`) and stores the bytes under
  `tuktuk:v1:custface:<normalisedPhone>`
  (`CUST_FACE_KEY_PREFIX`); `GET /api/idphoto?kind=customer&id=<phone>`
  fetches them. A separate key, so a customer photo can never
  overwrite a captain photo (and vice versa); unknown kind is
  `400 invalid_kind` as before.
- **`rateCustomer` (`POST /api/action`, `{ requestId, stars,
  comment }`):** the mirror image of `rate` — the captain
  rates the customer 1–5 stars + optional comment after a
  finished trip. Done trip only (`not_done`), one rating per
  trip per side (`already_rated`), stars 1–5
  (`invalid_stars`), unknown request → `404`. Updates the
  customer's `ratingSum`/`ratingCount` and the request's
  `customerRating` / `customerRatingComment`; never touches
  the captain-side `rating`. The two ratings are independent.
- **Cutover:** the v2.4 server has no `customers` array, no
  `registerCustomer` / `rateCustomer` actions and no
  `kind:"customer"` support — a v2.5 app talking to it gets
  `400 unknown_action` / `400 invalid_kind` and the customer
  photo + rating silently do nothing. **Server + app must go
  live together.** `package.json` version 2.5.0. Tests: `npm
  test` 277/277 (local 198 + crypto 68 + upstash-path 11),
  +31 new v2.5 checks (see `VERIFICATION.md`).

- **Face photo (Adam 2026-11-29 13:23):** `POST /api/idphoto`
  accepts an optional `kind` in the enveloped body — `"face"`
  stores the photo under `tuktuk:v1:face:<captainId>`
  (`FACE_KEY_PREFIX`), `"id"` or missing stores under
  `tuktuk:v1:photo:<captainId>` as before. `GET /api/idphoto`
  accepts `?kind=face` (default `id`). The two photos live in
  separate keys so one can never overwrite the other; an unknown
  kind is `400 invalid_kind` on both verbs.
- **Captain record:** `normalizeCaptain` keeps `facePhotoUri`
  (local Uri offline, `""` online); `publicCaptain` strips it to
  `""` together with `idPhotoUri` — photos are never in the state
  and are fetched separately by the admin panel. The dedupe merge
  carries the face photo the same way as the ID photo (the newer
  record's photo wins; a newer dropped record's photo is copied
  onto the kept approved record).
- **Cutover:** the v2.3 server has no `kind` handling — a v2.4
  app talking to a v2.3 server would upload face photos into the
  ID-photo key. **Server + app must go live together.**
  `package.json` version 2.4.0. Tests: `npm test` 246/246
  (local 167 + crypto 68 + upstash-path 11), +48 new v2.4 checks
  (12 face photo + 24 chat + 12 15-min retention).

## v2.4 add-on (2026-11-29 13:32 + refinements 13:36) — trip chat

- **Chat (`POST /api/action`, `action:"chat"`,
  `{ requestId, from:"customer"|"captain", text }`):** appends
  one message to the request's `messages` array
  (`[{from, text, at}]`, server time). Messages ride inside the
  request in `/api/state`, so both phones see them on the next
  5 s poll; the body travels inside the same AES+HMAC envelope
  as every other action. Only an `accepted` request takes chat
  (`400 not_accepted` otherwise); unknown request → `404
  not_found`; bad sender → `400 invalid_sender`; empty/blank or
  >200-char text → `400 invalid_message` (rejected, not
  truncated); exactly 200 chars is accepted. Only the last 50
  messages are kept per request (`CHAT_MAX_COUNT`).
- **Auto-delete after 15 minutes (Adam 2026-11-29 13:36):**
  `endedAt` (ms epoch, 0 = live) is stamped when the trip ends
  — the `cancel` action sets it, `save` to `done`/`cancelled`
  sets it once (a re-save never restarts the 15 minutes), and
  `tick()` stamps a finished request that lacks it. `tick()`
  wipes `messages` once `now > endedAt + 15min`
  (`CHAT_RETENTION_MS`) — no copy survives in the state (the
  trip history never carries messages). Live requests are never
  touched. The app purges its local store the same way
  (`LocalBackend` load/tick + `RemoteBackend.refreshNow`).
- **Cutover:** a v2.3 server has no `chat` action — a v2.4 app
  talking to it gets `400 unknown_action` on every send (the
  chat card would show nothing new). **Server + app must go
  live together** (same cutover as the face photo).

- Plain Node.js serverless functions, **zero dependencies** (global
  `fetch` only; Upstash is plain REST, no SDK needed).
- Storage: **Vercel serverless + Upstash Redis** — the same proven
  pattern as the CineReels points server (`lib/redis.js`: env-var
  family search + in-memory fallback for local tests).
- One Redis key holds the whole state; one GET per poll = 1 Redis
  command. Writes are GET state → mutate → SET state, guarded by a
  short NX lock.
- **v2.3: the wire is encrypted** (AES-256-CBC + HMAC-SHA256 envelope,
  the same scheme as CineReels `videos.enc` — see "Encryption" below).
  **v2.2.1 clients (plain JSON) are rejected — clean cutover, no
  backwards compatibility.** The app must ship v2.3 with this server.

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
9. **v2.3 is a clean cutover — v2.2.1 stops working.** Every encrypted
   endpoint rejects plain JSON with `400 bad_envelope`, and the app
   cannot read enveloped responses without the key. Deploy the server
   AND the v2.3 app together; a v2.2.1 phone will see errors until it
   updates. `/api/health` stays plain on purpose (health checks).
10. **Captains approved before v2.3 read as "expired".** The trial
    clock (`trialEndsAt`) is set at approval, and old state records
    have it as `0` — so `subscriptionStatus` is `expired` and
    `assignNext` skips them until the admin sets a subscription
    (`setSubscription`) for them. On cutover, the admin must renew the
    existing captain(s) from the admin panel (or they get no offers).
    New approvals get the 7-day trial automatically.

## Encryption (v2.3) — the CineReels scheme, exactly

Same as CineReels `videos.enc` (`auto_publish_action.py`) + the
`videos.json.sig` HMAC (`sign_manifest.py`):

- **Cipher:** AES-256-CBC, explicit key + IV, PKCS7 padding —
  byte-identical to `openssl enc -aes-256-cbc -K <key> -iv <iv>`.
  Ciphertext is base64, single line.
- **Envelope:** every payload travels as
  `{"data":"<base64 ciphertext>","sig":"<hex HMAC-SHA256>"}` where the
  HMAC is computed over the base64 text itself (encrypt-then-MAC).
  The HMAC key is **SHA-256 of the encryption-key bytes** (derived,
  never the raw key).
- **Key:** a TukTuk-only key pair (`TUKTUK_ENC_KEY` = 64 hex chars,
  `TUKTUK_ENC_IV` = 32 hex chars) — NOT the CineReels manifest key.
  Set as Vercel env vars (Step 3.5 below). Never commit it
  (`.enc_key.txt` is gitignored), never print it, never put it in the
  app source — the app reads it from its own secure storage.
- **Which endpoints are enveloped:** `GET /api/state` (response),
  `POST /api/action` (request + response), `POST /api/idphoto`
  (request + response), `GET /api/idphoto` (response only — the query
  params `id` + `adminHash` stay plain). `/api/health` stays plain.
- **Envelope errors are PLAIN** (so the client can read them without
  decrypting): env vars missing → `503 {"ok":false,
  "error":"encryption_not_configured"}` on every encrypted endpoint;
  body not an envelope / plaintext not JSON → `400
  {"error":"bad_envelope"}`; HMAC mismatch → `401
  {"error":"bad_signature"}`. Dispatch results — including admin
  `401 unauthorized`, `404`s and `200 {ok:false, reason}` — are
  ENVELOPED with the HTTP status preserved. `405`, `429 busy_retry`
  and `500 server_error` stay plain.
- **Client contract:** encrypt the JSON request body with
  `encryptEnvelope`, send the envelope as the POST body, decrypt the
  response envelope before parsing. For `GET /api/state` and `GET
  /api/idphoto`, decrypt the response body the same way. The plaintext
  inside is exactly the JSON the v2.2.1 contract describes below
  (same field names, same shapes) — only the transport changed.
- **Dev helper:** `node test/envelope.cjs enc '<json>'` /
  `node test/envelope.cjs dec '<envelope>'` (reads the key from env
  vars or the local `.enc_key.txt`; never prints the key). See the
  smoke test below.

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
| `/api/health` | GET | — | `200 { "ok": true, "mode": "upstash", "redis": "ok", "time": <ms> }` when Redis answers the PING; `200 { "ok": false, "mode": "upstash_error", "redis": "error", "redisError": "<code>", "time": <ms> }` when the env vars are set but Redis is unreachable (see "Diagnosing a 500" below); `200 { "ok": true, "mode": "memory", ... }` with no Upstash env vars. Health **actually PINGs Redis** — the old version reported `mode:"upstash"` from env vars alone, which hid a dead token/URL while every real endpoint 500'd (incident 2026-11-28). **Plain, never enveloped.** |
| `/api/state` | GET | — | `200` **ENVELOPE** of `{ "ok": true, "state": {...}, "serverTime": <ms> }` — runs `tick()` first (lazy tick). In this response every captain's `idPhotoUri` is `""` (photos are fetched separately). Env vars missing → `503 {"ok":false,"error":"encryption_not_configured"}` (plain). |
| `/api/action` | POST | **ENVELOPE** of `{ "action": "...", ... }` (see below) | `200` **ENVELOPE** of `{ "ok": true, ... }` per action. Plain body → `400 bad_envelope`; bad HMAC → `401 bad_signature`; env vars missing → `503 encryption_not_configured`. |
| `/api/idphoto` | POST | **ENVELOPE** of `{ "captainId": "...", "data": "<base64 JPEG>", "kind": "id" \| "face" }` — kind `"face"` (v2.4) stores under `tuktuk:v1:face:<captainId>`, `"id"`/missing under `tuktuk:v1:photo:<captainId>` | `200` **ENVELOPE** of `{ "ok": true }` — `400` (enveloped) if too big / not a JPEG / `invalid_kind` |
| `/api/idphoto?id=...&kind=face&adminHash=...` | GET | adminHash required (plain query params); `kind=face` (v2.4) fetches the face photo, `kind=id`/missing the ID photo | `200` **ENVELOPE** of `{ "ok": true, "data": "<base64 JPEG>" }` — `401` (enveloped) wrong/missing hash, `404` (enveloped) no photo for that captain+kind, `400` (enveloped) `invalid_kind` |

### State shape (the single Redis key `tuktuk:v1:state`)

```json
{
  "captains": [ ... ],
  "requests": [ ... ],
  "complaints": [ ... ],
  "zones": [ {"name": "الداون تاون", "price": 15}, "..." ],
  "subscriptionPrice": 0,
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
ratingSum, ratingCount, acceptedRules, rulesAcceptedAt, trialEndsAt,
subscribedUntil`. `number` is `0` until the admin approves.
`trialEndsAt` (ms epoch) is set at approval = approval time + 7 days
(free trial); `subscribedUntil` (ms epoch) is `0` until the admin
marks the captain subscribed. Status for offers:
`subscriptionStatus(captain, now)` = `subscribed` if
`now <= subscribedUntil`, else `trial` if `now <= trialEndsAt`, else
`expired` — **expired captains get no offers** until renewed.
`trialDaysLeft` = whole days left in the trial (ceil, `0` when over).

**Request** — exact field names: `id, customerName, customerPhone,
pickup, pickupLat, pickupLng, destination, price, counterPrice, status
(waiting|offered|countered|accepted|done|cancelled), assignedCaptain,
rejectedBy` (comma list of captain numbers), `createdAt, assignedAt,
retryAt, payment (cash|transfer only), rating, ratingComment,
cancelledBy, cancelReason, arrivedAt`. `arrivedAt` (ms epoch, server
time) is `0` until the captain arrives — set only by the `arrived`
action, and only while the request is `accepted`.

**Zone** — `{ name, price }`. Defaults (exact spellings, matching
`ZonePrices` in the app): الداون تاون 15، مول الاحمدي 20، الصنفره 30،
مساكن الاماراتيه 50، مساكن الجيش 60. **No "برج العرب الجديدة" line**
— the city itself is the service area. The admin edits zones from
the admin panel (`zoneAdd` / `zoneUpdate` / `zoneDelete`); matching is
by normalised name (hamza / teh-marbuta / alef-insensitive, so
"الصنفرة" matches "الصنفره") and changes sync to all apps with the
next poll — no app update needed.

**`subscriptionPrice`** — EGP/month for the captain subscription,
set by the admin (`setSubscriptionPrice`); `0` = not set yet.
Customers are always free.

**Complaint** — exact field names: `id, captainNumber, captainName,
customerName, customerPhone, requestId, destination, price, payment,
reason, details, createdAt, status (new|warned|suspended|resolved)`.

### Actions (`POST /api/action`, all run `tick()` first)

| Action | Body (besides `action`) | Response / rules |
|---|---|---|
| `create` | `{ req: {<full Req JSON, client-generated UUID id>} }` | Runs `assignNext`, returns `{ ok: true, req }`. **Idempotent:** if the id already exists the existing request is returned, no duplicate. |
| `save` | `{ req: {...} }` | Upserts the request as-is (accept / counter / done mutations), returns `{ ok: true, req }`. **v2.4:** saving to `done`/`cancelled` stamps `endedAt` once (kept if already set); a live status clears it — the 15-minute chat retention starts at the end. |
| `assignNext` | `{ id }` | Manual re-offer: clears `rejectedBy`, starts a fresh round, returns `{ ok: true, req }`. `400 not_offerable` unless the request is `waiting`/`offered`; `404` if unknown. |
| `rate` | `{ requestId, stars, comment }` | Only if the request is `done`, `rating == 0`, `assignedCaptain > 0`, stars 1–5. Sets the rating and adds to the captain's `ratingSum`/`ratingCount`. Returns `{ ok: true, req }` or `{ ok: false, reason: "not_done" \| "already_rated" \| "no_captain" \| "invalid_stars" }`. `404` if the request is unknown. |
| `cancel` | `{ requestId, by, reason }` | Only if status is `waiting`/`offered`/`countered`/`accepted`. Sets `cancelled`, `assignedCaptain 0`, `retryAt 0` — a cancelled request is never re-offered. **v2.4:** stamps `endedAt = now` (the 15-minute chat retention starts at cancel). Returns `{ ok: true, req }` or `{ ok: false, reason: "not_cancellable" }`. `404` if unknown. |
| `setLocation` | `{ number, lat, lng }` | Updates the captain's `lat`/`lng`/`locUpdatedAt`. `{ ok: true }`. `404` if the number is unknown. |
| `register` | `{ captain: {...client id, number 0, status pending} }` | **One phone = one record.** Phones are normalised (spaces/dashes stripped, `+20`→`0`, `20xxxxxxxxxxxx`→`0...`): a re-registration with the same phone merges into the existing record (approved > pending > rejected, then newest; ratings merged) and returns it — if an approved record exists it is returned as-is and **no new number** is issued. Returns `{ ok: true, id, captain }`. |
| `approve` | `{ captainId, adminHash }` | Admin only (`401` otherwise). Pending only (`400 not_pending`). Grants the **smallest free number** (1, 2, 3…; a deleted captain's number is reused), status `approved`, `available true`. **v2.3: starts the 7-day free trial** — sets `trialEndsAt = now + 7 days`. Returns `{ ok: true, number, trialEndsAt }`. |
| `reject` | `{ captainId, reason, adminHash }` | Admin only. Pending only. Returns `{ ok: true }`. |
| `delete` | `{ captainId, adminHash }` | Admin only. Removes the captain (his number is freed for the next approval) and deletes his stored ID photo. `{ ok: true }`. |
| `setAvailable` | `{ number, available }` | The captain's own toggle. If the captain is suspended and `available` is `true`, availability stays `false`. Returns `{ ok: true, available: <actual> }`. |
| `suspend` | `{ number, suspended, adminHash }` | Admin only. Suspending also sets `available false`. `{ ok: true }`. |
| `complaint` | `{ complaint: {...client id...} }` | Appends (deduped by id). `{ ok: true }`. |
| `complaintStatus` | `{ id, status, adminHash }` | Admin only. Status must be `new`/`warned`/`suspended`/`resolved`. `{ ok: true }`. |
| `checkAdmin` | `{ hash }` | Returns `{ ok: <hash === state.adminHash> }` (HTTP 200 either way). The client sends the SHA-256 hex of the password, never plaintext. |
| `changeAdmin` | `{ oldHash, newHash }` | `oldHash` must match (`401` otherwise); `newHash` must be 64 hex chars. Sets `adminHash`. `{ ok: true }`. |
| `zoneAdd` | `{ name, price, adminHash }` | **v2.3, admin only.** Adds a zone. Name must be non-empty, price an integer > 0, else `400 invalid_zone`; a zone with the same normalised name already exists → `400 zone_exists`. Returns `{ ok: true, zones }`. |
| `zoneUpdate` | `{ name, price, adminHash }` | **v2.3, admin only.** Changes a zone's price, matched by normalised name (hamza-insensitive). Unknown zone → `404 not_found`; bad price → `400 invalid_zone`. The stored name spelling is kept. Returns `{ ok: true, zones }`. |
| `zoneDelete` | `{ name, adminHash }` | **v2.3, admin only.** Removes a zone (matched by normalised name). Unknown zone → `404 not_found`. Returns `{ ok: true, zones }`. |
| `setSubscription` | `{ captainId, until, adminHash }` | **v2.3, admin only.** Marks a captain subscribed until `until` (ms epoch, integer ≥ 0; `0` clears it). Bad `until` → `400 invalid_until`; unknown captain → `404`. Returns `{ ok: true, captain, status }` where `status` is `trial` / `subscribed` / `expired`. |
| `setSubscriptionPrice` | `{ price, adminHash }` | **v2.3, admin only.** Sets the monthly subscription price in EGP (integer ≥ 0; `0` = not set). Bad price → `400 invalid_price`. Returns `{ ok: true, subscriptionPrice }`. |
| `arrived` | `{ id }` | **v2.3.** The captain arrived at the pickup: sets `arrivedAt` to the **server** time. Only when the request is `accepted` (`400 not_accepted` otherwise); unknown request → `404`. Returns `{ ok: true, req }`. |
| `chat` | `{ requestId, from, text }` | **v2.4.** Appends one chat message to an `accepted` request (`messages: [{from, text, at}]`, server time; 200 chars max, last 50 kept). Unknown request → `404 not_found`; not accepted → `400 not_accepted`; bad sender → `400 invalid_sender`; empty/blank or >200 chars → `400 invalid_message`. Returns `{ ok: true, req, message }`. |

### Queue logic (ported faithfully from v1 `LocalBackend`)

- `assignNext` offers to the **nearest available approved captain
  first**. Distance decides **only** when the request has GPS **and
  both captains have GPS**; otherwise tuk-tuk number order wins (a
  captain without GPS is never pushed behind a higher-numbered captain
  just for lacking GPS). Skipped: pending / rejected / suspended /
  unavailable / already-rejected captains, and busy captains (a captain
  with another `offered` / `countered` / `accepted` request is never
  double-booked). **v2.3: expired captains are skipped too** — a
  captain whose trial is over and who is not subscribed gets no offers
  until the admin renews him (`setSubscription`).
- If nobody is eligible: status `waiting`, `retryAt = now + 15 s`.
- `tick()`: an `offered` request unanswered for **30 s** → the captain
  is added to `rejectedBy` and the request moves to the next captain.
  A `waiting` request whose `retryAt` has passed → `rejectedBy`
  cleared, offered again from the top (new round). This also picks up
  a captain approved *after* the request was created.
- `tick()` **v2.4 chat retention:** a finished request (`done` /
  `cancelled`) without `endedAt` gets stamped `now`; once `now >
  endedAt + 15 min` its `messages` are wiped. Live requests are
  never touched.
- `nextCaptainNumber` = smallest positive integer not used by any
  captain that still exists (deleted captains free their number).

### Redis key layout (Upstash)

| Key | Value | TTL |
|---|---|---|
| `tuktuk:v1:state` | JSON `{captains, requests, complaints, zones, subscriptionPrice, adminHash, updatedAt}` | — (permanent) |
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
                         # + v2.3 zones, subscription, arrival
    crypto.js           # v2.3 AES-256-CBC + HMAC-SHA256 envelope (CineReels scheme)
    state.js            # load/save + NX write lock
    util.js             # json() / readBody() / sleep() + envelope helpers
  test/
    local-test.cjs      # 116 local tests (pure logic + live HTTP harness)
    crypto-test.cjs     # 68 crypto tests (unit + openssl + encrypted e2e + 503)
    upstash-path-test.cjs # 11 Upstash-path tests (stubbed fetch)
    serve.cjs           # local HTTP harness (serves api/ on localhost, no Vercel)
    envelope.cjs        # dev helper: encrypt/decrypt envelopes for curl
  README.md             # this file
  VERIFICATION.md       # what was actually tested here
```

## Local test (no deploy, no Upstash)

```bash
npm test        # runs test/local-test.cjs + test/crypto-test.cjs
                # + test/upstash-path-test.cjs — 195 checks, in-memory fallback
```

Result: **195 passed, 0 failed** (see VERIFICATION.md for the list).

To run the harness by hand and poke it with curl (the harness needs
the test key — any valid 64/32-hex pair works locally):

```bash
export TUKTUK_ENC_KEY=1111111111111111111111111111111111111111111111111111111111111111
export TUKTUK_ENC_IV=22222222222222222222222222222222
node test/serve.cjs 18731
# in another terminal (same env vars set):
curl -s http://localhost:18731/api/health
BODY=$(node test/envelope.cjs enc '{"action":"checkAdmin","hash":"712af347c7918c53b90bfb927195aa07496dfb41517fafb8523a83d69440ff2b"}')
curl -s -X POST http://localhost:18731/api/action -H 'Content-Type: application/json' -d "$BODY"
# the answer is an envelope — decrypt it:
# node test/envelope.cjs dec '<the {"data","sig"} answer>'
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

### Step 3.5 — Add the encryption env vars (v2.3 — REQUIRED)

Without these, every encrypted endpoint answers `503
encryption_not_configured` and the app cannot work at all.

1. In the Vercel dashboard: Project → **Settings → Environment
   Variables**.
2. Add **`TUKTUK_ENC_KEY`** = the 64-hex-char key and
   **`TUKTUK_ENC_IV`** = the 32-hex-char IV (the values are in the
   local `.enc_key.txt` — they were generated for this project only,
   they are NOT the CineReels key, and they must never be pasted into
   GitHub, a chat, or the app source).
3. Scope: **Production** (tick Production; Preview/Development are
   optional). Save, then **Redeploy** — env vars only take effect on
   a new deployment.

### Step 4 — Deploy (انشر)

1. **Deploy** the project.
2. Note the production URL, e.g. `https://tuktuk-server.vercel.app` —
   that is the base URL the app calls (`/api/health`, `/api/state`,
   `/api/action`, `/api/idphoto`).
3. **Change the admin password from inside the app** (admin panel →
   change password) so the seed hash is replaced by your own.

### Step 5 — Smoke-test (جرّب إن السيرفر شغال)

Replace `BASE` with your real URL. **v2.3: `/api/state`,
`/api/action` and `/api/idphoto` are encrypted** — plain curl bodies
are rejected with `400 bad_envelope`, so use the helper
(`test/envelope.cjs`, reads the key from `.enc_key.txt` in this
folder; it never prints the key). Run these from a computer that has
this folder, with the key file present:

```bash
BASE=https://tuktuk-server.vercel.app

# 1. health (expect ok:true, mode:"upstash" — NOT "memory" and NOT "upstash_error")
#    Health is PLAIN — no encryption needed.
curl -s $BASE/api/health

# 2. encrypted empty state (expect, after decrypting, ok:true with empty
#    captains/requests/complaints and the 5 default zones)
curl -s $BASE/api/state > /tmp/state-env.json
node test/envelope.cjs dec "$(cat /tmp/state-env.json)"

# 3. wrong admin hash (expect, after decrypting: {"ok":false})
BODY=$(node test/envelope.cjs enc '{"action":"checkAdmin","hash":"0000000000000000000000000000000000000000000000000000000000000000"}')
curl -s -X POST $BASE/api/action -H 'Content-Type: application/json' -d "$BODY" > /tmp/ans-env.json
node test/envelope.cjs dec "$(cat /tmp/ans-env.json)"

# 4. register a captain (use a test name/phone; delete it later from the admin panel)
BODY=$(node test/envelope.cjs enc '{"action":"register","captain":{"id":"test-cap-1","name":"Test","phone":"01000000000"}}')
curl -s -X POST $BASE/api/action -H 'Content-Type: application/json' -d "$BODY" > /tmp/ans-env.json
node test/envelope.cjs dec "$(cat /tmp/ans-env.json)"
# expect: {"ok":true,"id":"test-cap-1",...} — then check GET /api/state shows him as pending
```

If `/api/state` answers `503 {"error":"encryption_not_configured"}`,
the `TUKTUK_ENC_KEY` / `TUKTUK_ENC_IV` env vars are missing — go
back to Step 3.5, add them, then **Redeploy**.

## Diagnosing a 503 on an encrypted endpoint

| Symptom | Meaning | Fix |
|---|---|---|
| `503 {"error":"encryption_not_configured"}` on `/api/state`, `/api/action` or `/api/idphoto` | `TUKTUK_ENC_KEY` / `TUKTUK_ENC_IV` are missing (or malformed) in this deployment | Step 3.5: add both vars in Vercel → Redeploy |
| `400 {"error":"bad_envelope"}` | The client sent plain JSON (or a malformed envelope) — e.g. a v2.2.1 app | Update the app to v2.3 (enveloped requests) |
| `401 {"error":"bad_signature"}` | The HMAC does not match — wrong key on one side, or a tampered body | Check the key/IV in Vercel match `.enc_key.txt` exactly (64/32 hex chars, no spaces) → Redeploy if changed |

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

If `/api/health` says `"mode":"memory"`, the Upstash env vars are
missing — go back to Step 3 and link the database, then **Redeploy**
(Deployments → ⋯ → Redeploy); env vars only take effect on a new
deployment.

**Never upload `.enc_key.txt` to GitHub** — it is gitignored. If it
is ever lost, generate a new key pair, set both Vercel vars, redeploy,
and ship a matching app update (the app and server keys must match).

## Test with curl (after deploy, full flow)

All `/api/action` calls are enveloped. This helper encrypts a JSON
body, posts it, and decrypts the answer (run from this folder, with
`.enc_key.txt` present):

```bash
BASE=https://tuktuk-server.vercel.app
ADMIN=712af347c7918c53b90bfb927195aa07496dfb41517fafb8523a83d69440ff2b
# ^ the seed hash (already public in the v1 app source). After you change
# the admin password in the app, use the SHA-256 of YOUR new password instead.
act() { # act '<json>' — encrypt, POST /api/action, decrypt the answer
  BODY=$(node test/envelope.cjs enc "$1")
  curl -s -X POST $BASE/api/action -H 'Content-Type: application/json' -d "$BODY" > /tmp/ans-env.json
  node test/envelope.cjs dec "$(cat /tmp/ans-env.json)"
}
state() { # state — GET /api/state, decrypt the answer
  curl -s $BASE/api/state > /tmp/state-env.json
  node test/envelope.cjs dec "$(cat /tmp/state-env.json)"
}

# register + approve two captains (numbers 1 and 2; approve starts the 7-day trial)
act '{"action":"register","captain":{"id":"cap-1","name":"Ahmed","phone":"01001112222"}}'
act "{\"action\":\"approve\",\"captainId\":\"cap-1\",\"adminHash\":\"$ADMIN\"}"
act '{"action":"register","captain":{"id":"cap-2","name":"Mohamed","phone":"01002223333"}}'
act "{\"action\":\"approve\",\"captainId\":\"cap-2\",\"adminHash\":\"$ADMIN\"}"

# create a request (expect offered to captain #1 — number order, no GPS)
act '{"action":"create","req":{"id":"req-1","customerName":"Ayman","customerPhone":"01009998888","pickup":"موقعي الحالي","pickupLat":0,"pickupLng":0,"destination":"الجامعة","price":60,"payment":"cash","status":"waiting","createdAt":0}}'

# see it in the state
state

# accept it, then mark arrival (expect arrivedAt = server time)
act '{"action":"save","req":{"id":"req-1","customerName":"Ayman","customerPhone":"01009998888","pickup":"موقعي الحالي","pickupLat":0,"pickupLng":0,"destination":"الجامعة","price":60,"payment":"cash","status":"accepted","assignedCaptain":1,"createdAt":0}}'
act '{"action":"arrived","id":"req-1"}'

# zones: add one, then check the state shows it
act "{\"action\":\"zoneAdd\",\"name\":\"شارع الجامعة\",\"price\":25,\"adminHash\":\"$ADMIN\"}"
state

# cancel it (expect ok:true, status cancelled)
act '{"action":"cancel","requestId":"req-1","by":"customer","reason":"test"}'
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
- **No live v2.3 deploy** — the encrypted endpoints, the Vercel env
  vars and the v2.2.1 cutover were verified only locally (in-memory
  store + stubbed Upstash). After deploy, run the Step 5 smoke test
  and confirm `/api/state` decrypts to the 5 default zones before
  shipping the v2.3 app.

