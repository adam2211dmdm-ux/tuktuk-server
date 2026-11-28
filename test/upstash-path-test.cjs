// test/upstash-path-test.cjs — tests for the Upstash REST path in
// lib/redis.js + the Redis-aware /api/health, with global.fetch stubbed.
// Run: node test/upstash-path-test.cjs  (also run by `npm test`)
// Exit code 0 = all passed, 1 = any failure.
//
// Background (2026-11-28 incident): live GET /api/state returned 500
// while /api/health said mode:"upstash". The old health check never
// touched Redis, so a dead/wrong token or URL looked healthy while
// every real endpoint 500'd. These tests pin the fix:
//   (1) an empty Upstash store is NOT an error — GET /api/state
//       returns 200 with an empty state (the "missing key" hypothesis
//       was wrong: loadState already handled a null GET);
//   (2) health reports the real Redis status (upstash_error + a safe
//       error code) when the token/URL is wrong;
//   (3) a failing lock release never turns a good read into a 500.

const path = require('node:path');

// ---- stub fetch BEFORE requiring the server modules ----
// Modes: ok | auth-fail | network-fail | non-json | del-fails | hang
let fetchMode = 'ok';
const store = new Map(); // key -> { value, expiresAt }
function resetStore() {
  store.clear();
}

function memGet(key) {
  const e = store.get(key);
  if (!e) return null;
  if (e.expiresAt !== null && Date.now() > e.expiresAt) {
    store.delete(key);
    return null;
  }
  return e.value;
}

global.fetch = (url, opts) => {
  if (fetchMode === 'hang') {
    return new Promise((resolve, reject) => {
      const signal = opts && opts.signal;
      const onAbort = () => {
        const e = new Error('aborted');
        e.name = 'AbortError';
        reject(e);
      };
      if (signal) {
        if (signal.aborted) return onAbort();
        signal.addEventListener('abort', onAbort);
      }
      // never resolves otherwise — the ping timeout must abort it
    });
  }
  return (async () => {
    if (fetchMode === 'network-fail') throw new TypeError('fetch failed');
    if (fetchMode === 'auth-fail') {
      return {
        status: 401,
        text: async () => '{"error":"unauthorized"}',
        json: async () => ({ error: 'unauthorized' }),
      };
    }
    if (fetchMode === 'non-json') {
      return {
        status: 404,
        text: async () => '<html>not found</html>',
        json: async () => {
          throw new SyntaxError('Unexpected token <');
        },
      };
    }
    const args = JSON.parse(opts.body);
    const [cmd, key, ...rest] = args;
    if (fetchMode === 'del-fails' && cmd === 'DEL') throw new Error('boom-del');
    let result = null;
    if (cmd === 'PING') {
      result = 'PONG';
    } else if (cmd === 'GET') {
      result = memGet(key);
    } else if (cmd === 'SET') {
      const value = rest[0];
      let nx = false;
      let ex = 0;
      for (let i = 1; i < rest.length; i++) {
        if (rest[i] === 'NX') nx = true;
        if (rest[i] === 'EX') ex = Number(rest[i + 1] || 0);
      }
      const existing = memGet(key);
      if (nx && existing !== null) {
        result = null;
      } else {
        store.set(key, {
          value: String(value),
          expiresAt: ex ? Date.now() + ex * 1000 : null,
        });
        result = 'OK';
      }
    } else if (cmd === 'DEL') {
      result = store.delete(key) ? 1 : 0;
    }
    const body = JSON.stringify({ result });
    return { status: 200, text: async () => body, json: async () => ({ result }) };
  })();
};

// Env vars are read once at module load, so set them before requiring.
process.env.UPSTASH_REDIS_REST_URL = 'https://fake-123.upstash.io';
process.env.UPSTASH_REDIS_REST_TOKEN = 'fake-token';
// v2.3: the endpoints are enveloped — set a TEST-ONLY key (0x66…/0x77…,
// NOT the real TUKTUK_ENC_KEY) so this file can encrypt/decrypt.
process.env.TUKTUK_ENC_KEY = '66'.repeat(32);
process.env.TUKTUK_ENC_IV = '77'.repeat(16);

const crypto = require('../lib/crypto');
const { redis } = require('../lib/redis');
const stateHandler = require('../api/state');
const actionHandler = require('../api/action');
const healthHandler = require('../api/health');

let passed = 0;
let failed = 0;
const failures = [];

function check(name, cond, extra) {
  if (cond) {
    passed++;
    console.log('  PASS ' + name);
  } else {
    failed++;
    failures.push(name);
    console.log('  FAIL ' + name + (extra !== undefined ? ' — ' + JSON.stringify(extra) : ''));
  }
}

