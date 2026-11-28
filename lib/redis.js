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
async function upstashCmd(args) {
  const res = await fetch(UPSTASH_URL, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + UPSTASH_TOKEN,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(args),
  });
  const data = await res.json();
  if (data && data.error) throw new Error('upstash: ' + data.error);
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
}

// Singleton: every handler shares one store (and, in fallback mode, one Map).
const redis = new Store();

module.exports = { redis, Store };
