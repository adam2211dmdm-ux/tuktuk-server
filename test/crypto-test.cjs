// test/crypto-test.cjs — tests for the v2.3 wire encryption (lib/crypto.js)
// and the encrypted end-to-end flows (zones + subscription + arrival).
//
//   (A) unit: round-trip, openssl cross-check both directions (the
//       scheme must be byte-identical to `openssl enc -aes-256-cbc
//       -K <key> -iv <iv>`, the CineReels videos.enc scheme), tampered
//       ciphertext/sig -> rejected, wrong key -> rejected, malformed
//       envelope -> bad_envelope, missing env -> not configured.
//   (B) live HTTP: encrypted flows through the real api/ handlers via
//       test/serve.cjs — a full zones + subscription + arrival run.
//   (C) missing env on the server: every encrypted endpoint -> 503
//       encryption_not_configured, while /api/health stays plain 200.
//
// Run: npm test   (or: node test/crypto-test.cjs)
// Exit code 0 = all passed, 1 = any failure.
//
// The key below is a FIXED TEST-ONLY key (0x33…/0x44…) — it is NOT the
// real TUKTUK_ENC_KEY and must never be used in production.

const { spawn, execFileSync } = require('node:child_process');
const nodeCrypto = require('node:crypto');
const path = require('node:path');

const TEST_KEY_HEX = '33'.repeat(32);
const TEST_IV_HEX = '44'.repeat(16);
const ADMIN = require('../lib/logic').DEFAULT_ADMIN_HASH;
const WRONG_HASH = '0'.repeat(64);

const PORT = 18732;
const PORT_NOENC = 18733;
const BASE = 'http://localhost:' + PORT;
const BASE_NOENC = 'http://localhost:' + PORT_NOENC;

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

function setTestEnv() {
  process.env.TUKTUK_ENC_KEY = TEST_KEY_HEX;
  process.env.TUKTUK_ENC_IV = TEST_IV_HEX;
}

