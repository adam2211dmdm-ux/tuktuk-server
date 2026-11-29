// lib/logic.js — pure queue/state logic for the TukTuk v2 online server.
// Faithful port of the v1 Android logic:
//   LocalBackend.java (assignNext / tick / rateTrip / cancelTrip /
//   approveCaptain / rejectCaptain) + Store.java (normalizePhone,
//   dedupeByPhone, nextCaptainNumber) + Geo.java (distanceKm, hasLocation).
// No I/O here — every function works on plain objects, so the local
// tests can exercise the queue without Redis or HTTP.

const DEFAULT_ADMIN_HASH =
  '712af347c7918c53b90bfb927195aa07496dfb41517fafb8523a83d69440ff2b';
// NOTE: this is a SHA-256 HASH, not a password. It is the seed already
// public in the v1 app source (Store.DEFAULT_ADMIN_PASSWORD_HASH). The
// admin changes it from the app (changeAdmin); the plaintext password
// is never stored or sent anywhere.

const OFFER_TIMEOUT_MS = 30 * 1000; // an offer unanswered for 30s moves on
const RETRY_DELAY_MS = 15 * 1000; // queue exhausted -> next round after 15s
const TRIAL_MS = 7 * 24 * 3600 * 1000; // v2.3: free captain trial, 7 days from approval

// v2.3 zones — the fixed-price list, server-side so the admin can
// change it without an app update. Spellings MUST match ZonePrices in
// the app exactly. NOTE: there is deliberately NO "برج العرب الجديدة"
// line — the city itself is the service area (Adam, 2026-11-28).
const DEFAULT_ZONES = [
  { name: 'الداون تاون', price: 15 },
  { name: 'مول الاحمدي', price: 20 },
  { name: 'الصنفره', price: 30 },
  { name: 'مساكن الاماراتيه', price: 50 },
  { name: 'مساكن الجيش', price: 60 },
];
const DEFAULT_SUBSCRIPTION_PRICE = 0; // EGP/month, 0 = not set yet

const STATE_KEY = 'tuktuk:v1:state';
const LOCK_KEY = 'tuktuk:v1:lock';
const PHOTO_KEY_PREFIX = 'tuktuk:v1:photo:';
// v2.4: the clear personal (face) photo lives under its own key so
// it can never overwrite (or be overwritten by) the ID photo.
const FACE_KEY_PREFIX = 'tuktuk:v1:face:';
// v2.5: the CUSTOMER's clear personal (face) photo lives under its
// own key, keyed by the customer's NORMALISED phone (customers have
// no captain id) — so it can never overwrite (or be overwritten by)
// a captain's ID or face photo.
const CUST_FACE_KEY_PREFIX = 'tuktuk:v1:custface:';
// v2.5.5 (Adam 2026-11-29 17:08): the captain's PROFILE photo lives
// under its own key — a SEPARATE photo from the verification
// (face) photo, so it can never overwrite (or be overwritten by)
// the ID or verification photo. Optional, managed from "ملفي".
const CAP_PROFILE_KEY_PREFIX = 'tuktuk:v1:capprofile:';
const PHOTO_MAX_BYTES = 250 * 1024; // client downscales to 800px q60 first
const PHOTO_TTL_SEC = 30 * 24 * 3600; // 30 days
// v2.5.5 (Adam 2026-11-29 17:15): monthly earnings — completed
// trips are kept for 60 days only; the app sums the current
// calendar month from completedAt (no ready-made monthly total
// is stored — the phone's calendar decides the month).
const EARNINGS_RETENTION_MS = 60 * 24 * 3600 * 1000;
// v2.5.5 (Adam 2026-11-29 17:15, gate corrected 17:23): the
// RETURN fee — when a request sits unaccepted for 5 minutes and
// captains exist but NONE is near the customer (<= NEAR_KM), the
// customer is offered a +RETURN_FEE return fee (negotiable — the
// 20 is a proposal, not imposed). The fee is NEVER added
// automatically: only the customer's acceptSurcharge adds it.
// NEAR_KM is one constant so the radius is easy to change.
const SURCHARGE_WAIT_MS = 5 * 60 * 1000;
const RETURN_FEE = 20;
const NEAR_KM = 3;

const REQ_STATUSES = ['waiting', 'offered', 'countered', 'accepted', 'done', 'cancelled'];
// v2.4 chat (Adam 2026-11-29 13:32): text chat between the captain
// and the customer on the trip screen, from acceptance until the
// trip ends. Messages ride inside the request object in /api/state
// (so the 5s poll delivers them) and travel inside the same
// AES+HMAC envelope as every other action. 200 chars max per
// message, last 50 messages kept per request.
// Refinement (Adam 2026-11-29 13:36): the chat lives ONLY during
// the trip + 15 minutes after it ends (done or cancelled). tick()
// wipes `messages` once now > endedAt + CHAT_RETENTION_MS — no copy
// survives anywhere (not in the state, not in the trip history:
// the history never carries messages). `endedAt` is stamped when
// the trip ends (cancel action / save to done/cancelled / tick
// migration for a legacy ended request without one).
const CHAT_MAX_LEN = 200;
const CHAT_MAX_COUNT = 50;
const CHAT_RETENTION_MS = 15 * 60 * 1000;
const CHAT_SENDERS = ['customer', 'captain'];
const CAPTAIN_STATUSES = ['pending', 'approved', 'rejected'];
const COMPLAINT_STATUSES = ['new', 'warned', 'suspended', 'resolved'];
const PAYMENTS = ['cash', 'transfer']; // NEVER any card

