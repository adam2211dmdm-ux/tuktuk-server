# VERIFICATION.md — TukTuk v2 online server

Date: 2026-11-28 (v2.3 section added 2026-11-28 ~23:11 EET; v2.4
section added 2026-11-29 ~13:33 EET, chat add-on + 15-min
retention 2026-11-29 ~13:40 EET; v2.5 section added 2026-11-29
~12:10 EET; v2.5.1 section added 2026-11-29 ~14:55 EET;
v2.5.2 section added 2026-11-29 ~15:15 EET; v2.5.3 section
added 2026-11-29 ~16:45 EET; v2.5.4 section added 2026-11-29
~17:35 EET). Run by
the server agent (no Vercel account, no Upstash instance, no
deploy from here).

## v2.5.4 result: 368 passed, 0 failed (287 local + 70 crypto + 11 Upstash-path)

New v2.5.4 checks (+63 over the v2.5.3 baseline of 305 — photo
split + earnings + surcharge):

- **Photo split — HTTP (face delete now 400 + capprofile):**
  face delete → 400 `invalid_kind` (verification record);
  face intact + captain stays available after the refused
  delete; capprofile upload / GET / separation from face+ID /
  delete (idempotent) / delete keeps available / re-upload;
  approve + setAvailable never need a profile photo.
- **Monthly earnings — pure + HTTP:** recordEarning appends
  once (dedupe by requestId) / ignores cancelled / waiting /
  no-captain / free trips; prune 60 days; syncEarnings backfill
  + prune; `save(done)` records one entry (fare + captain +
  time), re-save no duplicate, cancelled none, 61-day-old
  pruned, 30-day-old kept.
- **Return-fee surcharge — pure (+12, `test/local-test.cjs`):**
  `normalizeReq` defaults (`basePrice` = price, surcharge
  fields 0/false); `hasNearCaptain` true for a near captain
  even when he rejected / is busy; false for far-only, no-GPS,
  suspended, expired, offline captains and no-GPS requests;
  (a) far-only captains → clock stamps, no offer before 5:00,
  offer at 5:00, price unchanged; (b) zero eligible captains
  (none at all / suspended-only) → never, however long; (c)
  near captain rejected → no surcharge, clock 0; near goes
  offline → clock starts → offer after 5 min; near appears
  mid-wait → clock resets; no-GPS request → no offer, clock
  stays 0; done/cancelled → never, clock cleared.
- **Return-fee surcharge — HTTP (+29):** create → offered;
  `noNearSince` 6 min in the past → offer appears on the next
  tick, price unchanged; `acceptSurcharge` default 20 → price
  30+20=50, `basePrice` 30 kept, re-offered at once; second
  accept → `not_offered`; `declineSurcharge` → price kept,
  `surchargeDeclined`, never re-offered; negotiated 15 → price
  45; invalid amounts (0 / -5 / "abc") → `invalid_surcharge`
  and the offer survives; final accept → 50; `save(done)` on
  the surcharge trip records earnings fare **50** (the FINAL
  price). NOTE: two failures during development were test
  setup, not server bugs — captain #2 in the harness has GPS
  1.47 km from the usual pickup, so he IS near and rightly
  resets the clock (the surcharge HTTP pickup was moved to
  (29.0, 30.0), far from every captain with GPS); and the tick
  stamped `noNearSince` for a no-GPS request (now guarded).

Files changed for v2.5.4: `lib/logic.js` (surcharge constants +
`noNearSince` + `eligibleCaptains` / `hasNearCaptain` /
`shouldOfferSurcharge` + tick pass; earnings record/sync/prune;
capprofile key prefix), `api/action.js` (`acceptSurcharge` /
`declineSurcharge`; `save` records earnings), `api/idphoto.js`
(kind `"capprofile"`; face delete now 400 like `"id"`; removed
the v2.5.3 face-delete-forces-offline `withState` block),
`test/local-test.cjs`, `package.json` 2.5.4.
**Deploy together with the v2.5.5 app.**

## v2.5.3 result: 305 passed, 0 failed (224 local + 70 crypto + 11 Upstash-path)

New v2.5.3 checks (+15 over the v2.5.2 baseline of 290):

- **Approve gate — HTTP (+7, `test/local-test.cjs`, end of
  `httpTests` on a fresh captain `cap-gate`):** approve with no
  photos → 400 `missing_photo`; ID photo only → 400
  `missing_photo`; ID + face → 200 (number > 0); approved
  captain is available; face delete → ok, `deleted: 1`;
  state shows available=false after the face delete;
  setAvailable(true) without a face photo stays false; face
  re-upload ok; setAvailable(true) works once the photo is back.