// ---- (A) unit tests (crypto reads env lazily, so toggling works) ----
function unitTests() {
  console.log('\n[crypto] unit tests (lib/crypto.js)');
  setTestEnv();
  // Require AFTER the env is set (module load itself does not read env,
  // but keep the order explicit).
  const crypto = require('../lib/crypto');

  check('isConfigured true with a valid key/IV', crypto.isConfigured() === true);

  const samples = [
    '{"ok":true,"state":{"captains":[]}}',
    'الداون تاون 15 جنيه — Arabic + emoji 🚗',
    '',
    'x'.repeat(5000),
  ];
  for (const s of samples) {
    const env = crypto.encryptEnvelope(s);
    check(
      'round-trip (' + (s.length > 20 ? s.slice(0, 20) + '…' : JSON.stringify(s)) + ')',
      crypto.decryptEnvelope(env) === s &&
        typeof env.data === 'string' &&
        /^[0-9a-f]{64}$/.test(env.sig) &&
        !env.data.includes('\n'),
      env
    );
  }

  // HMAC is over the base64 text itself, with key = SHA-256(key bytes).
  const env = crypto.encryptEnvelope('hello');
  const expectedSig = nodeCrypto
    .createHmac('sha256', nodeCrypto.createHash('sha256').update(Buffer.from(TEST_KEY_HEX, 'hex')).digest())
    .update(env.data, 'ascii')
    .digest('hex');
  check('sig = HMAC-SHA256(SHA256(key), base64 ciphertext)', env.sig === expectedSig);

  // Tamper with the ciphertext (flip a base64 char, keep it valid
  // base64): the HMAC must catch it BEFORE any decryption is attempted.
  const tampered = { data: env.data.slice(0, 4) + (env.data[4] === 'A' ? 'B' : 'A') + env.data.slice(5), sig: env.sig };
  let threw = '';
  try {
    crypto.decryptEnvelope(tampered);
  } catch (e) {
    threw = e.message;
  }
  check('tampered ciphertext -> bad_signature', threw === 'bad_signature', threw);
  // Tamper with the sig itself.
  threw = '';
  try {
    crypto.decryptEnvelope({ data: env.data, sig: '0'.repeat(64) });
  } catch (e) {
    threw = e.message;
  }
  check('wrong sig -> bad_signature', threw === 'bad_signature', threw);
  // A sig of the right length but for other data must also fail.
  const other = crypto.encryptEnvelope('other plaintext');
  threw = '';
  try {
    crypto.decryptEnvelope({ data: env.data, sig: other.sig });
  } catch (e) {
    threw = e.message;
  }
  check('sig from another envelope -> bad_signature', threw === 'bad_signature', threw);

  // Malformed envelopes.
  for (const [name, bad] of [
    ['null', null],
    ['array', []],
    ['missing sig', { data: env.data }],
    ['missing data', { sig: env.sig }],
    ['non-string data', { data: 123, sig: env.sig }],
    ['garbage sig', { data: env.data, sig: 'zzzz' }],
    ['garbage base64', { data: '!!!', sig: env.sig }],
  ]) {
    threw = '';
    try {
      crypto.decryptEnvelope(bad);
    } catch (e) {
      threw = e.message;
    }
    check('malformed envelope (' + name + ') -> bad_envelope', threw === 'bad_envelope', threw);
  }

  // Wrong key: same IV, different key -> the HMAC (derived from the
  // key) no longer matches.
  const savedKey = process.env.TUKTUK_ENC_KEY;
  process.env.TUKTUK_ENC_KEY = '55'.repeat(32);
  threw = '';
  try {
    crypto.decryptEnvelope(env);
  } catch (e) {
    threw = e.message;
  }
  check('decrypt with a wrong key -> bad_signature', threw === 'bad_signature', threw);
  process.env.TUKTUK_ENC_KEY = savedKey;

  // Missing / malformed env.
  delete process.env.TUKTUK_ENC_KEY;
  check('isConfigured false when the key is missing', crypto.isConfigured() === false);
  threw = '';
  try {
    crypto.encryptEnvelope('x');
  } catch (e) {
    threw = e.message;
  }
  check('encrypt with missing env -> encryption_not_configured', threw === 'encryption_not_configured', threw);
  threw = '';
  try {
    crypto.decryptEnvelope(env);
  } catch (e) {
    threw = e.message;
  }
  check('decrypt with missing env -> encryption_not_configured', threw === 'encryption_not_configured', threw);
  process.env.TUKTUK_ENC_KEY = 'tooshort';
  check('isConfigured false with a malformed key', crypto.isConfigured() === false);
  setTestEnv();

  // ---- openssl cross-check (byte-identical to the CineReels scheme) ----
  let openssl = true;
  try {
    execFileSync('openssl', ['version'], { stdio: 'ignore' });
  } catch {
    openssl = false;
  }
  if (!openssl) {
    console.log('  SKIP openssl cross-check (openssl not found)');
  } else {
    const plain = 'الداون تاون 15 — openssl cross-check';
    const nodeEnv = crypto.encryptEnvelope(plain);
    const out = execFileSync(
      'openssl', ['enc', '-d', '-aes-256-cbc', '-K', TEST_KEY_HEX, '-iv', TEST_IV_HEX],
      { input: Buffer.from(nodeEnv.data, 'base64') }
    ).toString('utf8');
    check('Node ciphertext decrypts with openssl', out === plain, out);
    const opensslCipher = execFileSync(
      'openssl', ['enc', '-aes-256-cbc', '-K', TEST_KEY_HEX, '-iv', TEST_IV_HEX],
      { input: Buffer.from(plain, 'utf8') }
    );
    const opensslB64 = opensslCipher.toString('base64');
    const sig = nodeCrypto
      .createHmac('sha256', nodeCrypto.createHash('sha256').update(Buffer.from(TEST_KEY_HEX, 'hex')).digest())
      .update(opensslB64, 'ascii')
      .digest('hex');
    check('openssl ciphertext decrypts with Node', crypto.decryptEnvelope({ data: opensslB64, sig }) === plain);
  }
}

// ---- HTTP helpers (encrypted) ----
const crypto = require('../lib/crypto');

