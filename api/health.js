// api/health.js — GET /api/health -> {ok, mode, redis, redisError?, time}
// mode is "memory" when no Upstash env vars are set (dev/test only).
// In Upstash mode the health check actually PINGs Redis (4s timeout):
//   reachable  -> {ok:true, mode:"upstash", redis:"ok"}
//   unreachable -> {ok:false, mode:"upstash_error", redis:"error", redisError:"<code>"}
//   redisError codes (never contain the URL or token):
//     unauthorized       Upstash 401 — the REST token is wrong/revoked
//                        or belongs to another database
//     unreachable        fetch threw — the REST URL is wrong (e.g. the
//                        non-REST rediss:// URL pasted as the REST URL)
//     http_<n>_non_json  the URL answered non-JSON (wrong host)
//     timeout            no answer within 4s
//
// The old version reported mode:"upstash" from env vars alone, which
// hid a dead/wrong token or URL behind a healthy-looking health check
// while every real endpoint 500'd — that is the 2026-11-28 incident
// (GET /api/state and POST /api/action both 500, health "upstash").

const { redis } = require('../lib/redis');
const { json } = require('../lib/util');

module.exports = async (req, res) => {
  if (req.method !== 'GET') return json(res, 405, { error: 'method_not_allowed' });
  if (!redis.isUpstash) {
    return json(res, 200, { ok: true, mode: 'memory', redis: 'ok', time: Date.now() });
  }
  const probe = await redis.ping(4000);
  if (probe.ok) {
    return json(res, 200, { ok: true, mode: 'upstash', redis: 'ok', time: Date.now() });
  }
  return json(res, 200, {
    ok: false,
    mode: 'upstash_error',
    redis: 'error',
    redisError: probe.error || 'error',
    time: Date.now(),
  });
};
