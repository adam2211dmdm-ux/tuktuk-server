// api/health.js — GET /api/health -> {ok:true, mode, time}
// mode is "upstash" when the Upstash env vars are set, else "memory"
// (in-memory fallback: dev/test only, does NOT persist on Vercel).

const { redis } = require('../lib/redis');
const { json } = require('../lib/util');

module.exports = async (req, res) => {
  if (req.method !== 'GET') return json(res, 405, { error: 'method_not_allowed' });
  return json(res, 200, {
    ok: true,
    mode: redis.isUpstash ? 'upstash' : 'memory',
    time: Date.now(),
  });
};