async function postRaw(base, pathname, body) {
  const res = await fetch(base + pathname, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  return { status: res.status, data };
}

async function getRaw(base, pathname) {
  const res = await fetch(base + pathname);
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  return { status: res.status, data };
}

function dec(data) {
  if (data && typeof data === 'object' && typeof data.data === 'string') {
    return JSON.parse(crypto.decryptEnvelope(data));
  }
  return data;
}

async function encPost(pathname, body) {
  const r = await postRaw(BASE, pathname, crypto.encryptEnvelope(JSON.stringify(body)));
  return { status: r.status, data: dec(r.data) };
}

async function encGet(pathname) {
  const r = await getRaw(BASE, pathname);
  return { status: r.status, data: dec(r.data) };
}

async function action(body) {
  return encPost('/api/action', body);
}

async function getState() {
  const r = await encGet('/api/state');
  if (r.status !== 200) throw new Error('GET /api/state -> ' + r.status + ' ' + JSON.stringify(r.data));
  return r.data.state;
}

function startServer(port, env) {
  const proc = spawn(process.execPath, [path.join(__dirname, 'serve.cjs'), String(port)], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env,
  });
  let out = '';
  proc.stdout.on('data', (d) => (out += d));
  proc.stderr.on('data', (d) => (out += d));
  proc._out = () => out;
  return proc;
}

