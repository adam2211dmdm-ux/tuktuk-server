// api/idphoto.js — captain ID photos + face photos + CUSTOMER
// face photos + captain PROFILE photos, stored separately from
// the state.
//
// POST /api/idphoto (ENVELOPED {captainId, data, kind?}) — data =
// base64 JPEG, decoded size <= 250KB (the client downscales to
// 800px q60 first). kind "face" stores under tuktuk:v1:face:
// <captainId>; kind "id" or missing stores under tuktuk:v1:photo:
// <captainId>; kind "customer" stores the CUSTOMER's clear face
// photo under tuktuk:v1:custface:<normalisedPhone> (customers have
// no captain id — the phone IS the key). kind "capprofile"
// (v2.5.5) stores the captain's PROFILE photo under
// tuktuk:v1:capprofile:<captainId> — a SEPARATE photo from the
// verification (face) photo: optional, managed from "ملفي", the
// ONLY captain photo the customer ever sees. TTL 30 days. The
// photos live in separate keys so one can never overwrite another.
// For kind "customer" the id may be sent as `customerPhone`
// instead of `captainId` (same value, clearer name).
// v2.5.1: POST {kind:"customer", customerPhone, delete:true}
// DELETES the customer's photo (Redis DEL on the custface key) —
// the customer removes his profile photo from "ملفي". v2.5.5
// (Adam 2026-11-29 17:08 — "دي حاجه ودي حاجه"): POST
// {kind:"capprofile", captainId, delete:true} DELETES the
// captain's PROFILE photo (from his "ملفي") — deleting it never
// touches availability or approval. The VERIFICATION photo
// (kind "face") is NEVER deletable anymore — like the ID photo
// ("id"), it is a verification record (only deleting the captain
// removes it): delete returns 400 {error:"invalid_kind"}.
// Delete is allowed ONLY for kind "customer" and "capprofile".
// Idempotent: deleting a missing photo still returns ok
// (deleted: 0).
// -> ENVELOPED {ok:true, deleted:0|1}
//   400 {error:"invalid_kind"} when delete is asked for kind "id"
//   or "face" or any other kind.
// -> ENVELOPED {ok:true}
//   400 {error:"photo_too_large"} / {error:"invalid_photo"} /
//   {error:"invalid_kind"}
// GET /api/idphoto?id=<captainId>&kind=<id|face|capprofile|customer>&adminHash=<hex>
// -> ENVELOPED {ok:true, data}
//   adminHash is REQUIRED and must match state.adminHash, else 401.
//   404 {error:"not_found"} when no photo is stored for that
//   captain+kind. The data is returned as base64 (same form the
//   client uploaded).
//
// v2.3: request AND response are ENVELOPES {"data","sig"} (see
// lib/crypto.js). The GET query params (id + adminHash) stay plain —
// only the body is enveloped. Envelope failures are PLAIN:
//   * env vars missing -> 503 {"ok":false,"error":"encryption_not_configured"}
//   * POST body not an envelope / plaintext not JSON -> 400 {"error":"bad_envelope"}
//   * HMAC mismatch -> 401 {"error":"bad_signature"}
// Business results (including 401 unauthorized / 404 not_found) are
// ENVELOPED with the HTTP status preserved; 405 / 500 stay plain.

const { redis } = require('../lib/redis');
const logic = require('../lib/logic');
const crypto = require('../lib/crypto');
const { loadState } = require('../lib/state');
const { json, sendEnvelope, readEnvelopeBody } = require('../lib/util');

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

// v2.4: which Redis key a photo goes under. "face" -> the
// face-photo key; "id" / missing / anything else -> the ID-photo
// key. v2.5: "customer" -> the customer face-photo key, keyed by
// the NORMALISED phone. v2.5.5: "capprofile" -> the captain
// PROFILE-photo key (a separate photo from the verification
// photo). Returns null for an unknown kind.
function photoKey(id, kind) {
  if (kind === undefined || kind === null || kind === '' || kind === 'id') {
    return logic.PHOTO_KEY_PREFIX + id;
  }
  if (kind === 'face') return logic.FACE_KEY_PREFIX + id;
  if (kind === 'customer') return logic.CUST_FACE_KEY_PREFIX + logic.normalizePhone(id);
  if (kind === 'capprofile') return logic.CAP_PROFILE_KEY_PREFIX + id;
  return null;
}

