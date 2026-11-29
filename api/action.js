// api/action.js — POST /api/action (ENVELOPED) -> ENVELOPED {ok:true, ...}
// Every action runs tick() first, inside the same write lock as the
// action itself, so the queue is always up to date when it mutates.
//
// v2.3: BOTH the request body and the response are ENVELOPES
// {"data","sig"} (see lib/crypto.js) — a v2.2.1 client sending plain
// JSON gets 400 bad_envelope (clean cutover, no backwards compat).
// Envelope failures are PLAIN (unenveloped) so the client can read
// them without decrypting:
//   * env vars missing -> 503 {"ok":false,"error":"encryption_not_configured"}
//   * body not an envelope / plaintext not JSON -> 400 {"error":"bad_envelope"}
//   * HMAC mismatch -> 401 {"error":"bad_signature"}
// Dispatch results (including admin 401s, 404s and business-rule
// 200 {ok:false, reason}) are ENVELOPED, with the HTTP status preserved.
// Infrastructure failures stay plain: 405, 429 busy_retry, 500.
//
// Errors: {error:"..."} with HTTP 400/401/404/405/429/500.
// Business-rule failures for rate/cancel return HTTP 200 with
// {ok:false, reason:"..."} (the client shows a message, no error).
// Admin actions check adminHash (SHA-256 hex of the password, never
// plaintext) against state.adminHash; a mismatch is HTTP 401.
//
// NOTE on assignNext: the ACTION clears rejectedBy and starts a fresh
// round (this is the customer's manual "re-offer now" button). The
// internal assignNext used by tick()/create does NOT clear rejectedBy.

const { redis } = require('../lib/redis');
const logic = require('../lib/logic');
const crypto = require('../lib/crypto');
const { withState } = require('../lib/state');
const { json, sendEnvelope, readEnvelopeBody } = require('../lib/util');

function isAdmin(state, hash) {
  return (
    typeof hash === 'string' &&
    hash.trim().toLowerCase() === state.adminHash.toLowerCase()
  );
}

function findReq(state, id) {
  return state.requests.find((r) => r.id === id);
}
function findCaptainById(state, id) {
  return state.captains.find((c) => c.id === id);
}
function findCaptainByNumber(state, number) {
  return state.captains.find((c) => c.number === number);
}

// Zone helpers (v2.3): matching is by normalised name (see
// logic.normalizeZoneName — hamza/teh-marbuta/alef-insensitive).
function findZoneIndex(state, name) {
  const want = logic.normalizeZoneName(name);
  if (!want) return -1;
  return state.zones.findIndex((z) => logic.normalizeZoneName(z.name) === want);
}

function validZonePrice(v) {
  const price = Number(v);
  return Number.isInteger(price) && price > 0 ? price : null;
}