- **Pre-approve uploads (+0 checks, scaffolding):** the two
  test JPEGs moved to the top of `httpTests` with an
  `uploadBothPhotos(id)` helper — every approve in the file
  (Ahmed, Mohamed, Karim, Omar) now uploads ID + face first,
  and the "GET face before upload → 404" check became "GET
  face returns the pre-approve upload". Same in
  `test/crypto-test.cjs` (+2 upload checks before cap-z's
  approve; the idphoto section re-uploads the same bytes).
- **Face delete takes the captain offline (+3, local-test
  v2.5.2 section):** after keptAId's face delete, state shows
  #1 available=false; after the re-upload, setAvailable(true)
  returns available=true again.

Files changed for v2.5.3: `api/action.js` (approve: `redis.get`
on both photo keys, 400 `missing_photo`; setAvailable: no face
key → 200 `{available:false}`), `api/idphoto.js` (face delete
also forces `available=false` via `withState`; import
extended), `test/local-test.cjs`, `test/crypto-test.cjs`,
`package.json` 2.5.3. No `lib/logic.js` change.
**Deploy together with the v2.5.4 app.**

## v2.5.2 result: 290 passed, 0 failed (211 local + 68 crypto + 11 Upstash-path)

New v2.5.2 checks (+4 over the v2.5.1 baseline of 286, all in
`test/local-test.cjs`, live-HTTP block after the v2.5.1
customer-delete block):

- **Captain face photo delete — HTTP (+4 net):** the old
  "delete kind face → 400" check is replaced by the delete
  flow — POST `{captainId, kind:"face", delete:true}` ok,
  `deleted: 1`; GET face after delete → 404; delete again ok,
  `deleted: 0` (idempotent); the ID photo is intact after the
  face delete; re-upload after delete ok and GET returns the
  data (change-photo flow). The "delete kind id → 400
  `invalid_kind`" check stays (the ID photo is the approval
  record and is never deletable).

Files changed for v2.5.2: `api/idphoto.js` ONLY (POST
`delete:true` branch now allows kind `"face"` as well as
`"customer"` — `redis.del` on the face key; kind `"id"` still
400; no `lib/logic.js` change — `normalizeCaptain` /
`dedupeByPhone` already treat an empty photo as "no photo"),
`test/local-test.cjs` (face-delete flow), `package.json`
(2.5.2). **Deploy note:** a v2.5.2 app deleting a captain
face photo against the v2.5.1 server gets a 400 and the old
photo stays on the customer's phone until this server is
deployed, so server + app go live together.

## v2.5.1 result: 286 passed, 0 failed (207 local + 68 crypto + 11 Upstash-path)

New v2.5.1 checks (+9 over the v2.5 baseline of 277, all in
`test/local-test.cjs`, live-HTTP block after the v2.5 customer
photo block):

- **Customer photo delete — HTTP (+9):** POST
  `{customerPhone, kind:"customer", delete:true}` ok,
  `deleted: 1`; GET customer after delete → 404; delete again
  ok, `deleted: 0` (idempotent); delete with kind `"id"` →
  400 `invalid_kind`; delete with kind `"face"` → 400
  `invalid_kind`; the captain ID photo AND face photo under
  the same id are intact after the refused deletes; re-upload
  after delete ok and GET returns the data (change-photo flow).

Files changed for v2.5.1: `api/idphoto.js` ONLY (POST
`delete:true` branch — customer kind only, `redis.del` on the
`custface` key, `{ok:true, deleted:0|1}`; no `lib/logic.js`
change — `normalizeCustomer` / `dedupeCustomers` already treat
an empty photo as "no photo"), `test/local-test.cjs` (9 new
checks), `package.json` (2.5.1). **Deploy note:** a v2.5.1 app
deleting a photo against the v2.5 server gets a 400
(`invalid_photo` — no `data` field) and the old photo stays
on the captain's phone until this server is deployed, so
server + app go live together.

## v2.5 result: 277 passed, 0 failed (198 local + 68 crypto + 11 Upstash-path)

New v2.5 checks (+31 over the v2.4 baseline of 246):

