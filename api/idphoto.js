// api/idphoto.js — captain ID photos, stored separately from the state.
//
// POST /api/idphoto {captainId, data} — data = base64 JPEG, decoded
// size <= 250KB (the client downscales to 800px q60 first). Stored in
// Redis as tuktuk:v1:photo:<captainId>, TTL 30 days. -> {ok:true}
//   400 {error:"photo_too_large"} / {error:"invalid_photo"}
// GET /api/idphoto?id=<captainId>&adminHash=<hex> -> {ok:true, data}
//   adminHash is REQUIRED and must match state.adminHash, else 401.
//   404 {error:"not_found"} when no photo is stored for that captain.
//   The data is returned as base64 (same form the client uploaded).

const { redis } = require('../lib/redis');
const logic = require('../lib/logic');
const { loadState } = require('../lib/state');
const { json, readBody } = require('../lib/util');

function decodePhoto(data) {
  if (typeof data !== 'string' || !data) return { error: 'invalid_photo' };
  let b64 = data.trim();
  // Tolerate a data-URL prefix ("data:image/jpeg;base64,...").
  const comma = b64.indexOf(',');
  if (b64.startsWith('data:') && comma >= 0) b64 = b64.slice(comma + 1);
  if (!/^[A-Za-z0-9+/=_-]+$/.test(b64.replace(/\s/g, ''))) {
    return { error: 'invalid_photo' };
  }
  const buf = Buffer.from(b64.replace(/\s/g, ''), 'base64');
  if (buf.length === 0) return { error: 'invalid_photo' };
  if (buf.length > logic.PHOTO_MAX_BYTES) return { error: 'photo_too_large' };
  // JPEG magic: FF D8 FF.
  if (!(buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff)) {
    return { error: 'invalid_photo' };
  }
  return { buf };
}

module.exports = async (req, res) => {
  if (req.method === 'POST') {
    const body = readBody(req);
    const captainId = typeof body.captainId === 'string' ? body.captainId : '';
    if (!captainId) return json(res, 400, { error: 'invalid_captain_id' });
    const decoded = decodePhoto(body.data);
    if (decoded.error) return json(res, 400, { error: decoded.error });
    try {
      await redis.set(
        logic.PHOTO_KEY_PREFIX + captainId,
        decoded.buf.toString('base64'),
        { ex: logic.PHOTO_TTL_SEC }
      );
      return json(res, 200, { ok: true });
    } catch (e) {
      console.error('[tuktuk-server] /api/idphoto POST error:', e);
      return json(res, 500, { error: 'server_error' });
    }
  }

  if (req.method === 'GET') {
    const q = req.query || {};
    const captainId = typeof q.id === 'string' ? q.id : '';
    const adminHash = typeof q.adminHash === 'string' ? q.adminHash : '';
    try {
      const state = await loadState();
      if (
        !adminHash ||
        adminHash.trim().toLowerCase() !== state.adminHash.toLowerCase()
      ) {
        return json(res, 401, { error: 'unauthorized' });
      }
      if (!captainId) return json(res, 400, { error: 'invalid_captain_id' });
      const data = await redis.get(logic.PHOTO_KEY_PREFIX + captainId);
      if (!data) return json(res, 404, { error: 'not_found' });
      return json(res, 200, { ok: true, data });
    } catch (e) {
      console.error('[tuktuk-server] /api/idphoto GET error:', e);
      return json(res, 500, { error: 'server_error' });
    }
  }

  return json(res, 405, { error: 'method_not_allowed' });
};
