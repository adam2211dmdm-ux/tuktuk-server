// api/action.js — POST /api/action {action, ...} -> {ok:true, ...}
// Every action runs tick() first, inside the same write lock as the
// action itself, so the queue is always up to date when it mutates.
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
const { withState } = require('../lib/state');
const { json, readBody } = require('../lib/util');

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
      logic.assignNext(state, req, now);
      return { status: 200, body: { ok: true, req } };
    }

    case 'save': {
      const req = logic.normalizeReq(body.req || {});
      if (!req.id) return { status: 400, body: { error: 'invalid_req' } };
      const i = state.requests.findIndex((r) => r.id === req.id);
      if (i >= 0) state.requests[i] = req;
      else state.requests.push(req);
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
      cap.number = logic.nextCaptainNumber(state.captains);
      cap.status = 'approved';
      cap.available = true;
      return { status: 200, body: { ok: true, number: cap.number } };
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
      // reuses the smallest free number). Drop his stored ID photo too.
      await redis.del(logic.PHOTO_KEY_PREFIX + removed.id);
      return { status: 200, body: { ok: true } };
    }

    case 'setAvailable': {
      const number = Number(body.number);
      const cap = findCaptainByNumber(state, number);
      if (!cap) return { status: 404, body: { error: 'not_found' } };
      const want = body.available === true;
      // A suspended captain cannot re-enable himself from his own toggle.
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

    default:
      return { status: 400, body: { error: 'unknown_action' } };
  }
}

module.exports = async (req, res) => {
  if (req.method !== 'POST') return json(res, 405, { error: 'method_not_allowed' });
  const body = readBody(req);
  if (typeof body.action !== 'string' || !body.action) {
    return json(res, 400, { error: 'invalid_action' });
  }
  try {
    const out = await withState(async (state, now) => {
      logic.tick(state, now);
      return dispatch(state, body, now);
    });
    return json(res, out.status || 200, out.body);
  } catch (e) {
    if (e && e.message === 'lock_busy') return json(res, 429, { error: 'busy_retry' });
    console.error('[tuktuk-server] /api/action error:', e);
    return json(res, 500, { error: 'server_error' });
  }
};