- **Customers — pure logic (+9, `test/local-test.cjs`,
  `logicTests()`):** `normalizeCustomer` normalises the phone
  (`+20 100 222-3333` → `01002223333`) and defaults photo /
  ratings to empty / 0; `normalizeReq` defaults
  `customerRating` to 0 and keeps it + the comment when set;
  `dedupeCustomers` — same phone in two formats = one record
  with ratings summed; newer name wins, older kept when the
  newer is empty; newer face photo wins, older kept when the
  newer is empty; `publicCustomer` strips `facePhotoUri`;
  `upsertCustomer` creates a stub, fills an empty name only,
  same record twice; `emptyState` has `customers: []` and an
  old state without `customers` → `[]`; `publicState`
  includes customers with the photo stripped.
- **Customers — HTTP (+15):** `registerCustomer` ok, phone
  normalised, visible in `state.customers` with the photo
  stripped; same phone twice = one record, newer name wins;
  empty phone → `400 invalid_customer`; `create` offers the
  trip AND upserts the customer stub (name + phone, no rating
  yet); `rateCustomer` before done → `not_done`; done trip ok
  (`customerRating` 4 on the request, `ratingSum` 4 /
  `ratingCount` 1 on the customer); does NOT touch the
  captain rating (sum/count unchanged) and does NOT set the
  captain-side `rating`; second rating →
  `already_rated`; invalid stars (9) → `invalid_stars`;
  unknown request → `404`; `rate` after `rateCustomer` ok —
  both ratings live side by side (captain 5, customer 4).
- **Customer face photo — HTTP (+7, the `kind:"customer"`
  idphoto block):** GET customer before upload → 404; upload
  ok (`customerPhone` field); GET customer returns the data;
  GET `face` and GET `id` for the customer phone → 404
  (separation); a captain face upload under the same id
  succeeds AND the customer photo stays intact afterwards.

Files changed for v2.5: `lib/logic.js` (`CUST_FACE_KEY_PREFIX`,
`normalizeCustomer`, `dedupeCustomers`, `publicCustomer`,
`upsertCustomer`, `findCustomerByPhone`, `customers` in
`emptyState` / `normalizeState` / `publicState`,
`customerRating` fields in `normalizeReq`, exports),
`api/action.js` (`registerCustomer`, `rateCustomer`, `create`
upserts a customer stub), `api/idphoto.js` (`kind:"customer"`,
`customerPhone` alias on POST and GET), `test/local-test.cjs`
(31 new checks), `package.json` (2.5.0).

## v2.4 result: 246 passed, 0 failed (167 local + 68 crypto + 11 Upstash-path)

New v2.4 checks (+48 over the v2.3 baseline of 198):

- **Face photo (+12):**
  - **Logic (`test/local-test.cjs`, `logicTests()`):** `normalizeCaptain`
    keeps `facePhotoUri` (defaults to `""`); `publicCaptain` strips
    both `idPhotoUri` and `facePhotoUri` to `""`; dedupe merge — the
    newer record's face photo wins, and a newer dropped record's face
    photo is copied onto the kept approved record.
  - **HTTP (`test/local-test.cjs`, `httpTests()`):** face upload
    (`kind:"face"`) → 200; GET `?kind=face` returns the face data;
    GET id after the face upload still returns the ID photo
    (separation); GET face before upload → 404; GET face with the
    wrong admin hash → 401; bad kind on POST and on GET →
    `400 invalid_kind`; the state strips `facePhotoUri` to `""`.
- **Trip chat (+24, Adam 2026-11-29 13:32):**
  - **Logic:** `normalizeReq` defaults `messages` to `[]`;
    messages kept + malformed dropped + capped at 50;
    `appendChatMessage` appends customer + captain in order,
    trims text, rejects empty/blank, rejects 201 chars and
    accepts exactly 200, rejects a bad sender, rejects offered
    and done requests (`not_accepted`), unknown request →
    `not_found`, keeps only the last 50.
  - **HTTP:** chat on an offered request → `400 not_accepted`;
    unknown request → `404`; empty / blank / 201-char text →
    `400 invalid_message`; bad sender → `400 invalid_sender`;
    customer + captain sends ok (captain text trimmed); both
    messages ride in `/api/state` in order; exactly 200 chars
    accepted; chat after done → `400 not_accepted`; messages
    survive the done save.
- **15-minute chat retention (+12, Adam 2026-11-29 13:36):**
  - **Logic:** `normalizeReq` keeps `endedAt` (defaults 0);
    `tick()` wipes messages of a trip ended >15 min ago; keeps
    messages of a trip ended <15 min ago (done 5 min, cancelled
    14 min); never wipes a live (accepted) trip; stamps `endedAt`
    on a finished trip that lacks it (messages kept that tick);
    a trip stamped 16 min ago is wiped on the next tick.
  - **HTTP:** ending the trip stamps `endedAt`; messages kept
    5 min after the end; wiped >15 min after the end (lazy tick
    on `GET /api/state`); `cancel` stamps `endedAt` (retention
    starts at cancel).