// Maps an envelope-decrypt throw to its plain HTTP error response.
function envelopeError(res, e) {
  if (e && e.message === 'bad_signature') return json(res, 401, { error: 'bad_signature' });
  if (e && e.message === 'encryption_not_configured') {
    return json(res, 503, { ok: false, error: 'encryption_not_configured' });
  }
  return json(res, 400, { error: 'bad_envelope' });
}

module.exports = async (req, res) => {
  if (req.method !== 'POST' && req.method !== 'GET') {
    return json(res, 405, { error: 'method_not_allowed' });
  }
  if (!crypto.isConfigured()) {
    return json(res, 503, { ok: false, error: 'encryption_not_configured' });
  }

  if (req.method === 'POST') {
    let plaintext;
    try {
      plaintext = readEnvelopeBody(req);
    } catch (e) {
      return envelopeError(res, e);
    }
    let body;
    try {
      body = JSON.parse(plaintext);
    } catch {
      return json(res, 400, { error: 'bad_envelope' });
    }
    const captainId =
      typeof body.captainId === 'string' && body.captainId
        ? body.captainId
        : typeof body.customerPhone === 'string'
          ? body.customerPhone
          : '';
    if (!captainId) return sendEnvelope(res, 400, { error: 'invalid_captain_id' });
    const key = photoKey(captainId, body.kind);
    if (!key) return sendEnvelope(res, 400, { error: 'invalid_kind' });
    // v2.5.5: delete a CUSTOMER's photo (from "ملفي") or a
    // CAPTAIN's PROFILE photo (from his "ملفي"). The ID photo
    // ("id") AND the VERIFICATION photo ("face") are
    // verification records and are NEVER deletable through this
    // endpoint (only deleting the captain removes them).
    // Deleting a profile photo never touches availability or
    // approval. Idempotent: deleting a missing photo still
    // returns ok (deleted: 0).
    if (body.delete === true) {
      if (body.kind !== 'customer' && body.kind !== 'capprofile') {
        return sendEnvelope(res, 400, { error: 'invalid_kind' });
      }
      try {
        const deleted = await redis.del(key);
        return sendEnvelope(res, 200, { ok: true, deleted: deleted ? 1 : 0 });
      } catch (e) {
        console.error('[tuktuk-server] /api/idphoto DELETE error:', e);
        return json(res, 500, { error: 'server_error' });
      }
    }
    const decoded = decodePhoto(body.data);
    if (decoded.error) return sendEnvelope(res, 400, { error: decoded.error });
    try {
      await redis.set(
        key,
        decoded.buf.toString('base64'),
        { ex: logic.PHOTO_TTL_SEC }
      );
      return sendEnvelope(res, 200, { ok: true });
    } catch (e) {
      console.error('[tuktuk-server] /api/idphoto POST error:', e);
      return json(res, 500, { error: 'server_error' });
    }
  }

  // GET — query params stay plain (id + kind + adminHash), body is enveloped.
  const q = req.query || {};
  const captainId =
    typeof q.id === 'string' && q.id
      ? q.id
      : typeof q.customerPhone === 'string'
        ? q.customerPhone
        : '';
  const adminHash = typeof q.adminHash === 'string' ? q.adminHash : '';
  const kind = typeof q.kind === 'string' ? q.kind : '';
  try {
    const state = await loadState();
    if (
      !adminHash ||
      adminHash.trim().toLowerCase() !== state.adminHash.toLowerCase()
    ) {
      return sendEnvelope(res, 401, { error: 'unauthorized' });
    }
    if (!captainId) return sendEnvelope(res, 400, { error: 'invalid_captain_id' });
    const key = photoKey(captainId, kind);
    if (!key) return sendEnvelope(res, 400, { error: 'invalid_kind' });
    const data = await redis.get(key);
    if (!data) return sendEnvelope(res, 404, { error: 'not_found' });
    return sendEnvelope(res, 200, { ok: true, data });
  } catch (e) {
    console.error('[tuktuk-server] /api/idphoto GET error:', e);
    return json(res, 500, { error: 'server_error' });
  }
};