function mockReq(method, body) {
  return { method, body };
}
function mockRes() {
  const res = {
    statusCode: 0,
    _body: '',
    setHeader() {},
    end(s) {
      res._body = s;
    },
  };
  return res;
}
async function callHandler(handler, method, body) {
  const req = mockReq(method, body);
  const res = mockRes();
  await handler(req, res);
  let data = null;
  try {
    data = JSON.parse(res._body);
  } catch {
    data = null;
  }
  // v2.3: /api/state and /api/action answer with envelopes — decrypt
  // them back to the inner JSON (plain error bodies pass through).
  if (data && typeof data === 'object' && typeof data.data === 'string') {
    try {
      data = JSON.parse(crypto.decryptEnvelope(data));
    } catch {
      // leave the raw envelope in place; the check will fail loudly
    }
  }
  return { status: res.statusCode, data };
}

// POST /api/action with an enveloped body (v2.3).
async function callAction(body) {
  return callHandler(actionHandler, 'POST', crypto.encryptEnvelope(JSON.stringify(body)));
}

async function main() {
  // ---------- (1) ok mode, empty store: the reported incident ----------
  console.log('\n[upstash] empty store via the Upstash path (reported incident)');
  fetchMode = 'ok';
  resetStore();
  let r = await callHandler(stateHandler, 'GET');
  check(
    'GET /api/state on an empty Upstash store -> 200, empty state',
    r.status === 200 &&
      r.data.ok === true &&
      r.data.state.captains.length === 0 &&
      r.data.state.requests.length === 0 &&
      r.data.state.complaints.length === 0,
    r
  );
  r = await callHandler(healthHandler, 'GET');
  check(
    'health in ok mode -> mode upstash, redis ok',
    r.status === 200 && r.data.ok === true && r.data.mode === 'upstash' && r.data.redis === 'ok',
    r.data
  );
  r = await callAction({
    action: 'register',
    captain: { id: 'cap-1', name: 'Test', phone: '01000000001' },
  });
  check('register via Upstash path -> 200 ok', r.status === 200 && r.data.ok === true, r.data);
  r = await callHandler(stateHandler, 'GET');
  check(
    'state shows the registered captain after the round-trip',
    r.status === 200 && r.data.state.captains.length === 1 && r.data.state.captains[0].id === 'cap-1',
    r.data && r.data.state
  );

  // ---------- (2) auth failure: reproduces the live 500 ----------
  console.log('\n[upstash] auth failure (bad token)');
  fetchMode = 'auth-fail';
  r = await callHandler(stateHandler, 'GET');
  check('GET /api/state with bad token -> 500 server_error', r.status === 500 && r.data.error === 'server_error', r);
  r = await callHandler(healthHandler, 'GET');
  check(
    'health with bad token -> upstash_error + unauthorized',
    r.status === 200 && r.data.ok === false && r.data.mode === 'upstash_error' && r.data.redisError === 'unauthorized',
    r.data
  );

  // ---------- (3) network failure: wrong URL ----------
  console.log('\n[upstash] network failure (wrong URL)');
  fetchMode = 'network-fail';
  r = await callHandler(stateHandler, 'GET');
  check('GET /api/state with unreachable URL -> 500 server_error', r.status === 500 && r.data.error === 'server_error', r);
  r = await callHandler(healthHandler, 'GET');
  check(
    'health with unreachable URL -> upstash_error + unreachable',
    r.status === 200 && r.data.ok === false && r.data.mode === 'upstash_error' && r.data.redisError === 'unreachable',
    r.data
  );

  // ---------- (4) non-JSON answer: wrong host ----------
  console.log('\n[upstash] non-JSON answer (wrong host)');
  fetchMode = 'non-json';
  r = await callHandler(healthHandler, 'GET');
  check(
    'health with non-JSON answer -> upstash_error + http_404_non_json',
    r.status === 200 && r.data.ok === false && r.data.mode === 'upstash_error' && r.data.redisError === 'http_404_non_json',
    r.data
  );

  // ---------- (5) lock-release failure must not fail the read ----------
  console.log('\n[upstash] lock release failure');
  fetchMode = 'del-fails';
  resetStore();
  r = await callHandler(stateHandler, 'GET');
  check(
    'GET /api/state still 200 when the lock DEL fails',
    r.status === 200 && r.data.ok === true,
    r
  );

  // ---------- (6) ping timeout ----------
  console.log('\n[upstash] ping timeout');
  fetchMode = 'hang';
  const probe = await redis.ping(50);
  check('ping with a hanging Upstash -> {ok:false, error:timeout}', probe.ok === false && probe.error === 'timeout', probe);

  console.log('\n========================================');
  console.log(`RESULT: ${passed} passed, ${failed} failed`);
  if (failures.length) console.log('Failures:\n- ' + failures.join('\n- '));
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((e) => {
  console.log('FATAL: ' + (e && e.stack ? e.stack : e));
  process.exit(1);
});
