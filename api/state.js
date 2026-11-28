// api/state.js — GET /api/state -> ENVELOPED {ok:true, state, serverTime}
// Runs tick() first (lazy tick), so an offer that timed out or a
// retry round that came due is already advanced in the response.
// In the state, every captain's idPhotoUri is "" — ID photos are
// fetched separately via GET /api/idphoto (admin only).
//
// v2.3: the response is an ENVELOPE {"data","sig"} (see lib/crypto.js),
// NOT plain JSON — a v2.2.1 client sending/reading plain JSON is
// rejected / cannot read it (clean cutover, no backwards compat).
//   * env vars missing -> 503 {"ok":false,"error":"encryption_not_configured"} (plain)
//   * lock busy -> 429 {"error":"busy_retry"} (plain)
//   * server error -> 500 {"error":"server_error"} (plain)
// /api/health stays plain (it must stay readable for health checks).

const logic = require('../lib/logic');
const crypto = require('../lib/crypto');
const { withState } = require('../lib/state');
const { json, sendEnvelope } = require('../lib/util');

module.exports = async (req, res) => {
  if (req.method !== 'GET') return json(res, 405, { error: 'method_not_allowed' });
  if (!crypto.isConfigured()) {
    return json(res, 503, { ok: false, error: 'encryption_not_configured' });
  }
  try {
    const state = await withState((state, now) => {
      logic.tick(state, now);
      return logic.publicState(state);
    });
    return sendEnvelope(res, 200, { ok: true, state, serverTime: Date.now() });
  } catch (e) {
    if (e && e.message === 'lock_busy') return json(res, 429, { error: 'busy_retry' });
    console.error('[tuktuk-server] /api/state error:', e);
    return json(res, 500, { error: 'server_error' });
  }
};