async function waitUp(base) {
  for (let i = 0; i < 50; i++) {
    try {
      const res = await fetch(base + '/api/health');
      if (res.ok) return true;
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  return false;
}

// ---- (B) live encrypted e2e: zones + subscription + arrival ----
async function httpTests() {
  console.log('\n[crypto-e2e] encrypted flows via test/serve.cjs on :' + PORT);

  // Tampered envelope over HTTP -> 401 bad_signature (plain body).
  const good = crypto.encryptEnvelope(JSON.stringify({ action: 'checkAdmin', hash: ADMIN }));
  const bad = {
    data: good.data.slice(0, 4) + (good.data[4] === 'A' ? 'B' : 'A') + good.data.slice(5),
    sig: good.sig,
  };
  let r = await postRaw(BASE, '/api/action', bad);
  check('HTTP tampered envelope -> 401 bad_signature (plain)', r.status === 401 && r.data.error === 'bad_signature', r.data);
  r = await postRaw(BASE, '/api/action', { action: 'checkAdmin', hash: ADMIN });
  check('HTTP plain body -> 400 bad_envelope', r.status === 400 && r.data.error === 'bad_envelope', r.data);
  r = await getRaw(BASE, '/api/state');
  check('HTTP GET /api/state returns an envelope (data+sig only)',
    r.status === 200 && typeof r.data.data === 'string' && typeof r.data.sig === 'string' &&
    Object.keys(r.data).sort().join(',') === 'data,sig', Object.keys(r.data || {}));
  r = await encGet('/api/state');
  check('decrypted state has the 5 default zones',
    r.status === 200 && r.data.state.zones.length === 5, r.data.state && r.data.state.zones);

  // --- register + approve a captain (trial starts at approval) ---
  // v2.5.4: approval needs the ID photo AND the face photo
  // together, so both go up before the approve.
  const tinyJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]).toString('base64');
  const faceJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x09]).toString('base64');
  r = await action({ action: 'register', captain: { id: 'cap-z', name: 'Ziad', phone: '01009990000' } });
  check('register captain (encrypted)', r.status === 200 && r.data.ok === true, r.data);
  r = await encPost('/api/idphoto', { captainId: 'cap-z', data: tinyJpeg });
  check('captain ID photo upload ok (before approve)', r.status === 200 && r.data.ok === true, r.data);
  r = await encPost('/api/idphoto', { captainId: 'cap-z', data: faceJpeg, kind: 'face' });
  check('captain face photo upload ok (before approve)', r.status === 200 && r.data.ok === true, r.data);
  r = await action({ action: 'approve', captainId: 'cap-z', adminHash: ADMIN });
  check('approve captain (encrypted)', r.status === 200 && r.data.number === 1, r.data);
  const trialEndsAt = r.data.trialEndsAt;
  check('approve returned trialEndsAt ≈ now + 7d',
    trialEndsAt > Date.now() + 6 * 24 * 3600 * 1000, trialEndsAt);

  // A request is offered to the captain while his trial is live.
  const req = {
    id: 'req-z1', customerName: 'Laila', customerPhone: '01008887777',
    pickup: 'بيتي', pickupLat: 0, pickupLng: 0, destination: 'الداون تاون',
    price: 15, payment: 'cash', status: 'waiting', createdAt: Date.now(),
  };
  r = await action({ action: 'create', req });
  check('create -> offered to the on-trial captain', r.status === 200 && r.data.req.assignedCaptain === 1, r.data.req);
  await action({ action: 'cancel', requestId: 'req-z1', by: 'customer', reason: 'e2e setup' });

  // --- zones ---
  r = await action({ action: 'zoneAdd', name: 'شارع الجامعة', price: 25, adminHash: WRONG_HASH });
  check('zoneAdd wrong hash -> 401', r.status === 401 && r.data.error === 'unauthorized', r.data);
  r = await action({ action: 'zoneAdd', name: 'شارع الجامعة', price: 25, adminHash: ADMIN });
  check('zoneAdd ok', r.status === 200 && r.data.ok === true && r.data.zones.some((z) => z.name === 'شارع الجامعة' && z.price === 25), r.data.zones);
  r = await action({ action: 'zoneAdd', name: 'شارع الجامعة', price: 30, adminHash: ADMIN });
  check('zoneAdd duplicate -> 400 zone_exists', r.status === 400 && r.data.error === 'zone_exists', r.data);
  r = await action({ action: 'zoneAdd', name: '  ', price: 10, adminHash: ADMIN });
  check('zoneAdd empty name -> 400 invalid_zone', r.status === 400 && r.data.error === 'invalid_zone', r.data);
  r = await action({ action: 'zoneAdd', name: 'X', price: 0, adminHash: ADMIN });
  check('zoneAdd price 0 -> 400 invalid_zone', r.status === 400 && r.data.error === 'invalid_zone', r.data);
  r = await action({ action: 'zoneAdd', name: 'Y', price: 10.5, adminHash: ADMIN });
  check('zoneAdd fractional price -> 400 invalid_zone', r.status === 400 && r.data.error === 'invalid_zone', r.data);
  // Update by a hamza-variant spelling: الصنفرة must match الصنفره.
  r = await action({ action: 'zoneUpdate', name: 'الصنفرة', price: 35, adminHash: ADMIN });
  check('zoneUpdate matches by normalised name (hamza-insensitive)',
    r.status === 200 && r.data.zones.find((z) => z.name === 'الصنفره').price === 35, r.data.zones);
  check('zoneUpdate keeps the stored spelling', r.data.zones.some((z) => z.name === 'الصنفره'), r.data.zones);
  r = await action({ action: 'zoneUpdate', name: 'مكان غير موجود', price: 10, adminHash: ADMIN });
  check('zoneUpdate unknown zone -> 404', r.status === 404 && r.data.error === 'not_found', r.data);
  r = await action({ action: 'zoneDelete', name: 'شارع الجامعة', adminHash: ADMIN });
  check('zoneDelete ok', r.status === 200 && !r.data.zones.some((z) => z.name === 'شارع الجامعة'), r.data.zones);
  r = await action({ action: 'zoneDelete', name: 'شارع الجامعة', adminHash: ADMIN });
  check('zoneDelete again -> 404', r.status === 404 && r.data.error === 'not_found', r.data);
  let st = await getState();
  check('zones survive the round-trip in state',
    st.zones.find((z) => z.name === 'الصنفره').price === 35 && st.zones.length === 5, st.zones);

  // --- subscription ---
  r = await action({ action: 'setSubscriptionPrice', price: 100, adminHash: ADMIN });
  check('setSubscriptionPrice 100 ok', r.status === 200 && r.data.subscriptionPrice === 100, r.data);
  r = await action({ action: 'setSubscriptionPrice', price: -5, adminHash: ADMIN });
  check('setSubscriptionPrice negative -> 400 invalid_price', r.status === 400 && r.data.error === 'invalid_price', r.data);
  r = await action({ action: 'setSubscriptionPrice', price: 100, adminHash: WRONG_HASH });
  check('setSubscriptionPrice wrong hash -> 401', r.status === 401, r.status);
  st = await getState();
  check('subscriptionPrice visible in state', st.subscriptionPrice === 100, st.subscriptionPrice);

  // Expire the captain: trial in the past, no subscription -> no offers.
  const past = Date.now() - 1000;
  r = await action({ action: 'setSubscription', captainId: 'cap-z', until: 0, adminHash: ADMIN });
  check('setSubscription until=0 ok', r.status === 200 && r.data.ok === true, r.data);
  st = await getState();
  const cap = st.captains.find((c) => c.id === 'cap-z');
  // Force the trial into the past via a save-like path: the server has
  // no admin "set trial" action, so a past subscription is reported
  // against the LIVE trial — status stays "trial" (trial beats a past
  // subscription, per subscriptionStatus). The fully-expired case is
  // covered by the pure-logic tests in local-test.cjs, where the
  // trial can be set into the past directly.
  r = await action({ action: 'setSubscription', captainId: 'cap-z', until: past, adminHash: ADMIN });
  check('setSubscription to the past + live trial reports status trial',
    r.status === 200 && r.data.status === 'trial', r.data);
  check('trialEndsAt survived setSubscription', cap.trialEndsAt === trialEndsAt, cap);
  // The captain is still on trial (trialEndsAt is in the future), so a
  // request IS offered to him — the past subscription does not cancel
  // a live trial.
  const req2 = {
    id: 'req-z2', customerName: 'Omar', customerPhone: '01007776666',
    pickup: 'بيتي', pickupLat: 0, pickupLng: 0, destination: 'مول الاحمدي',
    price: 20, payment: 'cash', status: 'waiting', createdAt: Date.now(),
  };
  r = await action({ action: 'create', req: req2 });
  check('past subscription + live trial -> still offered', r.status === 200 && r.data.req.assignedCaptain === 1, r.data.req);
  await action({ action: 'cancel', requestId: 'req-z2', by: 'customer', reason: 'e2e setup' });
  // Subscribe him for 30 days: status subscribed, offers continue.
  const future = Date.now() + 30 * 24 * 3600 * 1000;
  r = await action({ action: 'setSubscription', captainId: 'cap-z', until: future, adminHash: ADMIN });
  check('setSubscription to the future reports status subscribed',
    r.status === 200 && r.data.status === 'subscribed' && r.data.captain.subscribedUntil === future, r.data);
  r = await action({ action: 'setSubscription', captainId: 'cap-nope', until: future, adminHash: ADMIN });
  check('setSubscription unknown captain -> 404', r.status === 404 && r.data.error === 'not_found', r.data);
  r = await action({ action: 'setSubscription', captainId: 'cap-z', until: -1, adminHash: ADMIN });
  check('setSubscription negative until -> 400 invalid_until', r.status === 400 && r.data.error === 'invalid_until', r.data);
  r = await action({ action: 'setSubscription', captainId: 'cap-z', until: future, adminHash: WRONG_HASH });
  check('setSubscription wrong hash -> 401', r.status === 401, r.status);

  // --- arrival ---
  const req3 = {
    id: 'req-z3', customerName: 'Heba', customerPhone: '01006665555',
    pickup: 'بيتي', pickupLat: 0, pickupLng: 0, destination: 'مساكن الجيش',
    price: 60, payment: 'cash', status: 'waiting', createdAt: Date.now(),
  };
  r = await action({ action: 'create', req: req3 });
  check('create req-z3 offered', r.status === 200 && r.data.req.status === 'offered', r.data.req);
  r = await action({ action: 'arrived', id: 'req-z3' });
  check('arrived on an offered (not accepted) request -> 400 not_accepted',
    r.status === 400 && r.data.error === 'not_accepted', r.data);
  st = await getState();
  let cur = st.requests.find((x) => x.id === 'req-z3');
  await action({ action: 'save', req: { ...cur, status: 'accepted' } });
  const before = Date.now();
  r = await action({ action: 'arrived', id: 'req-z3' });
  check('arrived on an accepted request ok',
    r.status === 200 && r.data.ok === true && r.data.req.arrivedAt >= before, r.data.req);
  st = await getState();
  cur = st.requests.find((x) => x.id === 'req-z3');
  check('arrivedAt visible in state', cur.arrivedAt > 0 && cur.arrivedAt >= before, cur);
  r = await action({ action: 'arrived', id: 'req-unknown' });
  check('arrived unknown request -> 404', r.status === 404 && r.data.error === 'not_found', r.data);

  // --- idphoto over the envelope ---
  // (tinyJpeg is defined above — the ID photo went up before
  // the approve, so this re-uploads the same bytes.)
  r = await encPost('/api/idphoto', { captainId: 'cap-z', data: tinyJpeg });
  check('idphoto upload (encrypted) ok', r.status === 200 && r.data.ok === true, r.data);
  r = await encGet('/api/idphoto?id=cap-z&adminHash=' + ADMIN);
  check('idphoto GET (encrypted) returns data', r.status === 200 && r.data.data === tinyJpeg, r.data);
  r = await postRaw(BASE, '/api/idphoto', { captainId: 'cap-z', data: tinyJpeg });
  check('idphoto plain POST -> 400 bad_envelope', r.status === 400 && r.data.error === 'bad_envelope', r.data);
}