Files changed for v2.4: `lib/logic.js` (`FACE_KEY_PREFIX`,
`normalizeCaptain`, `publicCaptain`, dedupe merge, export;
`CHAT_MAX_LEN` / `CHAT_MAX_COUNT` / `CHAT_RETENTION_MS` /
`CHAT_SENDERS`, `normalizeChatMessage`, `normalizeReq`
`messages` + `endedAt`, `appendChatMessage`, `tick()` chat
wipe), `api/action.js` (`chat` action; `save` stamps `endedAt`;
`cancel` stamps `endedAt`), `api/idphoto.js` (`kind` on POST +
GET, `photoKey()` helper), `test/local-test.cjs` (48 new
checks), `package.json` (2.4.0).

## Test command (v2.3)

```bash
cd ~/workspace/goals/goal/files/tuktuk-server
npm test        # node test/local-test.cjs && node test/crypto-test.cjs
                #   && node test/upstash-path-test.cjs
```

## Result (v2.3): 195 passed, 0 failed (116 local + 68 crypto + 11 Upstash-path)

### (D) Crypto tests — new in v2.3 (68 checks, `test/crypto-test.cjs`)

- **Unit (`lib/crypto.js`):** round-trip for JSON / Arabic+emoji /
  empty / 5 KB plaintexts; envelope is `{data, sig}` only, base64
  single line, sig 64 hex chars. `sig` verified independently as
  `HMAC-SHA256(SHA256(key bytes), base64 ciphertext)`.
- **openssl cross-check (both directions):** Node ciphertext decrypts
  with `openssl enc -d -aes-256-cbc -K <key> -iv <iv>`, and openssl
  ciphertext (with a Node-computed HMAC) decrypts with
  `decryptEnvelope` — the scheme is byte-identical to CineReels
  `videos.enc`.
- **Tamper rejection:** flipping one base64 char of the ciphertext →
  `bad_signature`; wrong sig / another envelope's sig →
  `bad_signature`; wrong key → `bad_signature`. Malformed envelopes
  (null, array, missing `data`/`sig`, non-string data, garbage sig,
  garbage base64) → `bad_envelope`. Missing/malformed env vars →
  `isConfigured() false`, encrypt/decrypt throw
  `encryption_not_configured`.
- **Live encrypted e2e (real `api/` handlers via `test/serve.cjs`):**
  tampered envelope over HTTP → `401 bad_signature` (plain);
  plain body → `400 bad_envelope`; `GET /api/state` returns an
  envelope (`data`+`sig` only) that decrypts to the 5 default zones.
  Full flow: register → approve (trialEndsAt ≈ now+7d) → create
  offered to the on-trial captain → **zones** (add ok, duplicate →
  `zone_exists`, empty name / price 0 / fractional price →
  `invalid_zone`, update by hamza-variant name `الصنفرة` → updates
  `الصنفره` and keeps its spelling, unknown → `404`, delete ok then
  `404`, zones survive the state round-trip) → **subscription**
  (`setSubscriptionPrice` 100 ok / negative → `invalid_price` /
  wrong hash → `401`, visible in state; `setSubscription` until=0
  ok, past `until` + live trial → status `trial`, future `until` →
  status `subscribed`, unknown captain → `404`, negative `until` →
  `invalid_until`, wrong hash → `401`) → **arrival** (on an offered
  request → `400 not_accepted`; save to `accepted` → `arrived` ok,
  `arrivedAt` = server time, visible in state; unknown → `404`) →
  **idphoto** upload + GET over the envelope, plain POST →
  `400 bad_envelope`.
- **No-env server (second harness, no `TUKTUK_ENC_*`):** `/api/health`
  stays plain 200; `GET /api/state`, `POST /api/action`, `POST/GET
  /api/idphoto` → `503 encryption_not_configured`.
- **Limits of the e2e:** an *expired* captain getting no offers is
  covered only by the pure-logic tests (below) — the HTTP API has no
  admin "set trial" action, so a trial cannot be forced into the past
  over HTTP. The `expired` status itself is exercised over HTTP via
  `setSubscription` with a past `until` only when the trial is also
  over, which cannot be arranged through the API.

### (A) Pure-logic tests — v2.3 additions (in `test/local-test.cjs`)

