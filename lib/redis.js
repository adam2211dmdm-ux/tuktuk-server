// lib/redis.js — Upstash Redis via its REST API (serverless-safe: plain fetch,
// no persistent connections), with an in-memory fallback for local dev/test.
// Copied approach from the CineReels points-server (same env-var family
// search, same in-memory fallback semantics).
//
// Env vars (read once at module load). The Upstash Vercel integration
// normally injects UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN, but
// the "Custom Prefix" step can rename them. Try the known families in
// order and use the first pair that is fully set.
// (Only the variable NAME is ever logged — never a value.)
const CANDIDATES = [
  ['UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN'],
  ['STORAGE_UPSTASH_REDIS_REST_URL', 'STORAGE_UPSTASH_REDIS_REST_TOKEN'],
  ['KV_REST_API_URL', 'KV_REST_API_TOKEN'],
  ['STORAGE_KV_REST_API_URL', 'STORAGE_KV_REST_API_TOKEN'],
];
let UPSTASH_URL = '';
let UPSTASH_TOKEN = '';
let envFamily = '';
for (const [urlName, tokenName] of CANDIDATES) {
  if (process.env[urlName] && process.env[tokenName]) {
    UPSTASH_URL = process.env[urlName];
    UPSTASH_TOKEN = process.env[tokenName];
    envFamily = urlName;
    break;
  }
}
if (envFamily) console.log('[tuktuk-server] using Upstash env family: ' + envFamily);
const useUpstash = Boolean(UPSTASH_URL && UPSTASH_TOKEN);

if (!useUpstash) {
  console.warn(
    '[tuktuk-server] UPSTASH_REDIS_REST_URL/TOKEN not set — using in-memory store ' +
      '(dev/test only, does NOT persist on Vercel).'
  );
}

// ---------------- in-memory store (dev/test only) ----------------
// key -> { value: string, expiresAt: number|null (epoch ms) }
const mem = new Map();

function memGetEntry(key) {
  const e = mem.get(key);
  if (!e) return null;
  if (e.expiresAt !== null && Date.now() > e.expiresAt) {
    mem.delete(key);
    return null;
  }
  return e;
}

function memSet(key, value, opts) {
  opts = opts || {};
  const existing = memGetEntry(key);
  if (opts.nx && existing) return null;
  let expiresAt = null;
  if (opts.ex) expiresAt = Date.now() + opts.ex * 1000;
  else if (opts.keepttl && existing) expiresAt = existing.expiresAt;
  mem.set(key, { value: String(value), expiresAt });
  return 'OK';
}

// ---------------- Upstash REST ----------------
// Errors talking to Upstash are mapped to short, safe codes — the code
// never contains the URL or the token, only the failure kind.
//   unreachable        fetch threw (bad URL, DNS, no route — e.g. the
//                      non-REST rediss:// URL pasted as the REST URL)
//   timeout            the request was aborted by the ping timeout
//   unauthorized       Upstash answered 401 {"error":"unauthorized"}
//   http_<n>_non_json  Upstash answered non-JSON (wrong URL/host)
//   <upstash error>    whatever {"error": "..."} Upstash itself returned
function redisErrorCode(e) {
  if (!e) return 'error';
  const m = typeof e.message === 'string' ? e.message : '';
  if (m.startsWith('upstash: ')) return m.slice('upstash: '.length).split(' ')[0] || 'error';
  if (e.name === 'AbortError' || m.includes('aborted')) return 'timeout';
  if (e instanceof TypeError) return 'unreachable';
  return 'error';
}

async function upstashCmd(args, signal) {
  let res;
  try {
    res = await fetch(UPSTASH_URL, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + UPSTASH_TOKEN,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(args),
      ...(signal ? { signal } : {}),
    });
  } catch (e) {
    if (e && e.name === 'AbortError') throw new Error('upstash: timeout');
    throw new Error('upstash: unreachable');
  }
  // Read as text first: a wrong URL (e.g. an HTML 404 page) is not
  // JSON, and res.json() on it would throw a bare SyntaxError.
  let text;
  try {
    text = await res.text();
  } catch {
    throw new Error('upstash: unreadable_response');
  }
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error('upstash: http_' + (res.status || 0) + '_non_json');
  }
  if (data && data.error) throw new Error('upstash: ' + String(data.error).slice(0, 120));
  return data ? data.result : null;
}

class Store {
  constructor() {
    this.isUpstash = useUpstash;
  }

  async get(key) {
    if (this.isUpstash) {
      const r = await upstashCmd(['GET', key]);
      return r === null || r === undefined ? null : String(r);
    }
    const e = memGetEntry(key);
    return e ? e.value : null;
  }

  // opts: { ex?: seconds, nx?: bool, keepttl?: bool }
  // Returns 'OK' or null (null = NX condition failed).
  async set(key, value, opts) {
    opts = opts || {};
    if (this.isUpstash) {
      const args = ['SET', key, String(value)];
      if (opts.ex) args.push('EX', String(opts.ex));
      if (opts.nx) args.push('NX');
      if (opts.keepttl) args.push('KEEPTTL');
      const r = await upstashCmd(args);
      return r === null || r === undefined ? null : String(r);
    }
    return memSet(key, value, opts);
  }

  async del(key) {
    if (this.isUpstash) {
      const r = await upstashCmd(['DEL', key]);
      return typeof r === 'number' ? r : parseInt(r, 10) || 0;
    }
    return mem.delete(key) ? 1 : 0;
  }

  // Probe the Upstash connection (PING). Never throws:
  //   {ok:true}  or  {ok:false, error:'<safe-code>'}
  // Used by /api/health so a dead/wrong token or URL shows up there
  // instead of hiding behind a healthy-looking "mode":"upstash".
  async ping(timeoutMs) {
    if (!this.isUpstash) return { ok: true };
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), timeoutMs || 4000);
    try {
      const r = await upstashCmd(['PING'], ctrl.signal);
      return { ok: r === 'PONG' };
    } catch (e) {
      return { ok: false, error: redisErrorCode(e) };
    } finally {
      clearTimeout(t);
    }
  }
}

// Singleton: every handler shares one store (and, in fallback mode, one Map).
const redis = new Store();

module.exports = { redis, Store };