// ---- (C) no encryption configured on the server -> 503 ----
async function noEncTests() {
  console.log('\n[crypto] server without env vars -> 503');
  let r = await getRaw(BASE_NOENC, '/api/health');
  check('health stays plain 200 without enc env', r.status === 200 && r.data.ok === true, r.data);
  r = await getRaw(BASE_NOENC, '/api/state');
  check('GET /api/state without enc env -> 503 encryption_not_configured',
    r.status === 503 && r.data.error === 'encryption_not_configured', r.data);
  r = await postRaw(BASE_NOENC, '/api/action', { action: 'checkAdmin', hash: ADMIN });
  check('POST /api/action without enc env -> 503 encryption_not_configured',
    r.status === 503 && r.data.error === 'encryption_not_configured', r.data);
  r = await postRaw(BASE_NOENC, '/api/idphoto', { captainId: 'x', data: 'abcd' });
  check('POST /api/idphoto without enc env -> 503 encryption_not_configured',
    r.status === 503 && r.data.error === 'encryption_not_configured', r.data);
  r = await getRaw(BASE_NOENC, '/api/idphoto?id=x&adminHash=' + ADMIN);
  check('GET /api/idphoto without enc env -> 503 encryption_not_configured',
    r.status === 503 && r.data.error === 'encryption_not_configured', r.data);
}

