// api/state.js — GET /api/state -> {ok:true, state, serverTime}
// Runs tick() first (lazy tick), so an offer that timed out or a
// retry round that came due is already advanced in the response.
// In the state, every captain's idPhotoUri is "" — ID photos are
// fetched separately via GET /api/idphoto (admin only).

const logic = require('../lib/logic');
const { withState } = require('../lib/state');
const { json } = require('../lib/util');

module.exports = async (req, res) => {
  if (req.method !== 'GET') return json(res, 405, { error: 'method_not_allowed' });
  try {
    const state = await withState((state, now) => {
      logic.tick(state, now);
      return logic.publicState(state);
    });
    return json(res, 200, { ok: true, state, serverTime: Date.now() });
  } catch (e) {
    if (e && e.message === 'lock_busy') return json(res, 429, { error: 'busy_retry' });
    console.error('[tuktuk-server] /api/state error:', e);
    return json(res, 500, { error: 'server_error' });
  }
};
