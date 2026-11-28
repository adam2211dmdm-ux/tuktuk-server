// lib/state.js — load/save the single shared state document in Redis,
// with a short NX lock around every read-modify-write.
//
// Redis layout:
//   tuktuk:v1:state  JSON {captains, requests, complaints, adminHash, updatedAt}
//   tuktuk:v1:lock   "1", EX 5 (write lock; retry 3x, always DEL)
//   tuktuk:v1:photo:<captainId>  base64 JPEG (see api/idphoto.js)
//
// One GET per poll = 1 Redis command. Writes are GET state -> mutate ->
// SET state. updatedAt is bumped only when the state actually changed
// (so a poll that only runs a no-op tick does not churn updatedAt).

const { redis } = require('./redis');
const logic = require('./logic');
const { sleep } = require('./util');

async function loadState() {
  const raw = await redis.get(logic.STATE_KEY);
  if (!raw) return logic.emptyState();
  try {
    return logic.normalizeState(JSON.parse(raw));
  } catch {
    return logic.emptyState();
  }
}

async function acquireLock() {
  for (let attempt = 0; attempt < 3; attempt++) {
    const r = await redis.set(logic.LOCK_KEY, '1', { nx: true, ex: 5 });
    if (r === 'OK') return true;
    await sleep(100);
  }
  return false;
}

// fn(state, now) -> result (may be async). The state is saved back
// only if fn changed it. Throws Error('lock_busy') if the lock could
// not be acquired (handlers map that to HTTP 429).
async function withState(fn) {
  const locked = await acquireLock();
  if (!locked) throw new Error('lock_busy');
  try {
    const state = await loadState();
    const before = JSON.stringify(state);
    const result = await fn(state, Date.now());
    const after = JSON.stringify(state);
    if (after !== before) {
      state.updatedAt = Date.now();
      await redis.set(logic.STATE_KEY, JSON.stringify(state));
    }
    return result;
  } finally {
    // Best-effort lock release: a failing DEL must never turn a
    // successful read into a 500 (the lock expires after 5s anyway).
    try {
      await redis.del(logic.LOCK_KEY);
    } catch (e) {
      console.error(
        '[tuktuk-server] lock release failed (ignored):',
        e && e.message ? e.message : e
      );
    }
  }
}

module.exports = { loadState, withState, acquireLock };