// ---- run ----
async function main() {
  unitTests();

  setTestEnv();
  const envWithKey = { ...process.env };
  const envWithoutKey = { ...process.env };
  delete envWithoutKey.TUKTUK_ENC_KEY;
  delete envWithoutKey.TUKTUK_ENC_IV;

  const serverProc = startServer(PORT, envWithKey);
  const noEncProc = startServer(PORT_NOENC, envWithoutKey);
  const up = await waitUp(BASE);
  const upNoEnc = await waitUp(BASE_NOENC);
  if (!up || !upNoEnc) {
    console.log('FATAL: harness did not start (main=' + up + ', noenc=' + upNoEnc + ')');
    serverProc.kill();
    noEncProc.kill();
    process.exit(1);
  }
  try {
    await httpTests();
    await noEncTests();
  } catch (e) {
    failed++;
    failures.push('httpTests threw: ' + e.message);
    console.log('  FAIL httpTests threw: ' + (e && e.stack ? e.stack : e));
  } finally {
    serverProc.kill();
    noEncProc.kill();
  }

  console.log('\n========================================');
  console.log(`RESULT: ${passed} passed, ${failed} failed`);
  if (failures.length) console.log('Failures:\n- ' + failures.join('\n- '));
  process.exit(failed === 0 ? 0 : 1);
}

main();
