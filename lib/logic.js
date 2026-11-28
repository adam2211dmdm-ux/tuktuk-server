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

const STATE_KEY = 'tuktuk:v1:state';
const LOCK_KEY = 'tuktuk:v1:lock';
const PHOTO_KEY_PREFIX = 'tuktuk:v1:photo:';
const PHOTO_MAX_BYTES = 250 * 1024; // client downscales to 800px q60 first
const PHOTO_TTL_SEC = 30 * 24 * 3600; // 30 days

const REQ_STATUSES = ['waiting', 'offered', 'countered', 'accepted', 'done', 'cancelled'];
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

// ---------------- state shape ----------------
function emptyState() {
  return { captains: [], requests: [], complaints: [], adminHash: DEFAULT_ADMIN_HASH, updatedAt: 0 };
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
    status,
    assignedCaptain: int(r.assignedCaptain, 0),
    rejectedBy: str(r.rejectedBy),
    createdAt: int(r.createdAt, 0),
    assignedAt: int(r.assignedAt, 0),
    retryAt: int(r.retryAt, 0),
    payment,
    rating: int(r.rating, 0),
    ratingComment: str(r.ratingComment),
    cancelledBy: str(r.cancelledBy),
    cancelReason: str(r.cancelReason),
  };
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

function normalizeState(s) {
  s = s && typeof s === 'object' ? s : {};
  const out = {
    captains: Array.isArray(s.captains) ? s.captains.map(normalizeCaptain) : [],
    requests: Array.isArray(s.requests) ? s.requests.map(normalizeReq) : [],
    complaints: Array.isArray(s.complaints) ? s.complaints.map(normalizeComplaint) : [],
    adminHash:
      typeof s.adminHash === 'string' && /^[0-9a-fA-F]{64}$/.test(s.adminHash)
        ? s.adminHash.toLowerCase()
        : DEFAULT_ADMIN_HASH,
    updatedAt: int(s.updatedAt, 0),
  };
  out.captains = dedupeCaptains(out.captains);
  return out;
}

// Captain as sent to clients: idPhotoUri is ALWAYS "" — photos are
// fetched separately via GET /api/idphoto (admin only).
function publicCaptain(c) {
  const n = normalizeCaptain(c);
  n.idPhotoUri = '';
  return n;
}

function publicState(state) {
  return {
    captains: state.captains.map(publicCaptain),
    requests: state.requests.map(normalizeReq),
    complaints: state.complaints.map(normalizeComplaint),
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

function assignNext(state, req, now) {
  const eligible = state.captains.filter((c) => {
    if (c.status !== 'approved') return false; // pending/rejected never get requests
    if (c.suspended) return false;
    if (!c.available) return false;
    if (hasRejected(req, c.number)) return false;
    if (captainBusy(state.requests, c.number, req.id)) return false;
    return true;
  });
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
  }
}

module.exports = {
  DEFAULT_ADMIN_HASH,
  OFFER_TIMEOUT_MS,
  RETRY_DELAY_MS,
  STATE_KEY,
  LOCK_KEY,
  PHOTO_KEY_PREFIX,
  PHOTO_MAX_BYTES,
  PHOTO_TTL_SEC,
  REQ_STATUSES,
  CAPTAIN_STATUSES,
  COMPLAINT_STATUSES,
  PAYMENTS,
  hasLocation,
  distanceKm,
  normalizePhone,
  emptyState,
  normalizeCaptain,
  normalizeReq,
  normalizeComplaint,
  normalizeState,
  publicCaptain,
  publicState,
  hasRejected,
  markRejected,
  nextCaptainNumber,
  statusRank,
  dedupeCaptains,
  captainBusy,
  comesBefore,
  assignNext,
  tick,
};