- `subscriptionStatus`: subscribed while `now <= subscribedUntil`;
  trial while `now <= trialEndsAt`; expired when both are past;
  `0/0` (pre-v2.3 record) is expired; subscription beats an expired
  trial. `trialDaysLeft`: 7 days from approval, part-day counts as 1,
  0 once over.
- `assignNext` skips an expired captain even when he is nearest; a
  subscribed captain past his trial is still offered. (The logic-test
  captains now carry a live `trialEndsAt` — a captain with no trial
  or subscription at all gets no offers, by design.)
- Zones: `emptyState` has exactly the 5 defaults with the exact
  spellings (الداون تاون 15، مول الاحمدي 20، الصنفره 30، مساكن
  الاماراتيه 50، مساكن الجيش 60), no Borg El Arab line;
  `subscriptionPrice` defaults to 0; an old state without `zones`
  gets the defaults, an explicit empty `zones` array stays empty;
  `normalizeZoneName` is hamza/teh-marbuta-insensitive and strips
  diacritics / collapses spaces.
- `normalizeReq.arrivedAt` defaults to 0; `normalizeCaptain`
  `trialEndsAt`/`subscribedUntil` default to 0.

### (B) Live HTTP tests — v2.3 changes

All calls now go through the envelope (`encPost`/`encGet` with a
fixed test-only key `0x11…/0x22…` — NOT the real key); a plain
(unenveloped) `POST /api/action` → `400 bad_envelope`. New checks:
empty state carries the 5 default zones + `subscriptionPrice 0`;
`approve` returns `trialEndsAt` ≈ now+7d and the stored captain
carries it with `subscribedUntil 0`. All pre-v2.3 HTTP checks still
pass unchanged (queue, ratings, suspend, complaints, admin gating,
idphoto round-trip, payment validation).

### (E) Upstash-path tests — v2.3 changes

`test/upstash-path-test.cjs` now sets a test-only key (`0x66…/0x77…`),
encrypts the `register` call and decrypts enveloped state/action
responses; all 11 checks pass unchanged in behaviour.

### (F) Manual check with the REAL key (local only, key never printed)

`test/envelope.cjs` (dev helper) + `test/serve.cjs` with the real
`.enc_key.txt` loaded: encrypted `checkAdmin` → decrypted
`{"ok":true}`; encrypted `GET /api/state` → decrypted state with the
5 default zones. The real key value never appeared in any output.

## Not verified here (v2.3 additions)

- **No live Vercel deploy** (no account here) — deploy is Adam's
  phone steps in README.md (including the new Step 3.5: set
  `TUKTUK_ENC_KEY` / `TUKTUK_ENC_IV` in Vercel, then Redeploy).
- **No real Upstash instance** — the Upstash REST path in
  `lib/redis.js` was not exercised against a live database; only the
  in-memory fallback ran. First-deploy curl smoke test in the README
  covers this.
- **No Android client test** — the v2.3 app is built by a sibling
  agent against the frozen contract in README.md ("Encryption" +
  actions table). The two sides meet there; the first live check is
  the Step 5 smoke test (decrypted state shows the 5 default zones).
- **No load test.**
- **No live Upstash check of the fix** — the new `upstash_error`
  health reporting was verified only against a stubbed `fetch`; the
  first live `/api/health` read after redeploy is the real check.
- **Cutover risk (by design, not a bug):** v2.2.1 clients are
  rejected (`400 bad_envelope`) and cannot read enveloped responses.
  The server and the v2.3 app must go live together. Also: captains
  approved before v2.3 have `trialEndsAt = 0`, read as `expired`,
  and get no offers until the admin renews them with
  `setSubscription` — see README.md "Honest limits" item 10.

---

## Previous verification (v2.0–v2.2, kept for reference)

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

## v2.3 cutover migration (final integration, 2026-11-28)

- **Problem found at integration:** captains approved before v2.3 have `trialEndsAt = 0` and `subscribedUntil = 0`, so `subscriptionStatus()` reads "expired" and `assignNext` skips them until the admin renews them.
- **Fix:** `logic.tick()` now starts a 7-day trial NOW for any approved captain with both fields 0 — one-time (once set, non-zero, never re-applied) and persisted by `withState` on the first request after cutover. The app's `LocalBackend.tick()` does the same for local mode. Tests added on both sides (server: 3 new checks in `local-test.cjs`; app: covered by SubscriptionTest/FlowTest).
- **Test totals after the fix:** `npm test` 198/198 (local 119 + crypto 68 + upstash-path 11).