// ---------------- small coercions ----------------
function num(v, dflt) {
  const n = Number(v);
  return Number.isFinite(n) ? n : dflt;
}
function int(v, dflt) {
  return Math.trunc(num(v, dflt));
}
function str(v, dflt) {
  return typeof v === 'string' ? v : dflt === undefined ? '' : dflt;
}
function bool(v, dflt) {
  return typeof v === 'boolean' ? v : dflt;
}

// ---------------- Geo (port of Geo.java) ----------------
function hasLocation(lat, lng) {
  return num(lat, 0) !== 0 || num(lng, 0) !== 0;
}

function distanceKm(lat1, lng1, lat2, lng2) {
  const R = 6371.0;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLng = ((lng2 - lng1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLng / 2) *
      Math.sin(dLng / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

// ---------------- phone normalisation (port of Store.normalizePhone) ----------------
// Strip spaces/dashes, +20 -> 0, 20xxxxxxxxxxxx (12 digits) -> 0...
function normalizePhone(phone) {
  if (phone === null || phone === undefined) return '';
  let s = String(phone).trim().replace(/[\s-]/g, '');
  if (s.startsWith('+20')) s = '0' + s.substring(3);
  else if (s.startsWith('20') && s.length === 12) s = '0' + s.substring(2);
  return s;
}

// ---------------- zone-name normalisation (port of ZonePrices.normalize) ----------------
// Strip tanwin/harakat + superscript alef, أ إ آ -> ا, ة -> ه, ى -> ي,
// collapse repeated whitespace. Zone matching is done on the normalised
// form, so admin typos in hamza / teh-marbuta / alef do not break it.
function normalizeZoneName(s) {
  if (s === null || s === undefined) return '';
  let out = '';
  const t = String(s).trim();
  for (let i = 0; i < t.length; i++) {
    const ch = t[i];
    const code = t.charCodeAt(i);
    if (code >= 0x064b && code <= 0x0652) continue; // tanwin + harakat
    if (code === 0x0670) continue; // superscript alef
    let c = ch;
    if (c === 'أ' || c === 'إ' || c === 'آ') c = 'ا';
    else if (c === 'ة') c = 'ه';
    else if (c === 'ى') c = 'ي';
    out += c;
  }
  return out.replace(/\s+/g, ' ').trim();
}

function normalizeZone(z) {
  z = z && typeof z === 'object' ? z : {};
  return {
    name: typeof z.name === 'string' ? z.name.trim() : '',
    price: int(z.price, 0),
  };
}

// ---------------- subscription (v2.3) ----------------
// A captain is "subscribed" while now <= subscribedUntil, else on
// "trial" while now <= trialEndsAt, else "expired". trialEndsAt is set
// at approval (now + TRIAL_MS); subscribedUntil is 0 until the admin
// marks the captain subscribed (setSubscription). A captain approved
// before v2.3 has both fields 0 — tick() migrates him once at cutover
// (trial starts now, +7 days) instead of leaving him "expired".
function subscriptionStatus(captain, now) {
  const c = captain && typeof captain === 'object' ? captain : {};
  const trialEndsAt = int(c.trialEndsAt, 0);
  const subscribedUntil = int(c.subscribedUntil, 0);
  // Literal rule from the spec: subscribed if now <= subscribedUntil,
  // else trial if now <= trialEndsAt, else expired. A 0 field never
  // satisfies "now <=" for a positive now, so a captain with both
  // fields 0 (approved before v2.3) reads as "expired".
  if (now <= subscribedUntil) return 'subscribed';
  if (now <= trialEndsAt) return 'trial';
  return 'expired';
}

// Whole days of trial left (ceil, so any remaining part-day counts as
// a day the captain still sees). 0 once the trial has ended or was
// never set. A subscribed captain's trial clock is reported as-is.
function trialDaysLeft(captain, now) {
  const c = captain && typeof captain === 'object' ? captain : {};
  const trialEndsAt = int(c.trialEndsAt, 0);
  if (trialEndsAt <= 0 || now >= trialEndsAt) return 0;
  return Math.ceil((trialEndsAt - now) / (24 * 3600 * 1000));
}

// ---------------- state shape ----------------
function emptyState() {
  return {
    captains: [],
    // v2.5: registered customers (by phone) — photo + rating live
    // here; the photo BYTES live under CUST_FACE_KEY_PREFIX.
    customers: [],
    requests: [],
    complaints: [],
    // v2.5.5 (Adam 2026-11-29 17:15): completed trips, one entry
    // each — captain id + number, the agreed fare (final price
    // after negotiation) and the completion time (epoch ms).
    // Cancelled trips are never recorded. Kept for 60 days only
    // (see syncEarnings); the app sums the current month.
    earnings: [],
    zones: DEFAULT_ZONES.map((z) => ({ name: z.name, price: z.price })),
    subscriptionPrice: DEFAULT_SUBSCRIPTION_PRICE,
    adminHash: DEFAULT_ADMIN_HASH,
    updatedAt: 0,
  };
}

function normalizeCaptain(c) {
  c = c && typeof c === 'object' ? c : {};
  const status = CAPTAIN_STATUSES.includes(c.status) ? c.status : 'pending';
  return {
    id: str(c.id),
    number: int(c.number, 0),
    name: str(c.name),
    phone: str(c.phone),
    idPhotoUri: str(c.idPhotoUri),
    // v2.4: clear personal (face) photo — same storage pattern as
    // the ID photo (local Uri offline, "" online; the bytes travel
    // separately via /api/idphoto with kind "face").
    facePhotoUri: str(c.facePhotoUri),
    // v2.5.5: the PROFILE photo — a SEPARATE, optional photo from
    // the verification (face) photo (local Uri offline, "" online;
    // the bytes travel separately via /api/idphoto with kind
    // "capprofile"). Never gates approval or availability.
    profilePhotoUri: str(c.profilePhotoUri),
    tukPhotoUri: str(c.tukPhotoUri),
    available: bool(c.available, true),
    lat: num(c.lat, 0),
    lng: num(c.lng, 0),
    locUpdatedAt: int(c.locUpdatedAt, 0),
    status,
    rejectReason: str(c.rejectReason),
    createdAt: int(c.createdAt, 0),
    suspended: bool(c.suspended, false),
    ratingSum: int(c.ratingSum, 0),
    ratingCount: int(c.ratingCount, 0),
    // v2.1: captain rules acceptance (client sends it in the register
    // captain JSON; the admin panel shows it). Default false — old
    // records that predate v2.1 never accepted the rules.
    acceptedRules: bool(c.acceptedRules, false),
    rulesAcceptedAt: int(c.rulesAcceptedAt, 0),
    // v2.3 subscription: trial ends 7 days after approval (set by the
    // approve action); subscribedUntil is 0 until the admin marks the
    // captain subscribed. Both are ms epoch.
    trialEndsAt: int(c.trialEndsAt, 0),
    subscribedUntil: int(c.subscribedUntil, 0),
  };
}

// ---------------- customers (v2.5) ----------------
// A customer is keyed by NORMALISED phone (no id, no status —
// every registered phone is a customer). The record carries the
// clear personal (face) photo marker + the captain's rating of
// the customer (1-5 stars after a trip, like the customer's
// rating of the captain). The photo BYTES live under
// CUST_FACE_KEY_PREFIX (see /api/idphoto kind "customer") — the
// state only ever carries "" for facePhotoUri in the public view.
function normalizeCustomer(c) {
  c = c && typeof c === 'object' ? c : {};
  return {
    phone: normalizePhone(c.phone),
    name: str(c.name),
    facePhotoUri: str(c.facePhotoUri),
    ratingSum: int(c.ratingSum, 0),
    ratingCount: int(c.ratingCount, 0),
    createdAt: int(c.createdAt, 0),
  };
}

// One phone = one record. Keep the NEWEST record as the base and
// merge the dropped one's ratings into it; a newer non-empty name
// / face-photo marker wins, an older one is kept when the newer
// record has none (a re-registration without a photo must not
// erase the photo that is already on file).
function dedupeCustomers(raw) {
  const kept = [];
  const byPhone = new Map();
  for (const c0 of raw) {
    const c = normalizeCustomer(c0);
    const key = c.phone;
    if (!key) {
      kept.push(c);
      continue;
    }
    const old = byPhone.get(key);
    if (!old) {
      byPhone.set(key, c);
      kept.push(c);
      continue;
    }
    let keep = old;
    let drop = c;
    if (c.createdAt > old.createdAt) {
      keep = c;
      drop = old;
    }
    keep.ratingSum += drop.ratingSum;
    keep.ratingCount += drop.ratingCount;
    if (!keep.name && drop.name) keep.name = drop.name;
    if (!keep.facePhotoUri && drop.facePhotoUri) {
      keep.facePhotoUri = drop.facePhotoUri;
    }
    if (drop.createdAt < keep.createdAt) keep.createdAt = drop.createdAt;
    byPhone.set(key, keep);
    for (let i = 0; i < kept.length; i++) {
      if (kept[i] === drop) kept[i] = keep;
    }
  }
  return kept;
}

// Customer as sent to clients: facePhotoUri is ALWAYS "" — the
// photo is fetched separately via GET /api/idphoto (kind
// "customer"), like the captain photos.
function publicCustomer(c) {
  const n = normalizeCustomer(c);
  n.facePhotoUri = '';
  return n;
}

function findCustomerByPhone(state, phone) {
  const key = normalizePhone(phone);
  if (!key) return null;
  return state.customers.find((c) => normalizePhone(c.phone) === key) || null;
}

// Find the customer's record, creating a stub when missing.
// `name` fills an empty name only — it never overwrites the name
// a customer registered with. Ratings are never touched here.
function upsertCustomer(state, phone, name) {
  const key = normalizePhone(phone);
  if (!key) return null;
  let c = findCustomerByPhone(state, key);
  if (!c) {
    c = normalizeCustomer({
      phone: key,
      name: typeof name === 'string' ? name : '',
      facePhotoUri: '',
      ratingSum: 0,
      ratingCount: 0,
      createdAt: Date.now(),
    });
    state.customers.push(c);
    return c;
  }
  if ((!c.name || c.name.length === 0) && typeof name === 'string' && name) {
    c.name = name;
  }
  return c;
}

function normalizeChatMessage(m) {
  m = m && typeof m === 'object' ? m : {};
  return {
    from: CHAT_SENDERS.includes(m.from) ? m.from : '',
    text: typeof m.text === 'string' ? m.text.trim() : '',
    at: int(m.at, 0),
  };
}

function normalizeReq(r) {
  r = r && typeof r === 'object' ? r : {};
  const status = REQ_STATUSES.includes(r.status) ? r.status : 'waiting';
  const payment = PAYMENTS.includes(r.payment) ? r.payment : 'cash';
  return {
    id: str(r.id),
    customerName: str(r.customerName),
    customerPhone: str(r.customerPhone),
    pickup: str(r.pickup),
    pickupLat: num(r.pickupLat, 0),
    pickupLng: num(r.pickupLng, 0),
    destination: str(r.destination),
    price: int(r.price, 0),
    counterPrice: int(r.counterPrice, 0),
    // v2.5.5 return-fee surcharge (Adam 2026-11-29 17:15, gate
    // corrected 17:23 + 17:25 FINAL): after 5 CONTINUOUS minutes
    // with no near captain (<= 3 km) — and only when captains
    // exist at all — the customer is offered a +20 return fee
    // (negotiable). basePrice is the ORIGINAL fare (price before
    // any surcharge); price is the CURRENT total (basePrice +
    // surcharge once accepted). Old requests have no basePrice —
    // it defaults to the current price, so the breakdown never
    // invents a fare. noNearSince is stamped by tick() when no
    // near captain exists and reset to 0 whenever one exists;
    // surchargeOffered is set by tick(); surchargeDeclined ("لأ،
    // استنى كده") blocks the offer from ever reappearing.
    basePrice: int(r.basePrice, 0) || int(r.price, 0),
    surcharge: int(r.surcharge, 0),
    surchargeOffered: bool(r.surchargeOffered, false),
    surchargeAt: int(r.surchargeAt, 0),
    surchargeDeclined: bool(r.surchargeDeclined, false),
    noNearSince: int(r.noNearSince, 0),
    status,
    assignedCaptain: int(r.assignedCaptain, 0),
    rejectedBy: str(r.rejectedBy),
    createdAt: int(r.createdAt, 0),
    assignedAt: int(r.assignedAt, 0),
    retryAt: int(r.retryAt, 0),
    payment,
    rating: int(r.rating, 0),
    ratingComment: str(r.ratingComment),
    // v2.5: the CAPTAIN rates the CUSTOMER after the trip (1-5
    // stars + optional comment), mirroring the customer's rating
    // of the captain. 0 = not rated yet. One rating per trip per
    // side — the rateCustomer action refuses a second one.
    customerRating: int(r.customerRating, 0),
    customerRatingComment: str(r.customerRatingComment),
    cancelledBy: str(r.cancelledBy),
    cancelReason: str(r.cancelReason),
    // v2.3 arrival: ms epoch when the captain arrived at the pickup
    // (set by the `arrived` action, accepted requests only); 0 = not yet.
    arrivedAt: int(r.arrivedAt, 0),
    // v2.4 chat retention: ms epoch when the trip ended (done or
    // cancelled); 0 = still live. tick() wipes `messages` 15 min
    // after this time (see CHAT_RETENTION_MS).
    endedAt: int(r.endedAt, 0),
    // v2.4 chat: messages inside the request (see CHAT_* above).
    // Old requests have none; a malformed entry is dropped; only
    // the last CHAT_MAX_COUNT are kept (oldest dropped first).
    messages: Array.isArray(r.messages)
      ? r.messages
          .map(normalizeChatMessage)
          .filter((m) => m.from !== '' && m.text.length > 0)
          .slice(-CHAT_MAX_COUNT)
      : [],
  };
}

/**
 * v2.4 chat: append one message to an accepted request.
 * Returns {ok:true, message} or {ok:false, error} where error is
 * one of 'not_found' | 'invalid_sender' | 'invalid_message' |
 * 'not_accepted'. A message longer than CHAT_MAX_LEN is REJECTED
 * (not truncated — the sender sees the limit); an empty/blank
 * message is rejected the same way. Only 'accepted' requests take
 * chat — before acceptance the two sides have not met yet, and
 * after 'done'/'cancelled' the trip is over.
 */
function appendChatMessage(req, from, text, now) {
  if (!req) return { ok: false, error: 'not_found' };
  if (!CHAT_SENDERS.includes(from)) return { ok: false, error: 'invalid_sender' };
  const t = typeof text === 'string' ? text.trim() : '';
  if (!t || t.length > CHAT_MAX_LEN) return { ok: false, error: 'invalid_message' };
  if (req.status !== 'accepted') return { ok: false, error: 'not_accepted' };
  if (!Array.isArray(req.messages)) req.messages = [];
  const message = { from, text: t, at: now };
  req.messages.push(message);
  if (req.messages.length > CHAT_MAX_COUNT) {
    req.messages = req.messages.slice(-CHAT_MAX_COUNT);
  }
  return { ok: true, message };
}

function normalizeComplaint(c) {
  c = c && typeof c === 'object' ? c : {};
  const status = COMPLAINT_STATUSES.includes(c.status) ? c.status : 'new';
  const payment = PAYMENTS.includes(c.payment) ? c.payment : 'cash';
  return {
    id: str(c.id),
    captainNumber: int(c.captainNumber, 0),
    captainName: str(c.captainName),
    customerName: str(c.customerName),
    customerPhone: str(c.customerPhone),
    requestId: str(c.requestId),
    destination: str(c.destination),
    price: int(c.price, 0),
    payment,
    reason: str(c.reason),
    details: str(c.details),
    createdAt: int(c.createdAt, 0),
    status,
  };
}

// ---------------- monthly earnings (v2.5.5, Adam 2026-11-29 17:15) ----------------
// One entry per COMPLETED trip: the captain (id + number), the
// agreed fare (the request's final price after negotiation) and
// the completion time (epoch ms). Cancelled trips are never
// recorded. Entries are deduplicated by requestId (a re-save of
// the same done trip must not double-count it) and pruned to the
// last 60 days. No monthly total is stored — the app sums the
// current calendar month from completedAt.
function normalizeEarning(e) {
  e = e && typeof e === 'object' ? e : {};
  return {
    requestId: str(e.requestId),
    captainId: str(e.captainId),
    number: int(e.number, 0),
    fare: int(e.fare, 0),
    completedAt: int(e.completedAt, 0),
  };
}

/** Record one completed trip (idempotent by requestId). No-op unless the request is done with a captain and a fare. */
function recordEarning(state, req, now) {
  if (!state || !req || req.status !== 'done') return false;
  if (!Array.isArray(state.earnings)) state.earnings = [];
  if (!req.id || int(req.assignedCaptain, 0) <= 0 || int(req.price, 0) <= 0) return false;
  if (state.earnings.some((e) => e.requestId === req.id)) return false;
  const cap = (state.captains || []).find((c) => int(c.number, 0) === int(req.assignedCaptain, 0));
  state.earnings.push(
    normalizeEarning({
      requestId: req.id,
      captainId: cap ? str(cap.id) : '',
      number: int(req.assignedCaptain, 0),
      fare: int(req.price, 0),
      completedAt: int(req.endedAt, 0) || now,
    })
  );
  pruneEarnings(state, now);
  return true;
}

/** Drop entries older than 60 days. */
function pruneEarnings(state, now) {
  if (!state || !Array.isArray(state.earnings)) return;
  const cutoff = now - EARNINGS_RETENTION_MS;
  state.earnings = state.earnings.filter((e) => int(e.completedAt, 0) > cutoff);
}

/**
 * Keep the earnings log consistent: prune entries older than 60
 * days, and backfill entries for trips that are already 'done'
 * in the state but were completed before this feature existed
 * (or by a client that never triggered recordEarning) — one
 * entry per request, completedAt from endedAt (or createdAt for
 * legacy trips that never got an end stamp).
 */
function syncEarnings(state, now) {
  if (!state) return;
  if (!Array.isArray(state.earnings)) state.earnings = [];
  for (const r of state.requests || []) {
    if (r.status !== 'done') continue;
    if (state.earnings.some((e) => e.requestId === r.id)) continue;
    if (int(r.assignedCaptain, 0) <= 0 || int(r.price, 0) <= 0) continue;
    const cap = (state.captains || []).find((c) => int(c.number, 0) === int(r.assignedCaptain, 0));
    state.earnings.push(
      normalizeEarning({
        requestId: r.id,
        captainId: cap ? str(cap.id) : '',
        number: int(r.assignedCaptain, 0),
        fare: int(r.price, 0),
        completedAt: int(r.endedAt, 0) || int(r.createdAt, 0) || now,
      })
    );
  }
  // Prune LAST (after the backfill) so an old done trip is never
  // re-added by the backfill in the same tick.
  pruneEarnings(state, now);
}

function normalizeState(s) {
  s = s && typeof s === 'object' ? s : {};
  const out = {
    captains: Array.isArray(s.captains) ? s.captains.map(normalizeCaptain) : [],
    // v2.5: old states have no `customers` key at all -> empty list.
    customers: Array.isArray(s.customers) ? s.customers.map(normalizeCustomer) : [],
    requests: Array.isArray(s.requests) ? s.requests.map(normalizeReq) : [],
    complaints: Array.isArray(s.complaints) ? s.complaints.map(normalizeComplaint) : [],
    // v2.5.5: old states have no `earnings` key at all -> empty list.
    earnings: Array.isArray(s.earnings) ? s.earnings.map(normalizeEarning) : [],
    // Zones: an old state has no `zones` key at all -> defaults. An
    // explicit empty array means the admin deleted every zone -> keep
    // it empty, do NOT refill the defaults.
    zones: Array.isArray(s.zones)
      ? s.zones.map(normalizeZone).filter((z) => z.name !== '')
      : DEFAULT_ZONES.map((z) => ({ name: z.name, price: z.price })),
    subscriptionPrice: int(s.subscriptionPrice, DEFAULT_SUBSCRIPTION_PRICE),
    adminHash:
      typeof s.adminHash === 'string' && /^[0-9a-fA-F]{64}$/.test(s.adminHash)
        ? s.adminHash.toLowerCase()
        : DEFAULT_ADMIN_HASH,
    updatedAt: int(s.updatedAt, 0),
  };
  out.captains = dedupeCaptains(out.captains);
  out.customers = dedupeCustomers(out.customers);
  return out;
}

// Captain as sent to clients: idPhotoUri AND facePhotoUri are
// ALWAYS "" — photos are fetched separately via GET /api/idphoto
// (admin only, kind "id" / "face"). v2.5.5: profilePhotoUri is
// "" too — fetched via /api/idphoto kind "capprofile".
function publicCaptain(c) {
  const n = normalizeCaptain(c);
  n.idPhotoUri = '';
  n.facePhotoUri = '';
  n.profilePhotoUri = '';
  return n;
}

function publicState(state) {
  return {
    captains: state.captains.map(publicCaptain),
    // v2.5: customers ride the same snapshot (photo stripped —
    // fetched via /api/idphoto kind "customer").
    customers: (Array.isArray(state.customers) ? state.customers : []).map(publicCustomer),
    requests: state.requests.map(normalizeReq),
    complaints: state.complaints.map(normalizeComplaint),
    // v2.5.5: monthly earnings — one entry per completed trip
    // (no ready-made monthly total; the app sums the current
    // calendar month from completedAt).
    earnings: (Array.isArray(state.earnings) ? state.earnings : []).map(normalizeEarning),
    zones: (Array.isArray(state.zones) ? state.zones : []).map(normalizeZone),
    subscriptionPrice: int(state.subscriptionPrice, DEFAULT_SUBSCRIPTION_PRICE),
    adminHash: state.adminHash,
    updatedAt: state.updatedAt,
  };
}

// ---------------- rejectedBy helpers (port of Req.java) ----------------
function hasRejected(req, captainNumber) {
  if (!req.rejectedBy) return false;
  return req.rejectedBy
    .split(',')
    .some((p) => p.trim() === String(captainNumber));
}

function markRejected(req, captainNumber) {
  if (hasRejected(req, captainNumber)) return;
  req.rejectedBy = req.rejectedBy
    ? req.rejectedBy + ',' + captainNumber
    : String(captainNumber);
}

// ---------------- captain numbering (port of Store.nextCaptainNumber) ----------------
// Smallest positive integer not used by any captain that still exists
// (number > 0). A deleted captain's number is freed and reused.
function nextCaptainNumber(captains) {
  const used = new Set();
  for (const c of captains) if (c.number > 0) used.add(c.number);
  let n = 1;
  while (used.has(n)) n++;
  return n;
}

// ---------------- dedupe (port of Store.dedupeByPhone) ----------------
// One phone = one record. Keep approved > pending > rejected, then
// newest; merge ratings, newest ID photo, newest GPS, and a suspension
// survives the merge whichever record is kept.
function statusRank(status) {
  if (status === 'approved') return 3;
  if (status === 'pending') return 2;
  return 1; // rejected
}

function dedupeCaptains(raw) {
  const kept = [];
  const byPhone = new Map();
  for (const c0 of raw) {
    const c = normalizeCaptain(c0);
    const key = normalizePhone(c.phone);
    if (!key) {
      kept.push(c);
      continue;
    }
    const old = byPhone.get(key);
    if (!old) {
      byPhone.set(key, c);
      kept.push(c);
      continue;
    }
    let keep = old;
    let drop = c;
    const oldRank = statusRank(old.status);
    const newRank = statusRank(c.status);
    if (newRank > oldRank || (newRank === oldRank && c.createdAt > old.createdAt)) {
      keep = c;
      drop = old;
    }
    keep.ratingSum += drop.ratingSum;
    keep.ratingCount += drop.ratingCount;
    if (drop.createdAt > keep.createdAt && drop.idPhotoUri) {
      keep.idPhotoUri = drop.idPhotoUri;
    }
    // v2.4: the face photo merges the same way — the newer
    // record's clear face photo wins the merge.
    if (drop.createdAt > keep.createdAt && drop.facePhotoUri) {
      keep.facePhotoUri = drop.facePhotoUri;
    }
    // v2.5.5: the PROFILE photo merges the same way — the newer
    // record's profile photo wins the merge (a separate photo
    // from the verification photo above).
    if (drop.createdAt > keep.createdAt && drop.profilePhotoUri) {
      keep.profilePhotoUri = drop.profilePhotoUri;
    }
    if (drop.locUpdatedAt > keep.locUpdatedAt && hasLocation(drop.lat, drop.lng)) {
      keep.lat = drop.lat;
      keep.lng = drop.lng;
      keep.locUpdatedAt = drop.locUpdatedAt;
    }
    if (keep.number === 0 && drop.number > 0) {
      keep.number = drop.number;
      keep.status = 'approved';
    }
    // v2.1: rules acceptance survives the merge — if either record
    // accepted, the kept one is accepted; latest time wins.
    if (drop.acceptedRules) {
      keep.acceptedRules = true;
      if (drop.rulesAcceptedAt > keep.rulesAcceptedAt) {
        keep.rulesAcceptedAt = drop.rulesAcceptedAt;
      }
    }
    if (drop.suspended) {
      keep.suspended = true;
      keep.available = false;
    }
    // v2.3: the later trial/subscription deadline wins the merge, so a
    // re-registration never shortens a captain's trial or subscription.
    if (drop.trialEndsAt > keep.trialEndsAt) keep.trialEndsAt = drop.trialEndsAt;
    if (drop.subscribedUntil > keep.subscribedUntil) {
      keep.subscribedUntil = drop.subscribedUntil;
    }
    byPhone.set(key, keep);
    for (let i = 0; i < kept.length; i++) {
      if (kept[i] === drop) kept[i] = keep;
    }
  }
  return kept;
}

// ---------------- queue (port of LocalBackend.assignNext / tick) ----------------
function captainBusy(requests, number, exceptId) {
  for (const o of requests) {
    if (o.id === exceptId) continue;
    if (
      o.assignedCaptain === number &&
      (o.status === 'offered' || o.status === 'countered' || o.status === 'accepted')
    ) {
      return true;
    }
  }
  return false;
}

// Distance decides ONLY when the request has GPS and BOTH captains have
// GPS; otherwise number order wins (a captain without GPS is never
// pushed behind a higher-numbered captain just for lacking GPS).
function comesBefore(a, b, req) {
  const reqGps = hasLocation(req.pickupLat, req.pickupLng);
  if (reqGps && hasLocation(a.lat, a.lng) && hasLocation(b.lat, b.lng)) {
    const da = distanceKm(req.pickupLat, req.pickupLng, a.lat, a.lng);
    const db = distanceKm(req.pickupLat, req.pickupLng, b.lat, b.lng);
    if (Math.abs(da - db) > 0.001) return da < db;
  }
  return a.number < b.number;
}

// ---------------- eligible captains (the assignNext filter) ----------------
// The ONE filter for "which captains can take this request": approved
// + available + not suspended + subscription not expired + has not
// rejected this request + not busy with another live request.
// assignNext uses it, and the v2.5.5 surcharge gate uses it for its
// non-empty check (zero eligible -> never) — the NEARNESS check is
// hasNearCaptain, which deliberately ignores rejection/busyness, so
// the two filters can never be confused with each other.
function eligibleCaptains(state, req, now) {
  return (state.captains || []).filter((c) => {
    if (c.status !== 'approved') return false; // pending/rejected never get requests
    if (c.suspended) return false;
    if (!c.available) return false;
    // v2.3: an expired captain (trial over AND not subscribed) gets no
    // offers until the admin renews him (setSubscription).
    if (subscriptionStatus(c, now) === 'expired') return false;
    if (hasRejected(req, c.number)) return false;
    if (captainBusy(state.requests, c.number, req.id)) return false;
    return true;
  });
}

/**
 * v2.5.5 surcharge — "a near captain exists" (Adam's correction
 * 2026-11-29 17:25, FINAL): approved + available ("أنا متاح" ON)
 * + not suspended + subscription not expired + GPS within NEAR_KM
 * (3 km) of the pickup. REJECTION OR BUSYNESS DOES NOT CANCEL
 * HIS EXISTENCE — a near captain who refused the request is
 * normal, no surcharge ("لو في والكابتن بترفض عادي"). So this
 * check deliberately does NOT look at rejectedBy or captainBusy —
 * it is NOT the assignNext filter (see eligibleCaptains below,
 * which IS, and which gates the offer separately per 17:23).
 */
function hasNearCaptain(state, req, now) {
  if (!hasLocation(req.pickupLat, req.pickupLng)) return false;
  for (const c of state.captains || []) {
    if (c.status !== 'approved') continue;
    if (c.suspended) continue;
    if (!c.available) continue;
    if (subscriptionStatus(c, now) === 'expired') continue;
    if (!hasLocation(c.lat, c.lng)) continue; // no GPS -> cannot be near
    if (distanceKm(req.pickupLat, req.pickupLng, c.lat, c.lng) <= NEAR_KM) return true;
  }
  return false;
}

/**
 * v2.5.5 surcharge gate (Adam's corrections 2026-11-29 17:23 +
 * 17:25, FINAL): the return fee is offered ONLY after 5
 * CONTINUOUS minutes with no near captain (noNearSince, stamped
 * by tick() when none is near, reset to 0 whenever one exists).
 * Two extra conditions from 17:23: the request has GPS, AND the
 * offer-eligible list (assignNext filter) is non-empty — zero
 * eligible captains -> NEVER (the request just keeps waiting:
 * "بندور على كابتن متاح…"). A request without GPS -> never
 * (nearness cannot be measured).
 */
function shouldOfferSurcharge(state, req, now) {
  if (req.status !== 'waiting' && req.status !== 'offered') return false;
  if (req.surchargeOffered === true || req.surchargeDeclined === true) return false;
  if (int(req.surcharge, 0) > 0) return false; // already applied
  if (!hasLocation(req.pickupLat, req.pickupLng)) return false;
  if (eligibleCaptains(state, req, now).length === 0) return false; // no captains at all -> never
  if (int(req.noNearSince, 0) === 0) return false; // a near captain exists (or just existed)
  return now - int(req.noNearSince, 0) >= SURCHARGE_WAIT_MS;
}

function assignNext(state, req, now) {
  const eligible = eligibleCaptains(state, req, now);
  eligible.sort((a, b) => {
    if (comesBefore(a, b, req)) return -1;
    if (comesBefore(b, a, req)) return 1;
    return 0;
  });
  if (eligible.length > 0) {
    req.assignedCaptain = eligible[0].number;
    req.assignedAt = now;
    req.retryAt = 0; // a live offer needs no retry
    req.status = 'offered';
    return req;
  }
  // Queue exhausted — NOT dead: schedule the next round. tick()
  // re-offers it after RETRY_DELAY_MS (rejected list cleared).
  req.assignedCaptain = 0;
  req.assignedAt = 0;
  req.retryAt = now + RETRY_DELAY_MS;
  req.status = 'waiting';
  return req;
}

function tick(state, now) {
  // v2.5.5: keep the earnings log bounded (60 days) and backfill
  // entries for trips already 'done' in the state.
  syncEarnings(state, now);
  // v2.3 cutover migration (one-time, persisted by withState because
  // tick mutates the state): a captain approved BEFORE v2.3 has both
  // subscription fields 0 and would read "expired" — start his 7-day
  // trial NOW, at cutover, instead of locking him out until the admin
  // renews him. Once set, trialEndsAt is non-zero and never re-applied.
  for (const c of state.captains) {
    if (
      c.status === 'approved' &&
      int(c.trialEndsAt, 0) === 0 &&
      int(c.subscribedUntil, 0) === 0
    ) {
      c.trialEndsAt = now + TRIAL_MS;
    }
  }
  for (const r of state.requests) {
    if (r.status === 'offered') {
      if (r.assignedAt === 0) continue;
      if (now - r.assignedAt > OFFER_TIMEOUT_MS) {
        // 30s with no answer: move to the next captain.
        if (r.assignedCaptain !== 0) markRejected(r, r.assignedCaptain);
        assignNext(state, r, now);
      }
    } else if (r.status === 'waiting') {
      // Next round — the queue was exhausted, but the customer has
      // not cancelled: offer again from the top (rejected list
      // cleared). Also picks up a captain approved AFTER the request
      // was created.
      if (r.retryAt > 0 && now >= r.retryAt) {
        r.rejectedBy = '';
        r.retryAt = 0;
        assignNext(state, r, now);
      }
    }
    // v2.4 chat retention (Adam 2026-11-29 13:36): a finished trip
    // (done or cancelled) keeps its chat for 15 minutes, then the
    // messages are wiped — no copy survives in the state. A finished
    // request without endedAt (legacy / set by an old client) gets
    // stamped now, so its 15 minutes start at first sight, not at
    // some unknown past time. Live requests are never touched.
    if (r.status === 'done' || r.status === 'cancelled') {
      if (int(r.endedAt, 0) === 0) {
        r.endedAt = now;
      } else if (now > int(r.endedAt, 0) + CHAT_RETENTION_MS) {
        r.messages = [];
      }
      r.noNearSince = 0; // the 5-minute clock only runs while unaccepted
    } else if (r.status === 'waiting' || r.status === 'offered') {
      // v2.5.5 return-fee surcharge (Adam 2026-11-29 17:15, gate
      // corrected 17:23 + 17:25 FINAL): track CONTINUOUS absence
      // of a near captain — noNearSince is stamped the first tick
      // no near captain exists and reset to 0 whenever one exists
      // (a near captain who rejected is still "near" — his
      // refusal is normal and does NOT start the clock). A request
      // WITHOUT GPS never starts the clock either (nearness cannot
      // be measured at all). The offer appears only after 5
      // continuous minutes with no near captain AND at least one
      // offer-eligible captain (zero eligible -> never). The price
      // is NOT changed here — the customer decides (accept /
      // negotiate / wait).
      if (!hasLocation(r.pickupLat, r.pickupLng)) {
        r.noNearSince = 0;
      } else if (hasNearCaptain(state, r, now)) {
        r.noNearSince = 0;
      } else if (int(r.noNearSince, 0) === 0) {
        r.noNearSince = now;
      }
      if (shouldOfferSurcharge(state, r, now)) {
        r.surchargeOffered = true;
        r.surchargeAt = now;
      }
    } else {
      r.noNearSince = 0; // countered / accepted: the clock does not run
    }
  }
}

module.exports = {
  DEFAULT_ADMIN_HASH,
  OFFER_TIMEOUT_MS,
  RETRY_DELAY_MS,
  TRIAL_MS,
  DEFAULT_ZONES,
  DEFAULT_SUBSCRIPTION_PRICE,
  STATE_KEY,
  LOCK_KEY,
  PHOTO_KEY_PREFIX,
  FACE_KEY_PREFIX,
  CUST_FACE_KEY_PREFIX,
  CAP_PROFILE_KEY_PREFIX,
  PHOTO_MAX_BYTES,
  PHOTO_TTL_SEC,
  EARNINGS_RETENTION_MS,
  SURCHARGE_WAIT_MS,
  RETURN_FEE,
  NEAR_KM,
  REQ_STATUSES,
  CHAT_MAX_LEN,
  CHAT_MAX_COUNT,
  CHAT_RETENTION_MS,
  CHAT_SENDERS,
  CAPTAIN_STATUSES,
  COMPLAINT_STATUSES,
  PAYMENTS,
  hasLocation,
  distanceKm,
  normalizePhone,
  normalizeZoneName,
  normalizeZone,
  subscriptionStatus,
  trialDaysLeft,
  emptyState,
  normalizeCaptain,
  normalizeCustomer,
  dedupeCustomers,
  publicCustomer,
  findCustomerByPhone,
  upsertCustomer,
  normalizeChatMessage,
  normalizeReq,
  normalizeComplaint,
  normalizeEarning,
  recordEarning,
  pruneEarnings,
  syncEarnings,
  normalizeState,
  publicCaptain,
  publicState,
  hasRejected,
  markRejected,
  appendChatMessage,
  eligibleCaptains,
  hasNearCaptain,
  shouldOfferSurcharge,
  nextCaptainNumber,
  statusRank,
  dedupeCaptains,
  captainBusy,
  comesBefore,
  assignNext,
  tick,
};