// Returns {status, body}. Runs inside withState (tick already ran).
async function dispatch(state, body, now) {
  const action = body.action;

  switch (action) {
    case 'create': {
      const req = logic.normalizeReq(body.req || {});
      if (!req.id) return { status: 400, body: { error: 'invalid_req' } };
      if (body.req && body.req.payment !== undefined && !logic.PAYMENTS.includes(body.req.payment)) {
        return { status: 400, body: { error: 'invalid_payment' } };
      }
      const existing = findReq(state, req.id);
      if (existing) return { status: 200, body: { ok: true, req: existing } }; // idempotent
      if (!req.createdAt) req.createdAt = now;
      state.requests.push(req);
      // v2.5: every requesting customer gets a record (stub when the
      // customer never sent registerCustomer — e.g. an old client) so
      // the captain can see his photo + rating on the offer card and
      // the admin sees him in the customers list. Ratings are never
      // touched here; the name only fills an empty one.
      logic.upsertCustomer(state, req.customerPhone, req.customerName);
      logic.assignNext(state, req, now);
      return { status: 200, body: { ok: true, req } };
    }

    case 'save': {
      const req = logic.normalizeReq(body.req || {});
      if (!req.id) return { status: 400, body: { error: 'invalid_req' } };
      const i = state.requests.findIndex((r) => r.id === req.id);
      const old = i >= 0 ? state.requests[i] : null;
      // v2.4 chat retention: the trip ends here (done/cancelled) —
      // stamp endedAt once (kept if it was already set, so a
      // re-save never restarts the 15 minutes). A live status
      // clears it (a request cannot go back from done, but an old
      // client re-saving must not leave a stale end time).
      if (req.status === 'done' || req.status === 'cancelled') {
        if (!req.endedAt) req.endedAt = old && old.endedAt ? old.endedAt : now;
      } else {
        req.endedAt = 0;
      }
      if (i >= 0) state.requests[i] = req;
      else state.requests.push(req);
      // v2.5.5 (Adam 2026-11-29 17:15): a completed trip records
      // one earnings entry (captain + agreed fare + completion
      // time) — idempotent by requestId, so a re-save of the same
      // done trip never double-counts it. Cancelled trips are
      // never recorded (recordEarning only takes 'done').
      if (req.status === 'done') logic.recordEarning(state, req, now);
      return { status: 200, body: { ok: true, req } };
    }

    case 'assignNext': {
      const req = findReq(state, body.id);
      if (!req) return { status: 404, body: { error: 'not_found' } };
      if (req.status !== 'waiting' && req.status !== 'offered') {
        return { status: 400, body: { error: 'not_offerable' } };
      }
      req.rejectedBy = '';
      req.retryAt = 0;
      logic.assignNext(state, req, now);
      return { status: 200, body: { ok: true, req } };
    }

    // ---- v2.5.5: return-fee surcharge (Adam 2026-11-29 17:15) ----
    // { action:'acceptSurcharge', requestId, surcharge? }
    // The customer accepts the offered return fee — the suggested
    // RETURN_FEE (20) or a NEGOTIATED return amount he typed (the
    // 20 is a proposal, not imposed). Sets surcharge, price =
    // basePrice + surcharge, clears the decliners list and
    // re-offers IMMEDIATELY (the far captains who passed on the
    // old price see the new one). Only on a live waiting/offered
    // request that was actually offered the fee.
    case 'acceptSurcharge': {
      const req = findReq(state, body.requestId);
      if (!req) return { status: 404, body: { error: 'not_found' } };
      if (req.status !== 'waiting' && req.status !== 'offered') {
        return { status: 400, body: { error: 'not_offerable' } };
      }
      if (!req.surchargeOffered) {
        return { status: 200, body: { ok: false, reason: 'not_offered' } };
      }
      let amount;
      if (body.surcharge === undefined || body.surcharge === null || body.surcharge === '') {
        amount = logic.RETURN_FEE;
      } else {
        amount = Number(body.surcharge);
        if (!Number.isInteger(amount) || amount <= 0) {
          return { status: 200, body: { ok: false, reason: 'invalid_surcharge' } };
        }
      }
      if (!req.basePrice) req.basePrice = req.price;
      req.surcharge = amount;
      req.price = req.basePrice + amount;
      req.surchargeOffered = false;
      req.rejectedBy = '';
      req.retryAt = 0;
      logic.assignNext(state, req, now);
      return { status: 200, body: { ok: true, req } };
    }

    // ---- v2.5.5: decline the return fee ("لأ، استنى كده") ----
    // The request keeps waiting at the ORIGINAL price and the
    // offer never appears again for this request (surchargeDeclined
    // blocks tick() from re-offering it).
    case 'declineSurcharge': {
      const req = findReq(state, body.requestId);
      if (!req) return { status: 404, body: { error: 'not_found' } };
      if (req.status !== 'waiting' && req.status !== 'offered') {
        return { status: 400, body: { error: 'not_offerable' } };
      }
      req.surchargeOffered = false;
      req.surchargeDeclined = true;
      return { status: 200, body: { ok: true, req } };
    }

    case 'rate': {
      const req = findReq(state, body.requestId);
      if (!req) return { status: 404, body: { error: 'not_found' } };
      const stars = Number(body.stars);
      if (!Number.isInteger(stars) || stars < 1 || stars > 5) {
        return { status: 200, body: { ok: false, reason: 'invalid_stars' } };
      }
      if (req.status !== 'done') return { status: 200, body: { ok: false, reason: 'not_done' } };
      if (req.rating !== 0) return { status: 200, body: { ok: false, reason: 'already_rated' } };
      if (req.assignedCaptain <= 0) {
        return { status: 200, body: { ok: false, reason: 'no_captain' } };
      }
      req.rating = stars;
      req.ratingComment = typeof body.comment === 'string' ? body.comment : '';
      const cap = findCaptainByNumber(state, req.assignedCaptain);
      if (cap) {
        cap.ratingSum += stars;
        cap.ratingCount += 1;
      }
      return { status: 200, body: { ok: true, req } };
    }

    // ---- v2.5: the captain rates the CUSTOMER (Adam 2026-11-29
    // 13:51) — mirrors 'rate' exactly, but on the other side: 1-5
    // stars + optional comment after a finished trip, one rating
    // per trip (a second rating is refused with already_rated).
    // The customer's average shows on his profile, on the request
    // card the captain sees BEFORE accepting, and in the admin panel.
    case 'rateCustomer': {
      const req = findReq(state, body.requestId);
      if (!req) return { status: 404, body: { error: 'not_found' } };
      const stars = Number(body.stars);
      if (!Number.isInteger(stars) || stars < 1 || stars > 5) {
        return { status: 200, body: { ok: false, reason: 'invalid_stars' } };
      }
      if (req.status !== 'done') return { status: 200, body: { ok: false, reason: 'not_done' } };
      if (req.customerRating !== 0) return { status: 200, body: { ok: false, reason: 'already_rated' } };
      if (req.assignedCaptain <= 0) {
        return { status: 200, body: { ok: false, reason: 'no_captain' } };
      }
      req.customerRating = stars;
      req.customerRatingComment = typeof body.comment === 'string' ? body.comment : '';
      const cust = logic.upsertCustomer(state, req.customerPhone, req.customerName);
      if (cust) {
        cust.ratingSum += stars;
        cust.ratingCount += 1;
      }
      return {
        status: 200,
        body: {
          ok: true,
          req,
          customer: cust ? logic.publicCustomer(cust) : null,
        },
      };
    }

    // ---- v2.5: register / update a customer (Adam 2026-11-29
    // 13:51) — the customer uploads a CLEAR personal (face) photo
    // at registration, mandatory like the captain's. One phone =
    // one record: a re-registration merges (ratings kept, newer
    // name wins, photo marker never erased by an empty one). The
    // photo BYTES travel separately via /api/idphoto kind
    // "customer" — facePhotoUri in the record is always "" on the
    // server (publicCustomer strips it, like the captain photos).
    case 'registerCustomer': {
      const c = logic.normalizeCustomer(body.customer || {});
      if (!c.phone) return { status: 400, body: { error: 'invalid_customer' } };
      const kept = logic.upsertCustomer(state, c.phone, c.name);
      if (!kept) return { status: 400, body: { error: 'invalid_customer' } };
      if (c.name && c.name.length > 0) kept.name = c.name;
      return { status: 200, body: { ok: true, customer: logic.publicCustomer(kept) } };
    }

    case 'cancel': {
      const req = findReq(state, body.requestId);
      if (!req) return { status: 404, body: { error: 'not_found' } };
      if (!['waiting', 'offered', 'countered', 'accepted'].includes(req.status)) {
        return { status: 200, body: { ok: false, reason: 'not_cancellable' } };
      }
      req.status = 'cancelled';
      req.cancelledBy = typeof body.by === 'string' ? body.by : '';
      req.cancelReason = typeof body.reason === 'string' ? body.reason : '';
      req.assignedCaptain = 0;
      req.assignedAt = 0;
      req.retryAt = 0; // a cancelled request is never re-offered
      req.endedAt = now; // v2.4 chat retention: the 15 minutes start here
      return { status: 200, body: { ok: true, req } };
    }

    case 'setLocation': {
      const number = Number(body.number);
      const cap = findCaptainByNumber(state, number);
      if (!cap) return { status: 404, body: { error: 'not_found' } };
      cap.lat = Number(body.lat) || 0;
      cap.lng = Number(body.lng) || 0;
      cap.locUpdatedAt = now;
      return { status: 200, body: { ok: true } };
    }

    case 'register': {
      const cap = logic.normalizeCaptain(body.captain || {});
      if (!cap.name || !cap.phone) return { status: 400, body: { error: 'invalid_captain' } };
      if (!cap.createdAt) cap.createdAt = now;
      cap.number = 0; // no number until the admin approves
      cap.status = 'pending';
      const key = logic.normalizePhone(cap.phone);
      const same = key
        ? state.captains.filter((c) => logic.normalizePhone(c.phone) === key)
        : [];
      if (same.length === 0) {
        state.captains.push(cap);
        return { status: 200, body: { ok: true, id: cap.id, captain: logic.publicCaptain(cap) } };
      }
      // Same phone = same captain: merge (approved > pending > rejected,
      // then newest; ratings merged). If an approved record exists it
      // is returned as-is — no new number is ever issued for this phone.
      const merged = logic.dedupeCaptains([...same, cap]);
      const kept = merged[0];
      const sameIds = new Set(same.map((c) => c.id));
      state.captains = state.captains.filter((c) => !sameIds.has(c.id));
      state.captains.push(kept);
      return { status: 200, body: { ok: true, id: kept.id, captain: logic.publicCaptain(kept) } };
    }

    case 'approve': {
      if (!isAdmin(state, body.adminHash)) return { status: 401, body: { error: 'unauthorized' } };
      const cap = findCaptainById(state, body.captainId);
      if (!cap) return { status: 404, body: { error: 'not_found' } };
      if (cap.status !== 'pending') return { status: 400, body: { error: 'not_pending' } };
      // v2.5.4 (FINAL RULE — الكابتن كل حاجة إجباري): approval
      // needs the ID photo AND the face photo together. The
      // photo bytes live in separate Redis keys (the state only
      // carries "" for both), so check the keys directly.
      const [idPhoto, facePhoto] = await Promise.all([
        redis.get(logic.PHOTO_KEY_PREFIX + cap.id),
        redis.get(logic.FACE_KEY_PREFIX + cap.id),
      ]);
      if (!idPhoto || !facePhoto) return { status: 400, body: { error: 'missing_photo' } };
      cap.number = logic.nextCaptainNumber(state.captains);
      cap.status = 'approved';
      cap.available = true;
      // v2.3: the 7-day free trial starts at approval.
      cap.trialEndsAt = now + logic.TRIAL_MS;
      cap.subscribedUntil = 0;
      return { status: 200, body: { ok: true, number: cap.number, trialEndsAt: cap.trialEndsAt } };
    }

    case 'reject': {
      if (!isAdmin(state, body.adminHash)) return { status: 401, body: { error: 'unauthorized' } };
      const cap = findCaptainById(state, body.captainId);
      if (!cap) return { status: 404, body: { error: 'not_found' } };
      if (cap.status !== 'pending') return { status: 400, body: { error: 'not_pending' } };
      cap.status = 'rejected';
      cap.rejectReason = typeof body.reason === 'string' ? body.reason : '';
      cap.available = false;
      return { status: 200, body: { ok: true } };
    }

    case 'delete': {
      if (!isAdmin(state, body.adminHash)) return { status: 401, body: { error: 'unauthorized' } };
      const i = state.captains.findIndex((c) => c.id === body.captainId);
      if (i < 0) return { status: 404, body: { error: 'not_found' } };
      const removed = state.captains[i];
      state.captains.splice(i, 1);
      // The deleted captain's number is freed (nextCaptainNumber
      // reuses the smallest free number). Drop his stored photos
      // too — ID, verification (face) and profile (capprofile).
      await redis.del(logic.PHOTO_KEY_PREFIX + removed.id);
      await redis.del(logic.FACE_KEY_PREFIX + removed.id);
      await redis.del(logic.CAP_PROFILE_KEY_PREFIX + removed.id);
      return { status: 200, body: { ok: true } };
    }

    case 'setAvailable': {
      const number = Number(body.number);
      const cap = findCaptainByNumber(state, number);
      if (!cap) return { status: 404, body: { error: 'not_found' } };
      const want = body.available === true;
      // A suspended captain cannot re-enable himself from his own toggle.
      // v2.5.4 (FINAL RULE — الكابتن كل حاجة إجباري): neither can
      // a captain without a face photo — he adds the photo from
      // "ملفي" first. The photo bytes live in the separate face
      // key (the state only carries ""), so check the key. The
      // 200 {available:false} shape matches the suspended case.
      if (want && !cap.suspended) {
        const facePhoto = await redis.get(logic.FACE_KEY_PREFIX + cap.id);
        if (!facePhoto) {
          cap.available = false;
          return { status: 200, body: { ok: true, available: false } };
        }
      }
      cap.available = cap.suspended && want ? false : want;
      return { status: 200, body: { ok: true, available: cap.available } };
    }

    case 'suspend': {
      if (!isAdmin(state, body.adminHash)) return { status: 401, body: { error: 'unauthorized' } };
      const number = Number(body.number);
      const cap = findCaptainByNumber(state, number);
      if (!cap) return { status: 404, body: { error: 'not_found' } };
      cap.suspended = body.suspended === true;
      if (cap.suspended) cap.available = false;
      return { status: 200, body: { ok: true } };
    }

    case 'complaint': {
      const comp = logic.normalizeComplaint(body.complaint || {});
      if (!comp.id) return { status: 400, body: { error: 'invalid_complaint' } };
      if (!state.complaints.some((c) => c.id === comp.id)) {
        if (!comp.createdAt) comp.createdAt = now;
        state.complaints.push(comp);
      }
      return { status: 200, body: { ok: true } };
    }

    case 'complaintStatus': {
      if (!isAdmin(state, body.adminHash)) return { status: 401, body: { error: 'unauthorized' } };
      const comp = state.complaints.find((c) => c.id === body.id);
      if (!comp) return { status: 404, body: { error: 'not_found' } };
      if (!logic.COMPLAINT_STATUSES.includes(body.status)) {
        return { status: 400, body: { error: 'invalid_status' } };
      }
      comp.status = body.status;
      return { status: 200, body: { ok: true } };
    }

    case 'checkAdmin': {
      return { status: 200, body: { ok: isAdmin(state, body.hash) } };
    }

    case 'changeAdmin': {
      if (!isAdmin(state, body.oldHash)) return { status: 401, body: { error: 'unauthorized' } };
      if (typeof body.newHash !== 'string' || !/^[0-9a-fA-F]{64}$/.test(body.newHash)) {
        return { status: 400, body: { error: 'invalid_hash' } };
      }
      state.adminHash = body.newHash.toLowerCase();
      return { status: 200, body: { ok: true } };
    }

    // ---- v2.3: zones (admin only) ----
    case 'zoneAdd': {
      if (!isAdmin(state, body.adminHash)) return { status: 401, body: { error: 'unauthorized' } };
      const name = typeof body.name === 'string' ? body.name.trim() : '';
      const price = validZonePrice(body.price);
      if (!name || price === null) return { status: 400, body: { error: 'invalid_zone' } };
      if (findZoneIndex(state, name) >= 0) return { status: 400, body: { error: 'zone_exists' } };
      state.zones.push({ name, price });
      return { status: 200, body: { ok: true, zones: state.zones } };
    }

    case 'zoneUpdate': {
      if (!isAdmin(state, body.adminHash)) return { status: 401, body: { error: 'unauthorized' } };
      const price = validZonePrice(body.price);
      if (price === null) return { status: 400, body: { error: 'invalid_zone' } };
      const i = findZoneIndex(state, body.name);
      if (i < 0) return { status: 404, body: { error: 'not_found' } };
      state.zones[i].price = price; // the stored name spelling is kept
      return { status: 200, body: { ok: true, zones: state.zones } };
    }

    case 'zoneDelete': {
      if (!isAdmin(state, body.adminHash)) return { status: 401, body: { error: 'unauthorized' } };
      const i = findZoneIndex(state, body.name);
      if (i < 0) return { status: 404, body: { error: 'not_found' } };
      state.zones.splice(i, 1);
      return { status: 200, body: { ok: true, zones: state.zones } };
    }

    // ---- v2.3: subscription (admin only) ----
    case 'setSubscription': {
      if (!isAdmin(state, body.adminHash)) return { status: 401, body: { error: 'unauthorized' } };
      const cap = findCaptainById(state, body.captainId);
      if (!cap) return { status: 404, body: { error: 'not_found' } };
      const until = Number(body.until);
      if (!Number.isInteger(until) || until < 0) {
        return { status: 400, body: { error: 'invalid_until' } };
      }
      cap.subscribedUntil = until;
      return {
        status: 200,
        body: {
          ok: true,
          captain: logic.publicCaptain(cap),
          status: logic.subscriptionStatus(cap, now),
        },
      };
    }

    case 'setSubscriptionPrice': {
      if (!isAdmin(state, body.adminHash)) return { status: 401, body: { error: 'unauthorized' } };
      const price = Number(body.price);
      if (!Number.isInteger(price) || price < 0) {
        return { status: 400, body: { error: 'invalid_price' } };
      }
      state.subscriptionPrice = price;
      return { status: 200, body: { ok: true, subscriptionPrice: price } };
    }

    // ---- v2.3: arrival ----
    case 'arrived': {
      const req = findReq(state, body.id);
      if (!req) return { status: 404, body: { error: 'not_found' } };
      if (req.status !== 'accepted') return { status: 400, body: { error: 'not_accepted' } };
      req.arrivedAt = now; // server time — the client never sets this itself
      return { status: 200, body: { ok: true, req } };
    }

    // ---- v2.4: trip chat (Adam 2026-11-29 13:32) ----
    // { action:'chat', requestId, from:'customer'|'captain', text }
    // Messages ride inside the request in /api/state, so both phones
    // see them on the next 5s poll. The body travels inside the same
    // AES+HMAC envelope as every other action (the handler unwraps
    // it before dispatch). Unknown request -> 404; bad sender /
    // empty or >200-char text / non-accepted request -> 400.
    case 'chat': {
      const req = findReq(state, body.requestId);
      if (!req) return { status: 404, body: { error: 'not_found' } };
      const res = logic.appendChatMessage(req, body.from, body.text, now);
      if (!res.ok) return { status: 400, body: { error: res.error } };
      return { status: 200, body: { ok: true, req, message: res.message } };
    }

    default:
      return { status: 400, body: { error: 'unknown_action' } };
  }
}

module.exports = async (req, res) => {
  if (req.method !== 'POST') return json(res, 405, { error: 'method_not_allowed' });
  if (!crypto.isConfigured()) {
    return json(res, 503, { ok: false, error: 'encryption_not_configured' });
  }
  let plaintext;
  try {
    plaintext = readEnvelopeBody(req);
  } catch (e) {
    if (e && e.message === 'bad_signature') return json(res, 401, { error: 'bad_signature' });
    if (e && e.message === 'encryption_not_configured') {
      return json(res, 503, { ok: false, error: 'encryption_not_configured' });
    }
    return json(res, 400, { error: 'bad_envelope' });
  }
  let body;
  try {
    body = JSON.parse(plaintext);
  } catch {
    return json(res, 400, { error: 'bad_envelope' });
  }
  if (!body || typeof body !== 'object' || typeof body.action !== 'string' || !body.action) {
    return sendEnvelope(res, 400, { error: 'invalid_action' });
  }
  try {
    const out = await withState(async (state, now) => {
      logic.tick(state, now);
      return dispatch(state, body, now);
    });
    return sendEnvelope(res, out.status || 200, out.body);
  } catch (e) {
    if (e && e.message === 'lock_busy') return json(res, 429, { error: 'busy_retry' });
    console.error('[tuktuk-server] /api/action error:', e);
    return json(res, 500, { error: 'server_error' });
  }
};
