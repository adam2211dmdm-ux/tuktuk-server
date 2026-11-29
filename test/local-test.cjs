// test/local-test.cjs — tests for the TukTuk v2 online server.
// Two layers:
//   (A) pure-logic tests in-process (lib/logic.js — no I/O), and
//   (B) live HTTP tests against test/serve.cjs on localhost, which
//       serves the real api/ handlers on the in-memory store.
// v2.3: /api/state, /api/action and /api/idphoto are ENVELOPED
// (lib/crypto.js) — the HTTP helpers below encrypt requests and
// decrypt responses. /api/health stays plain.
// Run: npm test   (or: node test/local-test.cjs)
// Exit code 0 = all passed, 1 = any failure.
//
// The test key below is a FIXED TEST-ONLY key (0x11…/0x22…) — it is
// NOT the real TUKTUK_ENC_KEY and must never be used in production.

const { spawn } = require('node:child_process');
const path = require('node:path');

// Test-only encryption key/IV (set before requiring lib/crypto and
// before spawning serve.cjs, which inherits this process's env).
process.env.TUKTUK_ENC_KEY = '11'.repeat(32);
process.env.TUKTUK_ENC_IV = '22'.repeat(16);
const crypto = require('../lib/crypto');
const logic = require('../lib/logic');

const PORT = 18731;
const BASE = 'http://localhost:' + PORT;
const ADMIN = logic.DEFAULT_ADMIN_HASH;
const WRONG_HASH = '0'.repeat(64);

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

async function post(pathname, body) {
  const res = await fetch(BASE + pathname, {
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

async function get(pathname) {
  const res = await fetch(BASE + pathname);
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  return { status: res.status, data };
}

// v2.3 encrypted helpers: encrypt the request body into an envelope
// and decrypt the enveloped response back to the inner JSON. A plain
// (unenveloped) error body — 503 / bad_envelope / bad_signature —
// has no "data" field and is returned as-is.
function decryptResponse(data) {
  if (data && typeof data === 'object' && typeof data.data === 'string') {
    return JSON.parse(crypto.decryptEnvelope(data));
  }
  return data;
}

async function encPost(pathname, body) {
  const r = await post(pathname, crypto.encryptEnvelope(JSON.stringify(body)));
  return { status: r.status, data: decryptResponse(r.data) };
}

async function encGet(pathname) {
  const r = await get(pathname);
  return { status: r.status, data: decryptResponse(r.data) };
}

async function action(body) {
  return encPost('/api/action', body);
}

async function getState() {
  const r = await encGet('/api/state');
  if (r.status !== 200) throw new Error('GET /api/state -> ' + r.status);
  return r.data.state;
}

function capByNumber(state, n) {
  return state.captains.find((c) => c.number === n);
}
function reqById(state, id) {
  return state.requests.find((r) => r.id === id);
}

// ---------------- (A) pure logic ----------------
function logicTests() {
  console.log('\n[logic] pure lib/logic.js tests');
  check('normalizePhone +20 -> 0', logic.normalizePhone('+20 100 123-4567') === '01001234567');
  check('normalizePhone 20 (12 digits) -> 0', logic.normalizePhone('201001234567') === '01001234567');
  check('normalizePhone 01... unchanged', logic.normalizePhone('0100 123 4567') === '01001234567');
  check('normalizePhone empty', logic.normalizePhone('') === '');

  check('distanceKm same point = 0', logic.distanceKm(30, 31, 30, 31) === 0);
  const d = logic.distanceKm(30.0, 31.0, 30.01, 31.01);
  check('distanceKm ~1.47km for 0.01deg', d > 1.4 && d < 1.55, d);
  check('hasLocation 0,0 false', logic.hasLocation(0, 0) === false);
  check('hasLocation 0,31 true', logic.hasLocation(0, 31) === true);

  check(
    'nextCaptainNumber smallest free (gap)',
    logic.nextCaptainNumber([{ number: 1 }, { number: 3 }, { number: 0 }]) === 2
  );
  check(
    'nextCaptainNumber empty -> 1',
    logic.nextCaptainNumber([]) === 1
  );

  // dedupe: approved record wins over a newer pending duplicate; ratings merge.
  const dupes = logic.dedupeCaptains([
    { id: 'old', number: 0, name: 'A', phone: '01001112222', status: 'pending', createdAt: 1000, ratingSum: 2, ratingCount: 1 },
    { id: 'new', number: 5, name: 'A2', phone: '+20 100 111 2222', status: 'approved', createdAt: 2000, ratingSum: 3, ratingCount: 1 },
  ]);
  check('dedupe: one record per phone', dupes.length === 1, dupes.length);
  check('dedupe: approved kept', dupes[0].id === 'new' && dupes[0].number === 5, dupes[0]);
  check('dedupe: ratings merged', dupes[0].ratingSum === 5 && dupes[0].ratingCount === 2, dupes[0]);

  // assignNext: nearest first when both have GPS; number order otherwise.
  // v2.3: the test captains are on a live trial (trialEndsAt in the
  // future) — a captain with no trial/subscription at all is "expired"
  // and gets no offers (see the subscription checks below).
  const now = Date.now();
  const mkState = () => ({
    captains: [
      { number: 1, status: 'approved', available: true, suspended: false, lat: 30.5, lng: 31.5, trialEndsAt: now + logic.TRIAL_MS, subscribedUntil: 0 },
      { number: 2, status: 'approved', available: true, suspended: false, lat: 30.01, lng: 31.01, trialEndsAt: now + logic.TRIAL_MS, subscribedUntil: 0 },
      { number: 3, status: 'approved', available: true, suspended: false, lat: 0, lng: 0, trialEndsAt: now + logic.TRIAL_MS, subscribedUntil: 0 },
    ],
    requests: [],
    complaints: [],
    adminHash: ADMIN,
    updatedAt: 0,
  });
  const r1 = logic.normalizeReq({ id: 'r1', pickupLat: 30.0, pickupLng: 31.0 });
  let s = mkState();
  logic.assignNext(s, r1, now);
  check('assignNext: nearest captain first', r1.status === 'offered' && r1.assignedCaptain === 2, r1);
  // No GPS on request -> number order.
  const r2 = logic.normalizeReq({ id: 'r2', pickupLat: 0, pickupLng: 0 });
  s = mkState();
  logic.assignNext(s, r2, now);
  check('assignNext: no GPS -> number order', r2.assignedCaptain === 1, r2);
  // Busy captain skipped.
  s = mkState();
  s.requests.push(logic.normalizeReq({ id: 'other', status: 'offered', assignedCaptain: 2 }));
  const r3 = logic.normalizeReq({ id: 'r3', pickupLat: 30.0, pickupLng: 31.0 });
  logic.assignNext(s, r3, now);
  check('assignNext: busy captain skipped', r3.assignedCaptain === 1, r3);
  // Suspended / unavailable / pending skipped.
  s = mkState();
  s.captains[1].suspended = true;
  s.captains[0].available = false;
  const r4 = logic.normalizeReq({ id: 'r4', pickupLat: 30.0, pickupLng: 31.0 });
  logic.assignNext(s, r4, now);
  check('assignNext: only GPS-less #3 left', r4.assignedCaptain === 3, r4);
  // Nobody eligible -> waiting + retryAt.
  s = mkState();
  s.captains.forEach((c) => (c.available = false));
  const r5 = logic.normalizeReq({ id: 'r5', pickupLat: 30.0, pickupLng: 31.0 });
  logic.assignNext(s, r5, now);
  check(
    'assignNext: none eligible -> waiting + retryAt',
    r5.status === 'waiting' && r5.assignedCaptain === 0 && r5.retryAt === now + 15000,
    r5
  );
  // tick: 30s timeout -> next captain; then queue exhausted -> waiting.
  s = mkState();
  const r6 = logic.normalizeReq({ id: 'r6', pickupLat: 30.0, pickupLng: 31.0 });
  s.requests.push(r6); // tick() only processes requests in the state list
  logic.assignNext(s, r6, now);
  check('tick setup: offered to #2', r6.assignedCaptain === 2);
  logic.tick(s, now + 31000);
  check('tick: 30s timeout -> #1 (nearest remaining)', r6.status === 'offered' && r6.assignedCaptain === 1 && r6.rejectedBy === '2', r6);
  logic.tick(s, now + 62000);
  check('tick: 2nd timeout -> #3', r6.assignedCaptain === 3 && r6.rejectedBy === '2,1', r6);
  logic.tick(s, now + 93000);
  check('tick: queue exhausted -> waiting + retryAt', r6.status === 'waiting' && r6.retryAt === now + 93000 + 15000, r6);
  logic.tick(s, now + 93000 + 15000);
  check('tick: retry round clears rejectedBy, re-offers #2', r6.status === 'offered' && r6.assignedCaptain === 2 && r6.rejectedBy === '', r6);
  // tick: cancelled never retries.
  const r7 = logic.normalizeReq({ id: 'r7', status: 'cancelled', retryAt: now + 1 });
  s.requests.push(r7);
  logic.tick(s, now + 999999);
  check('tick: cancelled stays cancelled', r7.status === 'cancelled', r7);

  // ---- v2.3 pure logic: subscription ----
  check('subscriptionStatus: subscribed while now <= subscribedUntil',
    logic.subscriptionStatus({ trialEndsAt: now - 1000, subscribedUntil: now + 1000 }, now) === 'subscribed');
  check('subscriptionStatus: trial while now <= trialEndsAt',
    logic.subscriptionStatus({ trialEndsAt: now + 1000, subscribedUntil: 0 }, now) === 'trial');
  check('subscriptionStatus: expired when both are past',
    logic.subscriptionStatus({ trialEndsAt: now - 1000, subscribedUntil: now - 1000 }, now) === 'expired');
  check('subscriptionStatus: no trial/subscription (0/0) is expired',
    logic.subscriptionStatus({ trialEndsAt: 0, subscribedUntil: 0 }, now) === 'expired');
  check('subscriptionStatus: subscription beats an expired trial',
    logic.subscriptionStatus({ trialEndsAt: now - 1000, subscribedUntil: now + 86400000 }, now) === 'subscribed');
  check('trialDaysLeft: 7 days from approval',
    logic.trialDaysLeft({ trialEndsAt: now + 7 * 24 * 3600 * 1000 }, now) === 7);
  check('trialDaysLeft: part-day counts as a day',
    logic.trialDaysLeft({ trialEndsAt: now + 1000 }, now) === 1);
  check('trialDaysLeft: 0 once the trial ended',
    logic.trialDaysLeft({ trialEndsAt: now - 1000 }, now) === 0);
  // tick migration (v2.3 cutover): an approved captain with both fields
  // 0 gets his 7-day trial started NOW, once — and it sticks.
  s = mkState();
  s.captains[0].trialEndsAt = 0;
  s.captains[0].subscribedUntil = 0;
  logic.tick(s, now);
  check('tick: pre-v2.3 approved captain gets trial starting at cutover',
    s.captains[0].trialEndsAt === now + logic.TRIAL_MS, s.captains[0]);
  logic.tick(s, now + 1000);
  check('tick: migration is one-time (trial NOT extended again)',
    s.captains[0].trialEndsAt === now + logic.TRIAL_MS, s.captains[0]);
  check('tick: migrated captain reads trial, not expired',
    logic.subscriptionStatus(s.captains[0], now) === 'trial');
  // assignNext skips an expired captain even when he is nearest.
  s = mkState();
  s.captains[1].trialEndsAt = now - 1000; // #2 (nearest) expired
  const r8 = logic.normalizeReq({ id: 'r8', pickupLat: 30.0, pickupLng: 31.0 });
  logic.assignNext(s, r8, now);
  check('assignNext: expired captain skipped', r8.assignedCaptain === 1, r8);
  // ...but a subscribed captain past his trial still gets offers.
  s = mkState();
  s.captains[1].trialEndsAt = now - 1000;
  s.captains[1].subscribedUntil = now + 30 * 24 * 3600 * 1000;
  const r9 = logic.normalizeReq({ id: 'r9', pickupLat: 30.0, pickupLng: 31.0 });
  logic.assignNext(s, r9, now);
  check('assignNext: subscribed captain (trial over) still offered', r9.assignedCaptain === 2, r9);

  // ---- v2.3 pure logic: zones ----
  const empty = logic.emptyState();
  check('emptyState: default zones (exact spellings, no Borg El Arab line)',
    JSON.stringify(empty.zones) === JSON.stringify([
      { name: 'الداون تاون', price: 15 },
      { name: 'مول الاحمدي', price: 20 },
      { name: 'الصنفره', price: 30 },
      { name: 'مساكن الاماراتيه', price: 50 },
      { name: 'مساكن الجيش', price: 60 },
    ]), empty.zones);
  check('emptyState: subscriptionPrice defaults to 0', empty.subscriptionPrice === 0);
  check('normalizeState: old state without zones gets the defaults',
    logic.normalizeState({ captains: [], requests: [], complaints: [] }).zones.length === 5);
  check('normalizeState: explicit empty zones stay empty',
    logic.normalizeState({ captains: [], requests: [], complaints: [], zones: [] }).zones.length === 0);
  check('normalizeZoneName: hamza/teh-marbuta-insensitive',
    logic.normalizeZoneName('الصنفرة') === logic.normalizeZoneName('الصنفره') &&
    logic.normalizeZoneName('مول الأحمدي') === logic.normalizeZoneName('مول الاحمدي'));
  check('normalizeZoneName: strips diacritics + collapses spaces',
    logic.normalizeZoneName('  الداون   تاون ') === 'الداون تاون');

  // ---- v2.3 pure logic: arrival + captain/request defaults ----
  check('normalizeReq: arrivedAt defaults to 0', logic.normalizeReq({ id: 'x' }).arrivedAt === 0);
  check('normalizeCaptain: trialEndsAt/subscribedUntil default to 0',
    logic.normalizeCaptain({ id: 'x' }).trialEndsAt === 0 &&
    logic.normalizeCaptain({ id: 'x' }).subscribedUntil === 0);

  // ---- v2.4 pure logic: clear personal (face) photo field ----
  check('normalizeCaptain: facePhotoUri kept',
    logic.normalizeCaptain({ id: 'x', facePhotoUri: 'face://f' }).facePhotoUri === 'face://f' &&
    logic.normalizeCaptain({ id: 'x' }).facePhotoUri === '');
  check('publicCaptain: facePhotoUri AND idPhotoUri stripped to ""',
    (() => {
      const p = logic.publicCaptain({ id: 'x', idPhotoUri: 'id://i', facePhotoUri: 'face://f' });
      return p.idPhotoUri === '' && p.facePhotoUri === '';
    })());
  check('dedupe merge: newer record face photo wins',
    (() => {
      const st = logic.normalizeState({ captains: [
        { id: 'c1', name: 'A', phone: '01001112222', facePhotoUri: 'face://old', createdAt: 100 },
        { id: 'c2', name: 'A', phone: '0100 111 2222', facePhotoUri: 'face://new', createdAt: 200 },
      ] });
      return st.captains.length === 1 && st.captains[0].facePhotoUri === 'face://new';
    })());
  check('dedupe merge: newer dropped record face photo copied to kept approved record',
    (() => {
      const st = logic.normalizeState({ captains: [
        { id: 'c1', name: 'A', phone: '01001112222', status: 'approved', number: 3, createdAt: 100 },
        { id: 'c2', name: 'A', phone: '0100 111 2222', status: 'pending', facePhotoUri: 'face://new', createdAt: 200 },
      ] });
      return st.captains.length === 1 && st.captains[0].id === 'c1'
        && st.captains[0].facePhotoUri === 'face://new';
    })());

  // ---- v2.4 pure logic: trip chat ----
  check('normalizeReq: messages default to []',
    logic.normalizeReq({ id: 'x' }).messages.length === 0);
  check('normalizeReq: messages kept + malformed dropped + capped at 50',
    (() => {
      const msgs = [];
      for (let i = 0; i < 55; i++) msgs.push({ from: 'customer', text: 'm' + i, at: i });
      msgs.push({ from: 'admin', text: 'no', at: 99 });
      msgs.push({ from: 'captain', text: '   ', at: 100 });
      const n = logic.normalizeReq({ id: 'x', messages: msgs });
      return n.messages.length === 50 && n.messages[0].text === 'm5' && n.messages[49].text === 'm54';
    })());
  check('appendChatMessage: customer + captain append in order',
    (() => {
      const r = logic.normalizeReq({ id: 'x', status: 'accepted' });
      const a = logic.appendChatMessage(r, 'customer', 'أنا عند الباب', 1000);
      const b = logic.appendChatMessage(r, 'captain', 'جاي لك', 2000);
      return a.ok && b.ok && r.messages.length === 2
        && r.messages[0].from === 'customer' && r.messages[1].at === 2000;
    })());
  check('appendChatMessage: trims the text',
    (() => {
      const r = logic.normalizeReq({ id: 'x', status: 'accepted' });
      logic.appendChatMessage(r, 'customer', '  تمام  ', 1);
      return r.messages[0].text === 'تمام';
    })());
  check('appendChatMessage: empty/blank rejected',
    (() => {
      const r = logic.normalizeReq({ id: 'x', status: 'accepted' });
      return !logic.appendChatMessage(r, 'customer', '', 1).ok
        && !logic.appendChatMessage(r, 'customer', '   ', 1).ok
        && r.messages.length === 0;
    })());
  check('appendChatMessage: 201 chars rejected, 200 accepted',
    (() => {
      const r = logic.normalizeReq({ id: 'x', status: 'accepted' });
      const tooLong = logic.appendChatMessage(r, 'customer', 'x'.repeat(201), 1);
      const max = logic.appendChatMessage(r, 'customer', 'y'.repeat(200), 2);
      return !tooLong.ok && tooLong.error === 'invalid_message'
        && max.ok && r.messages.length === 1;
    })());
  check('appendChatMessage: bad sender rejected',
    (() => {
      const r = logic.normalizeReq({ id: 'x', status: 'accepted' });
      return logic.appendChatMessage(r, 'admin', 'hi', 1).error === 'invalid_sender';
    })());
  check('appendChatMessage: offered request rejected (not_accepted)',
    (() => {
      const r = logic.normalizeReq({ id: 'x', status: 'offered' });
      return logic.appendChatMessage(r, 'customer', 'hi', 1).error === 'not_accepted';
    })());
  check('appendChatMessage: done request rejected',
    (() => {
      const r = logic.normalizeReq({ id: 'x', status: 'done' });
      return logic.appendChatMessage(r, 'customer', 'hi', 1).error === 'not_accepted';
    })());
  check('appendChatMessage: unknown request -> not_found',
    logic.appendChatMessage(null, 'customer', 'hi', 1).error === 'not_found');
  check('appendChatMessage: keeps only the last 50',
    (() => {
      const r = logic.normalizeReq({ id: 'x', status: 'accepted' });
      for (let i = 1; i <= 55; i++) logic.appendChatMessage(r, 'customer', 'm' + i, i);
      return r.messages.length === 50 && r.messages[0].text === 'm6' && r.messages[49].text === 'm55';
    })());
  check('normalizeReq: endedAt kept (defaults to 0)',
    logic.normalizeReq({ id: 'x' }).endedAt === 0
      && logic.normalizeReq({ id: 'x', endedAt: 12345 }).endedAt === 12345);
  check('tick: messages of a trip ended >15min ago are wiped',
    (() => {
      const now = Date.now();
      const st = logic.normalizeState({ requests: [
        { id: 'a', status: 'done', endedAt: now - 16 * 60 * 1000,
          messages: [{ from: 'customer', text: 'hi', at: 1 }] },
      ] });
      logic.tick(st, now);
      return st.requests[0].messages.length === 0;
    })());
  check('tick: messages of a trip ended <15min ago are kept',
    (() => {
      const now = Date.now();
      const st = logic.normalizeState({ requests: [
        { id: 'a', status: 'done', endedAt: now - 5 * 60 * 1000,
          messages: [{ from: 'customer', text: 'hi', at: 1 }] },
        { id: 'b', status: 'cancelled', endedAt: now - 14 * 60 * 1000,
          messages: [{ from: 'captain', text: 'ok', at: 2 }] },
      ] });
      logic.tick(st, now);
      return st.requests[0].messages.length === 1 && st.requests[1].messages.length === 1;
    })());
  check('tick: messages of a LIVE (accepted) trip are never wiped',
    (() => {
      const now = Date.now();
      const st = logic.normalizeState({ requests: [
        { id: 'a', status: 'accepted',
          messages: [{ from: 'customer', text: 'hi', at: 1 }] },
      ] });
      logic.tick(st, now);
      return st.requests[0].messages.length === 1;
    })());
  check('tick: a finished trip without endedAt gets stamped (messages kept that tick)',
    (() => {
      const now = Date.now();
      const st = logic.normalizeState({ requests: [
        { id: 'a', status: 'done',
          messages: [{ from: 'customer', text: 'hi', at: 1 }] },
      ] });
      logic.tick(st, now);
      return st.requests[0].endedAt === now && st.requests[0].messages.length === 1;
    })());
  check('tick: a finished trip stamped 16min ago on the NEXT tick is wiped',
    (() => {
      const now = Date.now();
      const st = logic.normalizeState({ requests: [
        { id: 'a', status: 'done', endedAt: now - 16 * 60 * 1000,
          messages: [{ from: 'customer', text: 'hi', at: 1 }] },
      ] });
      logic.tick(st, now);
      return st.requests[0].messages.length === 0 && st.requests[0].endedAt === now - 16 * 60 * 1000;
    })());

  // ---- v2.5 pure logic: customers (face photo + rating) ----
  check('normalizeCustomer: phone normalised, defaults empty/0',
    (() => {
      const c = logic.normalizeCustomer({ phone: '+20 100 222-3333', name: 'Mona' });
      const d = logic.normalizeCustomer({});
      return c.phone === '01002223333' && c.name === 'Mona' && c.facePhotoUri === ''
        && c.ratingSum === 0 && c.ratingCount === 0 && d.phone === '';
    })());
  check('normalizeReq: customerRating defaults 0, kept when set',
    logic.normalizeReq({ id: 'x' }).customerRating === 0
    && logic.normalizeReq({ id: 'x', customerRating: 4, customerRatingComment: 'هادية' }).customerRating === 4
    && logic.normalizeReq({ id: 'x', customerRating: 4, customerRatingComment: 'هادية' }).customerRatingComment === 'هادية');
  check('dedupeCustomers: same phone (two formats) = one record, ratings summed',
    (() => {
      const st = logic.normalizeState({ customers: [
        { phone: '01002223333', name: 'Mona', ratingSum: 4, ratingCount: 1, createdAt: 100 },
        { phone: '+20 100 222 3333', name: 'Mona', ratingSum: 5, ratingCount: 1, createdAt: 200 },
      ] });
      return st.customers.length === 1 && st.customers[0].ratingSum === 9
        && st.customers[0].ratingCount === 2;
    })());
  check('dedupeCustomers: newer name wins, older kept when newer is empty',
    (() => {
      const a = logic.normalizeState({ customers: [
        { phone: '01002223333', name: 'Mona', createdAt: 100 },
        { phone: '01002223333', name: 'Mona Ali', createdAt: 200 },
      ] });
      const b = logic.normalizeState({ customers: [
        { phone: '01002223333', name: 'Mona', createdAt: 100 },
        { phone: '01002223333', name: '', createdAt: 200 },
      ] });
      return a.customers[0].name === 'Mona Ali' && b.customers[0].name === 'Mona';
    })());
  check('dedupeCustomers: newer face photo wins, older kept when newer is empty',
    (() => {
      const a = logic.normalizeState({ customers: [
        { phone: '01002223333', facePhotoUri: 'face://old', createdAt: 100 },
        { phone: '01002223333', facePhotoUri: 'face://new', createdAt: 200 },
      ] });
      const b = logic.normalizeState({ customers: [
        { phone: '01002223333', facePhotoUri: 'face://old', createdAt: 100 },
        { phone: '01002223333', facePhotoUri: '', createdAt: 200 },
      ] });
      return a.customers[0].facePhotoUri === 'face://new' && b.customers[0].facePhotoUri === 'face://old';
    })());
  check('publicCustomer: facePhotoUri stripped to ""',
    logic.publicCustomer({ phone: '01002223333', facePhotoUri: 'face://f' }).facePhotoUri === '');
  check('upsertCustomer: creates stub, fills empty name only, same record twice',
    (() => {
      const st = logic.emptyState();
      const a = logic.upsertCustomer(st, '01002223333', 'Mona');
      const b = logic.upsertCustomer(st, '+20 100 222 3333', 'Other');
      return st.customers.length === 1 && a === b && b.name === 'Mona'
        && logic.upsertCustomer(st, '', 'Nobody') === null;
    })());
  check('emptyState has customers []; old state without customers -> []',
    logic.emptyState().customers.length === 0
    && logic.normalizeState({}).customers.length === 0);
  check('publicState includes customers with facePhotoUri stripped',
    (() => {
      const st = logic.normalizeState({ customers: [
        { phone: '01002223333', name: 'Mona', facePhotoUri: 'face://f', ratingSum: 9, ratingCount: 2 },
      ] });
      const pub = logic.publicState(st);
      return pub.customers.length === 1 && pub.customers[0].facePhotoUri === ''
        && pub.customers[0].ratingSum === 9 && pub.customers[0].ratingCount === 2;
    })());

  // ---- v2.5.5 monthly earnings: pure logic ----
  check('normalizeEarning defaults',
    (() => {
      const e = logic.normalizeEarning({ requestId: 'r1', captainId: 'c1', number: 3, fare: 60, completedAt: 123 });
      const d = logic.normalizeEarning({});
      return e.requestId === 'r1' && e.captainId === 'c1' && e.number === 3 && e.fare === 60 && e.completedAt === 123
        && d.requestId === '' && d.fare === 0 && d.completedAt === 0;
    })());
  check('recordEarning appends a done trip once (dedupe by requestId)',
    (() => {
      const st = logic.emptyState();
      st.captains = [{ id: 'cap-1', number: 1, name: 'A', phone: '01001112222' }];
      const req = { id: 'req-earn', status: 'done', assignedCaptain: 1, price: 60, endedAt: 1000 };
      const ok = logic.recordEarning(st, req, 2000);
      const again = logic.recordEarning(st, req, 2000);
      return ok === true && again === false && st.earnings.length === 1
        && st.earnings[0].fare === 60 && st.earnings[0].number === 1
        && st.earnings[0].captainId === 'cap-1' && st.earnings[0].completedAt === 1000;
    })());
  check('recordEarning ignores cancelled / waiting / no captain / free trips',
    (() => {
      const st = logic.emptyState();
      st.captains = [{ id: 'cap-1', number: 1, name: 'A', phone: '01001112222' }];
      const now = Date.now();
      const a = logic.recordEarning(st, { id: 'r1', status: 'cancelled', assignedCaptain: 1, price: 60 }, now);
      const b = logic.recordEarning(st, { id: 'r2', status: 'accepted', assignedCaptain: 1, price: 60 }, now);
      const c = logic.recordEarning(st, { id: 'r3', status: 'done', assignedCaptain: 0, price: 60 }, now);
      const d = logic.recordEarning(st, { id: 'r4', status: 'done', assignedCaptain: 1, price: 0 }, now);
      return a === false && b === false && c === false && d === false && st.earnings.length === 0;
    })());
  check('pruneEarnings drops entries older than 60 days',
    (() => {
      const st = logic.emptyState();
      const now = Date.now();
      const day = 24 * 3600 * 1000;
      st.earnings = [
        { requestId: 'old', captainId: 'c1', number: 1, fare: 10, completedAt: now - 61 * day },
        { requestId: 'kept', captainId: 'c1', number: 1, fare: 20, completedAt: now - 59 * day },
      ];
      logic.pruneEarnings(st, now);
      return st.earnings.length === 1 && st.earnings[0].requestId === 'kept';
    })());
  check('syncEarnings backfills done trips + prunes old ones',
    (() => {
      const st = logic.emptyState();
      st.captains = [{ id: 'cap-1', number: 1, name: 'A', phone: '01001112222' }];
      const now = Date.now();
      const day = 24 * 3600 * 1000;
      st.requests = [
        { id: 'r-done', status: 'done', assignedCaptain: 1, price: 50, endedAt: now - day, createdAt: now - day },
        { id: 'r-cancel', status: 'cancelled', assignedCaptain: 1, price: 50, endedAt: now - day },
        { id: 'r-live', status: 'accepted', assignedCaptain: 1, price: 50 },
      ];
      st.earnings = [{ requestId: 'r-old', captainId: 'c1', number: 1, fare: 5, completedAt: now - 61 * day }];
      logic.syncEarnings(st, now);
      return st.earnings.length === 1 && st.earnings[0].requestId === 'r-done'
        && st.earnings[0].fare === 50 && st.earnings[0].completedAt === now - day;
    })());
  check('emptyState has earnings []; old state without earnings -> []; publicState carries them',
    logic.emptyState().earnings.length === 0
    && logic.normalizeState({}).earnings.length === 0
    && logic.publicState(logic.normalizeState({ earnings: [
      { requestId: 'r1', captainId: 'c1', number: 1, fare: 60, completedAt: 1000 },
    ] })).earnings.length === 1);
  check('publicCaptain strips profilePhotoUri too (v2.5.5)',
    logic.publicCaptain({ id: 'x', profilePhotoUri: 'profile://p', facePhotoUri: 'face://f', idPhotoUri: 'id://i' }).profilePhotoUri === ''
    && logic.normalizeCaptain({ id: 'x', profilePhotoUri: 'profile://p' }).profilePhotoUri === 'profile://p');

  // ---- v2.5.5 return-fee surcharge: pure logic (Adam 2026-11-29
  // 17:15, gate corrected 17:23 + 17:25 FINAL) ----
  // "Near" = approved + available + not suspended + not expired +
  // GPS within NEAR_KM (3 km) of the pickup. Rejection or busyness
  // does NOT cancel a near captain's existence. The 5 minutes are
  // CONTINUOUS absence (noNearSince, stamped by tick() when no
  // near captain exists, reset to 0 whenever one exists). The offer
  // ALSO needs the request to have GPS and at least one
  // offer-eligible captain (assignNext filter) — zero eligible
  // captains -> never. Pickup GPS: (30.0, 31.0); 0.01 deg lat
  // ~1.11 km, so lat 30.027 ~ 3.0 km (borderline far) and 30.026
  // ~ 2.89 km (near).
  const mkSurchargeState = (captains) => ({
    captains: (captains || []).map((c) => ({
      number: c.number, status: c.status || 'approved', available: c.available !== false,
      suspended: !!c.suspended, lat: c.lat || 0, lng: c.lng || 0,
      trialEndsAt: c.trialEndsAt === undefined ? Date.now() + logic.TRIAL_MS : c.trialEndsAt,
      subscribedUntil: 0,
    })),
    requests: [],
    complaints: [],
    adminHash: ADMIN,
    updatedAt: 0,
  });
  const farCap = { number: 1, lat: 30.5, lng: 31.5 }; // ~55 km away
  const nearCap = { number: 2, lat: 30.026, lng: 31.0 }; // ~2.9 km — near
  const farCap2 = { number: 3, lat: 30.5, lng: 31.0 }; // ~55 km away
  const mkSurchargeReq = (id, extra) => logic.normalizeReq(Object.assign(
    { id, status: 'waiting', pickupLat: 30.0, pickupLng: 31.0, price: 30, createdAt: Date.now() - 10 * 60 * 1000 },
    extra || {}));
  check('normalizeReq: basePrice defaults to price; surcharge fields default 0/false',
    (() => {
      const r = logic.normalizeReq({ id: 'x', price: 30 });
      return r.basePrice === 30 && r.surcharge === 0 && r.surchargeOffered === false
        && r.surchargeAt === 0 && r.surchargeDeclined === false && r.noNearSince === 0;
    })());
  check('hasNearCaptain: near captain exists (rejection does NOT cancel him)',
    (() => {
      const s = mkSurchargeState([nearCap]);
      const r = mkSurchargeReq('r-near', { rejectedBy: '2' });
      return logic.hasNearCaptain(s, r, Date.now()) === true;
    })());
  check('hasNearCaptain: busy near captain still counts as near',
    (() => {
      const s = mkSurchargeState([nearCap]);
      s.requests.push(logic.normalizeReq({ id: 'other', status: 'accepted', assignedCaptain: 2 }));
      const r = mkSurchargeReq('r-busy');
      return logic.hasNearCaptain(s, r, Date.now()) === true;
    })());
  check('hasNearCaptain: far captains only -> false; no-GPS captain never near; suspended/expired/offline never near',
    (() => {
      const now = Date.now();
      const sFar = mkSurchargeState([farCap, farCap2]);
      const sNoGps = mkSurchargeState([{ number: 4 }]);
      const sSusp = mkSurchargeState([Object.assign({}, nearCap, { suspended: true })]);
      const sExp = mkSurchargeState([Object.assign({}, nearCap, { trialEndsAt: now - 1000 })]);
      const sOff = mkSurchargeState([Object.assign({}, nearCap, { available: false })]);
      const r = mkSurchargeReq('r-x');
      return logic.hasNearCaptain(sFar, r, now) === false
        && logic.hasNearCaptain(sNoGps, r, now) === false
        && logic.hasNearCaptain(sSusp, r, now) === false
        && logic.hasNearCaptain(sExp, r, now) === false
        && logic.hasNearCaptain(sOff, r, now) === false
        && logic.hasNearCaptain(sFar, mkSurchargeReq('r-nogps', { pickupLat: 0, pickupLng: 0 }), now) === false;
    })());
  check('(a) captains exist but all far for 5 continuous minutes -> surcharge offered, price unchanged',
    (() => {
      const now = Date.now();
      const s = mkSurchargeState([farCap, farCap2]);
      const r = mkSurchargeReq('r-far');
      s.requests.push(r);
      logic.tick(s, now); // stamps noNearSince = now
      if (r.noNearSince !== now || r.surchargeOffered) return false;
      logic.tick(s, now + 4 * 60 * 1000 + 59000); // 4:59 — not yet
      if (r.surchargeOffered) return false;
      logic.tick(s, now + 5 * 60 * 1000); // 5:00 continuous
      return r.surchargeOffered === true && r.surchargeAt === now + 5 * 60 * 1000 && r.price === 30;
    })());
  check('(b) zero eligible captains -> NO surcharge ever, however long the wait',
    (() => {
      const now = Date.now();
      const s = mkSurchargeState([]); // nobody at all
      const r = mkSurchargeReq('r-none');
      s.requests.push(r);
      logic.tick(s, now + 30 * 60 * 1000);
      return r.surchargeOffered === false && r.noNearSince === now + 30 * 60 * 1000;
    })());
  check('(b2) zero eligible because the only captain is suspended -> no surcharge',
    (() => {
      const now = Date.now();
      const s = mkSurchargeState([Object.assign({}, farCap, { suspended: true })]);
      const r = mkSurchargeReq('r-susp');
      s.requests.push(r);
      logic.tick(s, now + 30 * 60 * 1000);
      return r.surchargeOffered === false;
    })());
  check('(c) near captain exists and REJECTED the request -> no surcharge (normal)',
    (() => {
      const now = Date.now();
      const s = mkSurchargeState([nearCap, farCap2]);
      const r = mkSurchargeReq('r-rej', { rejectedBy: '2' });
      s.requests.push(r);
      logic.tick(s, now + 30 * 60 * 1000);
      return r.surchargeOffered === false && r.noNearSince === 0;
    })());
  check('(c2) near captain goes offline -> clock starts; 5 continuous minutes later the surcharge appears',
    (() => {
      const now = Date.now();
      const s = mkSurchargeState([nearCap, farCap2]);
      const r = mkSurchargeReq('r-off', { rejectedBy: '2' });
      s.requests.push(r);
      logic.tick(s, now);
      if (r.noNearSince !== 0 || r.surchargeOffered) return false;
      s.captains[0].available = false; // the near captain goes offline
      logic.tick(s, now + 1000); // noNearSince stamped
      if (r.noNearSince !== now + 1000) return false;
      logic.tick(s, now + 1000 + 5 * 60 * 1000);
      return r.surchargeOffered === true;
    })());
  check('(c3) a near captain appears mid-wait -> the clock resets to 0',
    (() => {
      const now = Date.now();
      const s = mkSurchargeState([farCap]);
      const r = mkSurchargeReq('r-reset');
      s.requests.push(r);
      logic.tick(s, now); // noNearSince = now
      s.captains.push({ number: 9, status: 'approved', available: true, suspended: false, lat: 30.026, lng: 31.0, trialEndsAt: now + logic.TRIAL_MS, subscribedUntil: 0 });
      logic.tick(s, now + 2 * 60 * 1000);
      return r.noNearSince === 0 && r.surchargeOffered === false;
    })());
  check('no GPS on the request -> no surcharge, and noNearSince stays 0',
    (() => {
      const now = Date.now();
      const s = mkSurchargeState([farCap]);
      const r = mkSurchargeReq('r-nogps', { pickupLat: 0, pickupLng: 0 });
      s.requests.push(r);
      logic.tick(s, now + 30 * 60 * 1000);
      return r.surchargeOffered === false && r.noNearSince === 0;
    })());
  check('done/cancelled requests never get the offer and their clock is cleared',
    (() => {
      const now = Date.now();
      const s = mkSurchargeState([farCap]);
      const r = logic.normalizeReq({ id: 'r-done', status: 'done', pickupLat: 30.0, pickupLng: 31.0, price: 30, noNearSince: now - 10 * 60 * 1000 });
      s.requests.push(r);
      logic.tick(s, now);
      return r.surchargeOffered === false && r.noNearSince === 0;
    })());
}

// ---------------- (B) live HTTP ----------------
async function httpTests() {
  console.log('\n[http] live tests against test/serve.cjs on :' + PORT);

  // health
  let r = await get('/api/health');
  check('health ok + mode memory', r.status === 200 && r.data.ok === true && r.data.mode === 'memory', r.data);
  r = await encGet('/api/state');
  check('state starts empty', r.status === 200 && r.data.state.captains.length === 0 && r.data.state.requests.length === 0, r.data);
  check('state starts with the 5 default zones + subscriptionPrice 0',
    r.data.state.zones.length === 5 &&
    r.data.state.zones[0].name === 'الداون تاون' && r.data.state.zones[0].price === 15 &&
    r.data.state.zones[4].name === 'مساكن الجيش' && r.data.state.zones[4].price === 60 &&
    !r.data.state.zones.some((z) => z.name.includes('برج العرب')) &&
    r.data.state.subscriptionPrice === 0, r.data.state);
  r = await post('/api/state', {});
  check('POST /api/state -> 405', r.status === 405, r.status);
  r = await post('/api/action', { action: 'nope' });
  check('plain (unenveloped) POST /api/action -> 400 bad_envelope', r.status === 400 && r.data.error === 'bad_envelope', r.data);
  r = await post('/api/action', crypto.encryptEnvelope(JSON.stringify({ action: 'nope' })));
  check('unknown action -> 400 (enveloped)', r.status === 400 && decryptResponse(r.data).error === 'unknown_action', r.data);

  // v2.5.4: the two test JPEGs are defined up here (they used to
  // live in the idphoto section below) because the approve gate
  // needs photos uploaded BEFORE the first approve.
  const tinyJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x02, 0x03]).toString('base64');
  const faceJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x09, 0x08, 0x07]).toString('base64');
  async function uploadBothPhotos(captainId) {
    let u = await encPost('/api/idphoto', { captainId, data: tinyJpeg });
    if (u.status !== 200 || u.data.ok !== true) throw new Error('ID photo upload failed for ' + captainId);
    u = await encPost('/api/idphoto', { captainId, data: faceJpeg, kind: 'face' });
    if (u.status !== 200 || u.data.ok !== true) throw new Error('face photo upload failed for ' + captainId);
  }

  // --- register + dedupe by phone ---
  r = await action({ action: 'register', captain: { id: 'cap-a', name: 'Ahmed', phone: '+20 100 111 2222' } });
  check('register Ahmed', r.status === 200 && r.data.ok === true && r.data.id === 'cap-a', r.data);
  const idA = r.data.id;
  r = await action({ action: 'register', captain: { id: 'cap-a2', name: 'Ahmed2', phone: '0100 111-2222' } });
  let st = await getState();
  check('register same phone twice = one record', st.captains.length === 1, st.captains.length);
  check('dedupe kept the newest pending id', r.data.id === 'cap-a2', r.data.id);
  const keptAId = r.data.id;

  // --- v2.1 rules acceptance: kept by normalizeCaptain, visible in state ---
  r = await action({ action: 'register', captain: { id: 'cap-rules', name: 'Ruled', phone: '01005556666', acceptedRules: true, rulesAcceptedAt: 1795000000000 } });
  check('register with rules acceptance -> 200', r.status === 200 && r.data.ok === true, r.data);
  st = await getState();
  const ruled = st.captains.find((c) => c.id === 'cap-rules');
  check('rules acceptance survives the server round-trip',
    ruled && ruled.acceptedRules === true && ruled.rulesAcceptedAt === 1795000000000, ruled);
  // Re-register the same phone WITHOUT acceptance: the merged record
  // must keep the acceptance (dedupe merge, like the client Store).
  r = await action({ action: 'register', captain: { id: 'cap-rules2', name: 'Ruled2', phone: '01005556666' } });
  st = await getState();
  const ruledMerged = st.captains.filter((c) => c.phone === '01005556666');
  check('re-register same phone = still one record', ruledMerged.length === 1, ruledMerged.length);
  check('merged record keeps rules acceptance',
    ruledMerged[0] && ruledMerged[0].acceptedRules === true
      && ruledMerged[0].rulesAcceptedAt === 1795000000000, ruledMerged[0]);
  // A captain registered without the fields defaults to not accepted.
  const ahmed = st.captains.find((c) => c.id === keptAId);
  check('old record without the fields defaults to acceptedRules=false',
    ahmed && ahmed.acceptedRules === false && ahmed.rulesAcceptedAt === 0, ahmed);

  // --- approve: smallest free number ---
  // v2.5.4: approval needs the ID photo AND the face photo
  // together, so Ahmed's photos go up before his approve (the
  // gate tests themselves live at the end, on a fresh captain).
  await uploadBothPhotos(keptAId);
  r = await action({ action: 'approve', captainId: keptAId, adminHash: WRONG_HASH });
  check('approve wrong hash -> 401', r.status === 401, r.status);
  r = await action({ action: 'approve', captainId: keptAId, adminHash: ADMIN });
  check('approve Ahmed -> number 1', r.status === 200 && r.data.number === 1, r.data);
  check('approve starts the 7-day trial (trialEndsAt ≈ now + 7d)',
    typeof r.data.trialEndsAt === 'number' &&
    r.data.trialEndsAt > Date.now() + 6 * 24 * 3600 * 1000 &&
    r.data.trialEndsAt <= Date.now() + 7 * 24 * 3600 * 1000 + 60000, r.data);
  st = await getState();
  check('approved captain in state carries trialEndsAt + subscribedUntil 0',
    capByNumber(st, 1).trialEndsAt > 0 && capByNumber(st, 1).subscribedUntil === 0, capByNumber(st, 1));
  r = await action({ action: 'approve', captainId: keptAId, adminHash: ADMIN });
  check('approve already-approved -> 400 not_pending', r.status === 400 && r.data.error === 'not_pending', r.data);
  // Re-registering the same phone after approval returns the approved record, no new number.
  r = await action({ action: 'register', captain: { id: 'cap-a3', name: 'Ahmed3', phone: '01001112222' } });
  check('re-register approved phone returns same record', r.data.id === keptAId, r.data.id);
  st = await getState();
  // (cap-rules from the v2.1 section above is also registered, so the
  // total is 2 — check Ahmed's phone specifically, not the total.)
  check('still one record for Ahmed, still #1',
    st.captains.filter((c) => logic.normalizePhone(c.phone) === '01001112222').length === 1
      && capByNumber(st, 1).id === keptAId, st.captains);

  // --- two more captains ---
  await action({ action: 'register', captain: { id: 'cap-b', name: 'Mohamed', phone: '01002223333' } });
  await action({ action: 'register', captain: { id: 'cap-c', name: 'Karim', phone: '01003334444' } });
  await uploadBothPhotos('cap-b');
  await uploadBothPhotos('cap-c');
  r = await action({ action: 'approve', captainId: 'cap-b', adminHash: ADMIN });
  check('approve Mohamed -> number 2', r.data.number === 2, r.data);
  r = await action({ action: 'approve', captainId: 'cap-c', adminHash: ADMIN });
  check('approve Karim -> number 3', r.data.number === 3, r.data);

  // Locations: pickup (30.0, 31.0); #2 nearest, #1 far, #3 no GPS.
  await action({ action: 'setLocation', number: 1, lat: 30.5, lng: 31.5 });
  await action({ action: 'setLocation', number: 2, lat: 30.01, lng: 31.01 });
  r = await action({ action: 'setLocation', number: 99, lat: 1, lng: 1 });
  check('setLocation unknown number -> 404', r.status === 404, r.status);

  // --- create -> offered to nearest ---
  const req1 = {
    id: 'req-1', customerName: 'Ayman', customerPhone: '01009998888',
    pickup: 'موقعي الحالي', pickupLat: 30.0, pickupLng: 31.0,
    destination: 'الجامعة', price: 60, payment: 'cash', status: 'waiting',
    createdAt: Date.now(),
  };
  r = await action({ action: 'create', req: req1 });
  check('create -> offered to nearest (#2)', r.status === 200 && r.data.req.status === 'offered' && r.data.req.assignedCaptain === 2, r.data.req);
  r = await action({ action: 'create', req: req1 });
  st = await getState();
  check('create idempotent: same id twice = 1 request', st.requests.filter((x) => x.id === 'req-1').length === 1, st.requests.length);

  // --- 30s timeout -> next captain (via save + lazy tick on GET /api/state) ---
  st = await getState();
  let cur = reqById(st, 'req-1');
  await action({ action: 'save', req: { ...cur, assignedAt: Date.now() - 31000 } });
  st = await getState(); // lazy tick
  cur = reqById(st, 'req-1');
  check('30s timeout -> offered to #1, rejectedBy=2', cur.status === 'offered' && cur.assignedCaptain === 1 && cur.rejectedBy === '2', cur);
  await action({ action: 'save', req: { ...cur, assignedAt: Date.now() - 31000 } });
  st = await getState();
  cur = reqById(st, 'req-1');
  check('2nd timeout -> offered to #3 (no GPS, number order)', cur.status === 'offered' && cur.assignedCaptain === 3 && cur.rejectedBy === '2,1', cur);
  await action({ action: 'save', req: { ...cur, assignedAt: Date.now() - 31000 } });
  st = await getState();
  cur = reqById(st, 'req-1');
  check('queue exhausted -> waiting + retryAt', cur.status === 'waiting' && cur.assignedCaptain === 0 && cur.retryAt > Date.now(), cur);

  // --- retry round ---
  await action({ action: 'save', req: { ...cur, retryAt: Date.now() - 1000 } });
  st = await getState();
  cur = reqById(st, 'req-1');
  check('retry round re-offers nearest (#2), rejectedBy cleared', cur.status === 'offered' && cur.assignedCaptain === 2 && cur.rejectedBy === '', cur);

  // --- assignNext action (manual re-offer) ---
  r = await action({ action: 'assignNext', id: 'req-1' });
  check('assignNext action re-offers', r.status === 200 && r.data.req.status === 'offered', r.data);

  // --- cancel never retries ---
  r = await action({ action: 'cancel', requestId: 'req-1', by: 'customer', reason: 'changed my mind' });
  check('cancel ok', r.status === 200 && r.data.ok === true && r.data.req.status === 'cancelled' && r.data.req.assignedCaptain === 0 && r.data.req.retryAt === 0, r.data.req);
  st = await getState();
  cur = reqById(st, 'req-1');
  await action({ action: 'save', req: { ...cur, retryAt: Date.now() - 1000 } });
  st = await getState();
  cur = reqById(st, 'req-1');
  check('cancelled request never retries', cur.status === 'cancelled', cur);
  r = await action({ action: 'cancel', requestId: 'req-1', by: 'customer', reason: 'again' });
  check('cancel a cancelled request -> ok:false not_cancellable', r.data.ok === false && r.data.reason === 'not_cancellable', r.data);
  r = await action({ action: 'assignNext', id: 'req-1' });
  check('assignNext on cancelled -> 400', r.status === 400, r.status);

  // --- rate once ---
  const req2 = {
    id: 'req-2', customerName: 'Sara', customerPhone: '01005556666',
    pickup: 'بيتي', pickupLat: 30.0, pickupLng: 31.0,
    destination: 'السوق', price: 40, payment: 'transfer', status: 'waiting', createdAt: Date.now(),
  };
  r = await action({ action: 'create', req: req2 });
  check('create req-2 offered', r.data.req.status === 'offered', r.data.req);
  const offered2 = r.data.req.assignedCaptain;
  r = await action({ action: 'rate', requestId: 'req-2', stars: 5, comment: 'great' });
  check('rate before done -> ok:false not_done', r.data.ok === false && r.data.reason === 'not_done', r.data);
  st = await getState();
  cur = reqById(st, 'req-2');
  await action({ action: 'save', req: { ...cur, status: 'accepted' } });
  await action({ action: 'save', req: { ...cur, status: 'done' } });
  r = await action({ action: 'rate', requestId: 'req-2', stars: 5, comment: 'great trip' });
  check('rate done trip ok', r.status === 200 && r.data.ok === true && r.data.req.rating === 5, r.data);
  st = await getState();
  const ratedCap = capByNumber(st, offered2);
  check('captain ratingSum/ratingCount updated', ratedCap.ratingSum === 5 && ratedCap.ratingCount === 1, ratedCap);
  r = await action({ action: 'rate', requestId: 'req-2', stars: 4, comment: 'again' });
  check('rate twice -> ok:false already_rated', r.data.ok === false && r.data.reason === 'already_rated', r.data);
  r = await action({ action: 'rate', requestId: 'req-2', stars: 9 });
  check('rate invalid stars -> ok:false invalid_stars', r.data.ok === false && r.data.reason === 'invalid_stars', r.data);

  // --- v2.5: customers — registerCustomer + create upsert + rateCustomer ---
  r = await action({ action: 'registerCustomer', customer: { phone: '+20 100 222 3333', name: 'Mona' } });
  check('registerCustomer ok, phone normalised', r.status === 200 && r.data.ok === true && r.data.customer.phone === '01002223333', r.data);
  st = await getState();
  check('registerCustomer visible in state.customers, photo stripped',
    st.customers.some((c) => c.phone === '01002223333' && c.name === 'Mona' && c.facePhotoUri === ''), st.customers);
  r = await action({ action: 'registerCustomer', customer: { phone: '0100 222-3333', name: 'Mona Ali' } });
  st = await getState();
  check('registerCustomer same phone twice = one record, newer name wins',
    st.customers.filter((c) => c.phone === '01002223333').length === 1
    && st.customers.find((c) => c.phone === '01002223333').name === 'Mona Ali', st.customers);
  r = await action({ action: 'registerCustomer', customer: { phone: '', name: 'Nobody' } });
  check('registerCustomer empty phone -> 400 invalid_customer', r.status === 400 && r.data.error === 'invalid_customer', r.data);

  const reqCust = {
    id: 'req-cust', customerName: 'Laila', customerPhone: '01003334444',
    pickup: 'بيتي', pickupLat: 30.0, pickupLng: 31.0,
    destination: 'السوق', price: 30, payment: 'cash', status: 'waiting', createdAt: Date.now(),
  };
  r = await action({ action: 'create', req: reqCust });
  check('create req-3 offered', r.data.req.status === 'offered', r.data.req);
  const offered3 = r.data.req.assignedCaptain;
  st = await getState();
  check('create upserts the customer stub (name + phone, no rating yet)',
    st.customers.some((c) => c.phone === '01003334444' && c.name === 'Laila' && c.ratingCount === 0), st.customers);
  r = await action({ action: 'rateCustomer', requestId: 'req-cust', stars: 4, comment: 'هادية' });
  check('rateCustomer before done -> ok:false not_done', r.data.ok === false && r.data.reason === 'not_done', r.data);
  st = await getState();
  let cur3 = reqById(st, 'req-cust');
  const capBefore = capByNumber(st, offered3);
  const capRatingBefore = capBefore ? capBefore.ratingSum + '/' + capBefore.ratingCount : '?';
  await action({ action: 'save', req: { ...cur3, status: 'accepted' } });
  await action({ action: 'save', req: { ...cur3, status: 'done' } });
  r = await action({ action: 'rateCustomer', requestId: 'req-cust', stars: 4, comment: 'هادية' });
  check('rateCustomer done trip ok', r.status === 200 && r.data.ok === true && r.data.req.customerRating === 4, r.data);
  st = await getState();
  const ratedCust = st.customers.find((c) => c.phone === '01003334444');
  check('customer ratingSum/ratingCount updated', ratedCust && ratedCust.ratingSum === 4 && ratedCust.ratingCount === 1, ratedCust);
  const capAfter = capByNumber(st, offered3);
  check('rateCustomer does NOT touch the captain rating',
    (capAfter ? capAfter.ratingSum + '/' + capAfter.ratingCount : '?') === capRatingBefore, capAfter);
  check('rateCustomer does NOT set the captain-side rating', reqById(st, 'req-cust').rating === 0, reqById(st, 'req-cust'));
  r = await action({ action: 'rateCustomer', requestId: 'req-cust', stars: 5 });
  check('rateCustomer twice -> ok:false already_rated', r.data.ok === false && r.data.reason === 'already_rated', r.data);
  r = await action({ action: 'rateCustomer', requestId: 'req-cust', stars: 9 });
  check('rateCustomer invalid stars -> ok:false invalid_stars', r.data.ok === false && r.data.reason === 'invalid_stars', r.data);
  r = await action({ action: 'rateCustomer', requestId: 'req-nope', stars: 5 });
  check('rateCustomer unknown request -> 404', r.status === 404, r.status);
  r = await action({ action: 'rate', requestId: 'req-cust', stars: 5, comment: 'تمام' });
  check('rate captain after rateCustomer ok, both ratings present',
    r.data.ok === true && r.data.req.rating === 5 && r.data.req.customerRating === 4, r.data);

  // --- v2.4 trip chat: messages inside the request, via the envelope ---
  const reqChat = {
    id: 'req-chat', customerName: 'Omar', customerPhone: '01001110000',
    pickup: 'بيتي', pickupLat: 30.0, pickupLng: 31.0,
    destination: 'المحطة', price: 45, payment: 'cash', status: 'waiting', createdAt: Date.now(),
  };
  r = await action({ action: 'create', req: reqChat });
  check('create req-chat offered', r.data.req.status === 'offered', r.data.req);
  r = await action({ action: 'chat', requestId: 'req-chat', from: 'customer', text: 'أنا عند الباب' });
  check('chat on an offered request -> 400 not_accepted', r.status === 400 && r.data.error === 'not_accepted', r.data);
  st = await getState();
  cur = reqById(st, 'req-chat');
  await action({ action: 'save', req: { ...cur, status: 'accepted' } });
  r = await action({ action: 'chat', requestId: 'no-such-req', from: 'customer', text: 'hi' });
  check('chat on an unknown request -> 404 not_found', r.status === 404 && r.data.error === 'not_found', r.data);
  r = await action({ action: 'chat', requestId: 'req-chat', from: 'customer', text: '' });
  check('chat empty text -> 400 invalid_message', r.status === 400 && r.data.error === 'invalid_message', r.data);
  r = await action({ action: 'chat', requestId: 'req-chat', from: 'customer', text: '   ' });
  check('chat blank text -> 400 invalid_message', r.status === 400 && r.data.error === 'invalid_message', r.data);
  r = await action({ action: 'chat', requestId: 'req-chat', from: 'customer', text: 'x'.repeat(201) });
  check('chat 201 chars -> 400 invalid_message', r.status === 400 && r.data.error === 'invalid_message', r.data);
  r = await action({ action: 'chat', requestId: 'req-chat', from: 'admin', text: 'hi' });
  check('chat bad sender -> 400 invalid_sender', r.status === 400 && r.data.error === 'invalid_sender', r.data);
  r = await action({ action: 'chat', requestId: 'req-chat', from: 'customer', text: 'أنا عند الباب' });
  check('chat customer ok', r.status === 200 && r.data.ok === true && r.data.message.from === 'customer' && r.data.message.text === 'أنا عند الباب', r.data);
  r = await action({ action: 'chat', requestId: 'req-chat', from: 'captain', text: '  جاي لك في 5 دقايق  ' });
  check('chat captain ok (trimmed)', r.status === 200 && r.data.message.text === 'جاي لك في 5 دقايق', r.data);
  st = await getState();
  cur = reqById(st, 'req-chat');
  check('chat: both messages ride in /api/state, in order',
    cur.messages.length === 2 && cur.messages[0].from === 'customer' && cur.messages[1].from === 'captain', cur.messages);
  r = await action({ action: 'chat', requestId: 'req-chat', from: 'customer', text: 'y'.repeat(200) });
  check('chat exactly 200 chars accepted', r.status === 200 && r.data.ok === true, r.data);
  // Trip over -> no more chat.
  st = await getState();
  cur = reqById(st, 'req-chat');
  await action({ action: 'save', req: { ...cur, status: 'done' } });
  r = await action({ action: 'chat', requestId: 'req-chat', from: 'customer', text: 'bye' });
  check('chat after done -> 400 not_accepted', r.status === 400 && r.data.error === 'not_accepted', r.data);
  st = await getState();
  check('chat: messages survive the done save (history kept)',
    reqById(st, 'req-chat').messages.length === 3, reqById(st, 'req-chat').messages);
  check('chat: ending the trip stamps endedAt',
    reqById(st, 'req-chat').endedAt > 0, reqById(st, 'req-chat'));

  // --- v2.4 refinement: 15-minute chat retention after the trip ends ---
  st = await getState();
  cur = reqById(st, 'req-chat');
  await action({ action: 'save', req: { ...cur, endedAt: Date.now() - 5 * 60 * 1000 } });
  st = await getState();
  check('chat: messages kept 5min after the trip ended',
    reqById(st, 'req-chat').messages.length === 3, reqById(st, 'req-chat').messages);
  st = await getState();
  cur = reqById(st, 'req-chat');
  await action({ action: 'save', req: { ...cur, endedAt: Date.now() - 16 * 60 * 1000 } });
  st = await getState(); // lazy tick wipes them
  check('chat: messages wiped >15min after the trip ended (tick)',
    reqById(st, 'req-chat').messages.length === 0, reqById(st, 'req-chat').messages);
  // Cancel stamps endedAt too.
  const reqCx = {
    id: 'req-chat-cancel', customerName: 'Laila', customerPhone: '01002223333',
    pickup: 'بيتي', pickupLat: 30.0, pickupLng: 31.0,
    destination: 'السوق', price: 30, payment: 'cash', status: 'waiting', createdAt: Date.now(),
  };
  r = await action({ action: 'create', req: reqCx });
  check('create req-chat-cancel offered', r.data.req.status === 'offered', r.data.req);
  r = await action({ action: 'cancel', requestId: 'req-chat-cancel', by: 'customer', reason: 'test' });
  check('cancel req-chat-cancel ok', r.status === 200 && r.data.ok === true, r.data);
  st = await getState();
  check('cancel stamps endedAt (chat retention starts at cancel)',
    reqById(st, 'req-chat-cancel').endedAt > 0, reqById(st, 'req-chat-cancel'));

  // --- delete frees the number; approve grants smallest free ---
  r = await action({ action: 'delete', captainId: 'cap-c', adminHash: WRONG_HASH });
  check('delete wrong hash -> 401', r.status === 401, r.status);
  r = await action({ action: 'delete', captainId: 'cap-c', adminHash: ADMIN });
  check('delete #3 ok', r.status === 200 && r.data.ok === true, r.data);
  await action({ action: 'register', captain: { id: 'cap-d', name: 'Omar', phone: '01004445555' } });
  await uploadBothPhotos('cap-d');
  r = await action({ action: 'approve', captainId: 'cap-d', adminHash: ADMIN });
  check('approve after delete reuses smallest free number (3)', r.data.number === 3, r.data);

  // --- suspend blocks offers ---
  // Make #1 the nearest, then suspend him: the next request must NOT go to #1.
  await action({ action: 'setLocation', number: 1, lat: 30.001, lng: 31.001 });
  await action({ action: 'setLocation', number: 2, lat: 30.5, lng: 31.5 });
  r = await action({ action: 'suspend', number: 1, suspended: true, adminHash: ADMIN });
  check('suspend #1 ok', r.status === 200 && r.data.ok === true, r.data);
  st = await getState();
  check('suspended captain available=false', capByNumber(st, 1).available === false && capByNumber(st, 1).suspended === true, capByNumber(st, 1));
  r = await action({ action: 'setAvailable', number: 1, available: true });
  check('suspended captain cannot re-enable himself', r.data.ok === true && r.data.available === false, r.data);
  const req3 = {
    id: 'req-3', customerName: 'Ali', customerPhone: '01007778888',
    pickup: 'موقعي', pickupLat: 30.0, pickupLng: 31.0,
    destination: 'المحطة', price: 50, payment: 'cash', status: 'waiting', createdAt: Date.now(),
  };
  r = await action({ action: 'create', req: req3 });
  check('suspended captain gets no offer', r.data.req.status === 'offered' && r.data.req.assignedCaptain !== 1, r.data.req);
  r = await action({ action: 'suspend', number: 1, suspended: false, adminHash: ADMIN });
  check('unsuspend #1 ok', r.status === 200 && r.data.ok === true, r.data);
  r = await action({ action: 'setAvailable', number: 1, available: true });
  check('unsuspended captain can go available again', r.data.available === true, r.data);
  // Clean up: cancel req-3 so it stops occupying its captain.
  await action({ action: 'cancel', requestId: 'req-cust', by: 'customer', reason: 'test cleanup' });

  // --- reject flow ---
  await action({ action: 'register', captain: { id: 'cap-e', name: 'Bad', phone: '01006667777' } });
  r = await action({ action: 'reject', captainId: 'cap-e', reason: 'bad id photo', adminHash: ADMIN });
  check('reject pending captain ok', r.status === 200 && r.data.ok === true, r.data);
  st = await getState();
  const rej = st.captains.find((c) => c.id === 'cap-e');
  check('rejected captain recorded', rej && rej.status === 'rejected' && rej.rejectReason === 'bad id photo', rej);

  // --- complaints ---
  const comp = {
    id: 'comp-1', captainNumber: 2, captainName: 'Mohamed', customerName: 'Sara',
    customerPhone: '01005556666', requestId: 'req-2', destination: 'السوق',
    price: 40, payment: 'transfer', reason: 'late', details: 'very late', createdAt: Date.now(), status: 'new',
  };
  r = await action({ action: 'complaint', complaint: comp });
  check('complaint append ok', r.status === 200 && r.data.ok === true, r.data);
  r = await action({ action: 'complaint', complaint: comp });
  st = await getState();
  check('complaint dedupe by id', st.complaints.filter((c) => c.id === 'comp-1').length === 1, st.complaints.length);
  r = await action({ action: 'complaintStatus', id: 'comp-1', status: 'warned', adminHash: WRONG_HASH });
  check('complaintStatus wrong hash -> 401', r.status === 401, r.status);
  r = await action({ action: 'complaintStatus', id: 'comp-1', status: 'warned', adminHash: ADMIN });
  check('complaintStatus warned ok', r.status === 200 && r.data.ok === true, r.data);
  st = await getState();
  check('complaint status updated', st.complaints.find((c) => c.id === 'comp-1').status === 'warned', st.complaints);
  r = await action({ action: 'complaintStatus', id: 'comp-1', status: 'bogus', adminHash: ADMIN });
  check('complaintStatus invalid status -> 400', r.status === 400, r.status);

  // --- checkAdmin / changeAdmin gating (changeAdmin tested last: it changes the hash) ---
  r = await action({ action: 'checkAdmin', hash: ADMIN });
  check('checkAdmin correct -> ok:true', r.status === 200 && r.data.ok === true, r.data);
  r = await action({ action: 'checkAdmin', hash: WRONG_HASH });
  check('checkAdmin wrong -> ok:false', r.status === 200 && r.data.ok === false, r.data);
  r = await action({ action: 'changeAdmin', oldHash: WRONG_HASH, newHash: 'a'.repeat(64) });
  check('changeAdmin wrong old -> 401', r.status === 401, r.status);
  r = await action({ action: 'changeAdmin', oldHash: ADMIN, newHash: 'bad' });
  check('changeAdmin bad newHash -> 400', r.status === 400, r.status);

  // --- idphoto round-trip + oversize/invalid rejects ---
  // idPhotoUri must be "" in /api/state responses.
  st = await getState();
  check('state strips idPhotoUri to ""', st.captains.every((c) => c.idPhotoUri === ''), st.captains);
  // (tinyJpeg is defined at the top of httpTests — the approve
  // gate needs it before the first approve.)
  r = await encPost('/api/idphoto', { captainId: keptAId, data: tinyJpeg });
  check('idphoto upload ok', r.status === 200 && r.data.ok === true, r.data);
  r = await encGet('/api/idphoto?id=' + keptAId + '&adminHash=' + ADMIN);
  check('idphoto GET with admin hash returns data', r.status === 200 && r.data.ok === true && r.data.data === tinyJpeg, r.data);
  r = await encGet('/api/idphoto?id=' + keptAId + '&adminHash=' + WRONG_HASH);
  check('idphoto GET wrong hash -> 401', r.status === 401, r.status);
  r = await encGet('/api/idphoto?id=' + keptAId);
  check('idphoto GET missing hash -> 401', r.status === 401, r.status);
  r = await encGet('/api/idphoto?id=cap-unknown&adminHash=' + ADMIN);
  check('idphoto GET unknown captain -> 404', r.status === 404, r.status);
  const bigBuf = Buffer.alloc(260 * 1024, 0);
  bigBuf[0] = 0xff; bigBuf[1] = 0xd8; bigBuf[2] = 0xff;
  r = await encPost('/api/idphoto', { captainId: keptAId, data: bigBuf.toString('base64') });
  check('idphoto oversize (>250KB) -> 400', r.status === 400 && r.data.error === 'photo_too_large', r.data);
  const pngB64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString('base64');
  r = await encPost('/api/idphoto', { captainId: keptAId, data: pngB64 });
  check('idphoto non-JPEG -> 400 invalid_photo', r.status === 400 && r.data.error === 'invalid_photo', r.data);
  r = await encPost('/api/idphoto', { captainId: keptAId, data: '!!!not-base64!!!' });
  check('idphoto garbage base64 -> 400', r.status === 400, r.status);
  // Photo still intact after the rejected uploads.
  r = await encGet('/api/idphoto?id=' + keptAId + '&adminHash=' + ADMIN);
  check('idphoto intact after rejected uploads', r.status === 200 && r.data.data === tinyJpeg, r.status);

  // --- v2.4 face photo: same endpoint, separate key, kind "face" ---
  // (faceJpeg is defined at the top of httpTests.)
  // The face photo was already uploaded before approval (v2.5.4
  // gate), so GET returns it straight away — there is no
  // "before upload" state for this captain anymore.
  r = await encGet('/api/idphoto?id=' + keptAId + '&kind=face&adminHash=' + ADMIN);
  check('idphoto GET face returns the pre-approve upload', r.status === 200 && r.data.data === faceJpeg, r.data);
  r = await encPost('/api/idphoto', { captainId: keptAId, data: faceJpeg, kind: 'face' });
  check('idphoto face re-upload ok', r.status === 200 && r.data.ok === true, r.data);
  r = await encGet('/api/idphoto?id=' + keptAId + '&kind=face&adminHash=' + ADMIN);
  check('idphoto GET face returns face data', r.status === 200 && r.data.data === faceJpeg, r.data);
  // Separation: the ID photo is untouched by the face upload.
  r = await encGet('/api/idphoto?id=' + keptAId + '&adminHash=' + ADMIN);
  check('idphoto GET id still returns ID photo after face upload', r.status === 200 && r.data.data === tinyJpeg, r.status);
  r = await encGet('/api/idphoto?id=' + keptAId + '&kind=face&adminHash=' + WRONG_HASH);
  check('idphoto GET face wrong hash -> 401', r.status === 401, r.status);
  r = await encPost('/api/idphoto', { captainId: keptAId, data: tinyJpeg, kind: 'bogus' });
  check('idphoto bad kind -> 400 invalid_kind', r.status === 400 && r.data.error === 'invalid_kind', r.data);
  r = await encGet('/api/idphoto?id=' + keptAId + '&kind=bogus&adminHash=' + ADMIN);
  check('idphoto GET bad kind -> 400 invalid_kind', r.status === 400 && r.data.error === 'invalid_kind', r.data);
  // The state strips the face-photo field too.
  st = await getState();
  check('state strips facePhotoUri to ""', st.captains.every((c) => c.facePhotoUri === ''), st.captains);

  // --- v2.5 customer photo: same endpoint, separate key, kind "customer" ---
  const custPhone = '01002223333';
  r = await encGet('/api/idphoto?id=' + custPhone + '&kind=customer&adminHash=' + ADMIN);
  check('idphoto GET customer before upload -> 404', r.status === 404, r.status);
  const custJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x02, 0x03]).toString('base64');
  r = await encPost('/api/idphoto', { customerPhone: custPhone, data: custJpeg, kind: 'customer' });
  check('idphoto customer upload ok (customerPhone field)', r.status === 200 && r.data.ok === true, r.data);
  r = await encGet('/api/idphoto?id=' + custPhone + '&kind=customer&adminHash=' + ADMIN);
  check('idphoto GET customer returns customer data', r.status === 200 && r.data.data === custJpeg, r.data);
  // Separation: the customer photo is NOT the captain face photo
  // (same id) and NOT the captain ID photo.
  r = await encGet('/api/idphoto?id=' + custPhone + '&kind=face&adminHash=' + ADMIN);
  check('idphoto GET face for the customer phone -> 404', r.status === 404, r.status);
  r = await encGet('/api/idphoto?id=' + custPhone + '&adminHash=' + ADMIN);
  check('idphoto GET id for the customer phone -> 404', r.status === 404, r.status);
  // A captain face upload under the same id does not clobber the customer photo.
  r = await encPost('/api/idphoto', { captainId: custPhone, data: faceJpeg, kind: 'face' });
  check('idphoto face upload under same id ok', r.status === 200 && r.data.ok === true, r.data);
  r = await encGet('/api/idphoto?id=' + custPhone + '&kind=customer&adminHash=' + ADMIN);
  check('idphoto GET customer intact after face upload', r.status === 200 && r.data.data === custJpeg, r.data);

  // --- v2.5.1 customer photo delete (from "ملفي") ---
  r = await encPost('/api/idphoto', { customerPhone: custPhone, kind: 'customer', delete: true });
  check('idphoto customer delete ok, deleted 1', r.status === 200 && r.data.ok === true && r.data.deleted === 1, r.data);
  r = await encGet('/api/idphoto?id=' + custPhone + '&kind=customer&adminHash=' + ADMIN);
  check('idphoto GET customer after delete -> 404', r.status === 404, r.status);
  // Idempotent: deleting again still ok, deleted 0.
  r = await encPost('/api/idphoto', { customerPhone: custPhone, kind: 'customer', delete: true });
  check('idphoto customer delete again ok, deleted 0', r.status === 200 && r.data.ok === true && r.data.deleted === 0, r.data);
  // Delete is customer + captain-PROFILE only: the ID photo can
  // never be deleted through this endpoint (it is the approval
  // record) — and the captain photos that share the same id are
  // untouched by the customer delete above.
  r = await encPost('/api/idphoto', { captainId: keptAId, kind: 'id', delete: true });
  check('idphoto delete kind id -> 400 invalid_kind', r.status === 400 && r.data.error === 'invalid_kind', r.data);
  r = await encGet('/api/idphoto?id=' + keptAId + '&adminHash=' + ADMIN);
  check('idphoto ID photo intact after refused delete', r.status === 200 && r.data.data === tinyJpeg, r.status);

  // --- v2.5.5 captain photos split (Adam 2026-11-29 17:08 —
  // "دي حاجه ودي حاجه"): the VERIFICATION photo (kind "face")
  // is NEVER deletable anymore — like the ID photo, it is a
  // verification record (only deleting the captain removes it).
  // The separate PROFILE photo (kind "capprofile") IS deletable
  // from "ملفي" and never touches availability or approval.
  r = await encPost('/api/idphoto', { captainId: keptAId, kind: 'face', delete: true });
  check('idphoto face delete -> 400 invalid_kind (verification record)', r.status === 400 && r.data.error === 'invalid_kind', r.data);
  r = await encGet('/api/idphoto?id=' + keptAId + '&kind=face&adminHash=' + ADMIN);
  check('idphoto GET face intact after refused delete', r.status === 200 && r.data.data === faceJpeg, r.data);
  st = await getState();
  check('refused face delete keeps the captain available (v2.5.5)',
    capByNumber(st, 1).available === true, capByNumber(st, 1));
  // The ID photo is untouched by the refused face delete.
  r = await encGet('/api/idphoto?id=' + keptAId + '&adminHash=' + ADMIN);
  check('idphoto ID photo intact after refused face delete', r.status === 200 && r.data.data === tinyJpeg, r.data);
  // --- v2.5.5 captain PROFILE photo: same endpoint, separate key, kind "capprofile" ---
  r = await encGet('/api/idphoto?id=' + keptAId + '&kind=capprofile&adminHash=' + ADMIN);
  check('idphoto GET capprofile before upload -> 404', r.status === 404, r.status);
  const profJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x0a, 0x0b, 0x0c]).toString('base64');
  r = await encPost('/api/idphoto', { captainId: keptAId, data: profJpeg, kind: 'capprofile' });
  check('idphoto capprofile upload ok', r.status === 200 && r.data.ok === true, r.data);
  r = await encGet('/api/idphoto?id=' + keptAId + '&kind=capprofile&adminHash=' + ADMIN);
  check('idphoto GET capprofile returns profile data', r.status === 200 && r.data.data === profJpeg, r.data);
  // Separation: the profile photo is NOT the verification photo
  // and NOT the ID photo (same captain id, three keys).
  r = await encGet('/api/idphoto?id=' + keptAId + '&kind=face&adminHash=' + ADMIN);
  check('idphoto GET face intact after capprofile upload', r.status === 200 && r.data.data === faceJpeg, r.data);
  r = await encGet('/api/idphoto?id=' + keptAId + '&adminHash=' + ADMIN);
  check('idphoto GET id intact after capprofile upload', r.status === 200 && r.data.data === tinyJpeg, r.data);
  // The state strips the profile-photo field too.
  st = await getState();
  check('state strips profilePhotoUri to ""', st.captains.every((c) => c.profilePhotoUri === ''), st.captains);
  // Deleting the profile photo works, is idempotent, and never
  // touches availability or the verification photo.
  r = await encPost('/api/idphoto', { captainId: keptAId, kind: 'capprofile', delete: true });
  check('idphoto capprofile delete ok, deleted 1', r.status === 200 && r.data.ok === true && r.data.deleted === 1, r.data);
  r = await encGet('/api/idphoto?id=' + keptAId + '&kind=capprofile&adminHash=' + ADMIN);
  check('idphoto GET capprofile after delete -> 404', r.status === 404, r.status);
  st = await getState();
  check('capprofile delete keeps the captain available (v2.5.5)',
    capByNumber(st, 1).available === true, capByNumber(st, 1));
  r = await encPost('/api/idphoto', { captainId: keptAId, kind: 'capprofile', delete: true });
  check('idphoto capprofile delete again ok, deleted 0', r.status === 200 && r.data.ok === true && r.data.deleted === 0, r.data);
  r = await encGet('/api/idphoto?id=' + keptAId + '&kind=face&adminHash=' + ADMIN);
  check('idphoto GET face intact after capprofile delete', r.status === 200 && r.data.data === faceJpeg, r.data);
  // Re-upload after delete works (change-photo flow).
  r = await encPost('/api/idphoto', { captainId: keptAId, data: profJpeg, kind: 'capprofile' });
  check('idphoto capprofile re-upload after delete ok', r.status === 200 && r.data.ok === true, r.data);
  r = await encGet('/api/idphoto?id=' + keptAId + '&kind=capprofile&adminHash=' + ADMIN);
  check('idphoto GET capprofile after re-upload returns data', r.status === 200 && r.data.data === profJpeg, r.data);
  // Re-upload after delete works (change-photo flow).
  r = await encPost('/api/idphoto', { customerPhone: custPhone, data: custJpeg, kind: 'customer' });
  check('idphoto customer re-upload after delete ok', r.status === 200 && r.data.ok === true, r.data);
  r = await encGet('/api/idphoto?id=' + custPhone + '&kind=customer&adminHash=' + ADMIN);
  check('idphoto GET customer after re-upload returns data', r.status === 200 && r.data.data === custJpeg, r.data);

  // --- v2.5.4 photo gates: approve + setAvailable need photos ---
  // (FINAL RULE — الكابتن كل حاجة إجباري): a fresh captain is
  // refused approval until the ID photo AND the face photo are
  // both uploaded; deleting the face photo takes him offline,
  // and setAvailable refuses until the photo is back.
  await action({ action: 'register', captain: { id: 'cap-gate', name: 'Gate', phone: '01007776666' } });
  r = await action({ action: 'approve', captainId: 'cap-gate', adminHash: ADMIN });
  check('approve with no photos -> 400 missing_photo', r.status === 400 && r.data.error === 'missing_photo', r.data);
  r = await encPost('/api/idphoto', { captainId: 'cap-gate', data: tinyJpeg });
  check('gate captain ID photo upload ok', r.status === 200 && r.data.ok === true, r.data);
  r = await action({ action: 'approve', captainId: 'cap-gate', adminHash: ADMIN });
  check('approve with ID photo only -> 400 missing_photo', r.status === 400 && r.data.error === 'missing_photo', r.data);
  r = await encPost('/api/idphoto', { captainId: 'cap-gate', data: faceJpeg, kind: 'face' });
  check('gate captain face photo upload ok', r.status === 200 && r.data.ok === true, r.data);
  r = await action({ action: 'approve', captainId: 'cap-gate', adminHash: ADMIN });
  check('approve with ID + face photos ok', r.status === 200 && r.data.number > 0, r.data);
  const gateNum = r.data.number;
  st = await getState();
  check('approved gate captain is available', capByNumber(st, gateNum).available === true, capByNumber(st, gateNum));
  // v2.5.5: approval never needs a PROFILE photo (the gate
  // captain was approved with no capprofile at all), and the
  // profile photo never gates availability either.
  r = await encPost('/api/idphoto', { captainId: 'cap-gate', data: profJpeg, kind: 'capprofile' });
  check('gate captain capprofile upload ok', r.status === 200 && r.data.ok === true, r.data);
  r = await action({ action: 'setAvailable', number: gateNum, available: true });
  check('setAvailable works with a profile photo', r.status === 200 && r.data.available === true, r.data);
  r = await encPost('/api/idphoto', { captainId: 'cap-gate', kind: 'capprofile', delete: true });
  check('gate captain capprofile delete ok', r.status === 200 && r.data.ok === true && r.data.deleted === 1, r.data);
  r = await action({ action: 'setAvailable', number: gateNum, available: true });
  check('setAvailable works without a profile photo (never gates)', r.status === 200 && r.data.available === true, r.data);
  st = await getState();
  check('capprofile delete keeps the gate captain available', capByNumber(st, gateNum).available === true, capByNumber(st, gateNum));

  // --- v2.5.5 monthly earnings: save(done) records one entry ---
  const dayMs = 24 * 3600 * 1000;
  const earnReq = { id: 'req-earn-1', customerName: 'Earn', customerPhone: '01008887777',
    pickup: 'a', pickupLat: 30.0, pickupLng: 31.0, destination: 'b', price: 45,
    payment: 'cash', status: 'done', assignedCaptain: gateNum,
    createdAt: Date.now(), endedAt: Date.now() };
  r = await action({ action: 'save', req: earnReq });
  check('save done trip ok', r.status === 200 && r.data.ok === true, r.data);
  st = await getState();
  let earnEntries = (st.earnings || []).filter((e) => e.requestId === 'req-earn-1');
  check('done trip records one earnings entry (fare + captain + time)',
    earnEntries.length === 1 && earnEntries[0].fare === 45 && earnEntries[0].number === gateNum
    && earnEntries[0].captainId === 'cap-gate' && earnEntries[0].completedAt > 0, earnEntries);
  // Re-saving the same done trip never double-counts.
  r = await action({ action: 'save', req: earnReq });
  st = await getState();
  check('re-saving a done trip does not duplicate the entry',
    (st.earnings || []).filter((e) => e.requestId === 'req-earn-1').length === 1, st.earnings);
  // A cancelled trip is never recorded.
  const cancelReq = { id: 'req-earn-2', customerName: 'Earn', customerPhone: '01008887777',
    pickup: 'a', pickupLat: 30.0, pickupLng: 31.0, destination: 'b', price: 45,
    payment: 'transfer', status: 'cancelled', assignedCaptain: gateNum,
    createdAt: Date.now(), endedAt: Date.now() };
  r = await action({ action: 'save', req: cancelReq });
  st = await getState();
  check('cancelled trip records no earnings entry',
    !(st.earnings || []).some((e) => e.requestId === 'req-earn-2'), st.earnings);
  // An entry older than 60 days is pruned (never kept).
  const oldReq = { id: 'req-earn-old', customerName: 'Earn', customerPhone: '01008887777',
    pickup: 'a', pickupLat: 30.0, pickupLng: 31.0, destination: 'b', price: 30,
    payment: 'cash', status: 'done', assignedCaptain: gateNum,
    createdAt: Date.now() - 61 * dayMs, endedAt: Date.now() - 61 * dayMs };
  r = await action({ action: 'save', req: oldReq });
  st = await getState();
  check('60-day-old done trip is pruned (no entry)',
    !(st.earnings || []).some((e) => e.requestId === 'req-earn-old'), st.earnings);
  // A 30-day-old done trip is kept.
  const midReq = { id: 'req-earn-mid', customerName: 'Earn', customerPhone: '01008887777',
    pickup: 'a', pickupLat: 30.0, pickupLng: 31.0, destination: 'b', price: 30,
    payment: 'cash', status: 'done', assignedCaptain: gateNum,
    createdAt: Date.now() - 30 * dayMs, endedAt: Date.now() - 30 * dayMs };
  r = await action({ action: 'save', req: midReq });
  st = await getState();
  earnEntries = (st.earnings || []).filter((e) => e.requestId === 'req-earn-mid');
  check('30-day-old done trip is kept',
    earnEntries.length === 1 && earnEntries[0].fare === 30, earnEntries);

  // --- v2.5.5 return-fee surcharge: accept / negotiate / decline (Adam 2026-11-29 17:15) ---
  // The live store captains (#1 + gateNum) have NO GPS, so no
  // near captain ever exists here — the 5 continuous minutes are
  // simulated by saving noNearSince in the past; the next tick
  // (on the following getState/action) then offers the fee.
  // Pickup GPS (29.0, 30.0) is deliberately FAR from every
  // captain with GPS in this store — #1 (30.5, 31.5) and #2
  // (30.01, 31.01, ~1.5 km from the usual 30.0/31.0 pickup) —
  // so no near captain exists for these requests.
  // create() offers to #1 first (number order, no GPS).
  const surCust = { customerName: 'Sur', customerPhone: '01009998888' };
  r = await action({ action: 'create', req: Object.assign({ id: 'req-sur-1', pickup: 'a', pickupLat: 29.0, pickupLng: 30.0, destination: 'b', price: 30, payment: 'cash', status: 'waiting', createdAt: Date.now() - 10 * 60 * 1000 }, surCust) });
  check('surcharge setup: request created + offered', r.status === 200 && r.data.ok === true && r.data.req.status === 'offered', r.data);
  st = await getState();
  let sur1 = reqById(st, 'req-sur-1');
  check('surcharge setup: basePrice = original fare, no offer yet',
    sur1.basePrice === 30 && sur1.surcharge === 0 && sur1.surchargeOffered === false, sur1);
  // 6 continuous minutes with no near captain -> the offer appears, price untouched.
  sur1.noNearSince = Date.now() - 6 * 60 * 1000;
  r = await action({ action: 'save', req: sur1 });
  check('surcharge setup: save with past noNearSince ok', r.status === 200 && r.data.ok === true, r.data);
  st = await getState();
  sur1 = reqById(st, 'req-sur-1');
  check('surcharge offered after 5 continuous minutes with no near captain (price unchanged)',
    sur1.surchargeOffered === true && sur1.price === 30 && sur1.surchargeAt > 0, sur1);
  // Accept the suggested 20: price = 30 + 20, decliners cleared, re-offered at once.
  r = await action({ action: 'acceptSurcharge', requestId: 'req-sur-1' });
  check('acceptSurcharge default 20 ok', r.status === 200 && r.data.ok === true, r.data);
  st = await getState();
  sur1 = reqById(st, 'req-sur-1');
  check('acceptSurcharge: price = base + 20, surcharge kept, re-offered immediately',
    sur1.price === 50 && sur1.surcharge === 20 && sur1.basePrice === 30
    && sur1.surchargeOffered === false && sur1.status === 'offered' && sur1.assignedCaptain > 0, sur1);
  // Accepting again without an offer is refused (no double fee).
  r = await action({ action: 'acceptSurcharge', requestId: 'req-sur-1' });
  check('acceptSurcharge without an offer -> not_offered',
    r.status === 200 && r.data.ok === false && r.data.reason === 'not_offered', r.data);
  // Decline ("لأ، استنى كده"): the request keeps waiting at the
  // original price and the offer never reappears for it.
  r = await action({ action: 'create', req: Object.assign({ id: 'req-sur-2', pickup: 'a', pickupLat: 29.0, pickupLng: 30.0, destination: 'b', price: 30, payment: 'cash', status: 'waiting', createdAt: Date.now() - 10 * 60 * 1000 }, surCust) });
  check('surcharge decline setup: request 2 created', r.status === 200 && r.data.ok === true, r.data);
  st = await getState();
  let sur2 = reqById(st, 'req-sur-2');
  sur2.noNearSince = Date.now() - 6 * 60 * 1000;
  r = await action({ action: 'save', req: sur2 });
  st = await getState();
  sur2 = reqById(st, 'req-sur-2');
  check('surcharge offered on request 2', sur2.surchargeOffered === true, sur2);
  r = await action({ action: 'declineSurcharge', requestId: 'req-sur-2' });
  check('declineSurcharge ok', r.status === 200 && r.data.ok === true, r.data);
  st = await getState();
  sur2 = reqById(st, 'req-sur-2');
  check('declined: offer gone, price unchanged, declined flag set',
    sur2.surchargeOffered === false && sur2.surchargeDeclined === true && sur2.price === 30, sur2);
  st = await getState(); // another tick — the offer must NOT come back
  sur2 = reqById(st, 'req-sur-2');
  check('declined offer never reappears', sur2.surchargeOffered === false, sur2);
  // Free the captains (req-1 + req-2) so the next requests get offers.
  r = await action({ action: 'cancel', requestId: 'req-sur-1', by: 'customer' });
  check('cancel req-sur-1 ok', r.status === 200 && r.data.ok === true, r.data);
  r = await action({ action: 'cancel', requestId: 'req-sur-2', by: 'customer' });
  check('cancel req-sur-2 ok', r.status === 200 && r.data.ok === true, r.data);
  // Negotiate: the customer types a different return amount (15).
  r = await action({ action: 'create', req: Object.assign({ id: 'req-sur-3', pickup: 'a', pickupLat: 29.0, pickupLng: 30.0, destination: 'b', price: 30, payment: 'cash', status: 'waiting', createdAt: Date.now() - 10 * 60 * 1000 }, surCust) });
  check('surcharge negotiate setup: request 3 created', r.status === 200 && r.data.ok === true, r.data);
  st = await getState();
  let sur3 = reqById(st, 'req-sur-3');
  sur3.noNearSince = Date.now() - 6 * 60 * 1000;
  r = await action({ action: 'save', req: sur3 });
  st = await getState();
  sur3 = reqById(st, 'req-sur-3');
  check('surcharge offered on request 3', sur3.surchargeOffered === true, sur3);
  r = await action({ action: 'acceptSurcharge', requestId: 'req-sur-3', surcharge: 15 });
  check('acceptSurcharge negotiated 15 ok', r.status === 200 && r.data.ok === true, r.data);
  st = await getState();
  sur3 = reqById(st, 'req-sur-3');
  check('negotiated: price = base + 15 (not 20)',
    sur3.price === 45 && sur3.surcharge === 15 && sur3.basePrice === 30, sur3);
  // Invalid amounts are refused and the offer stays.
  r = await action({ action: 'create', req: Object.assign({ id: 'req-sur-4', pickup: 'a', pickupLat: 29.0, pickupLng: 30.0, destination: 'b', price: 30, payment: 'cash', status: 'waiting', createdAt: Date.now() - 10 * 60 * 1000 }, surCust) });
  check('surcharge invalid-amount setup: request 4 created', r.status === 200 && r.data.ok === true, r.data);
  r = await action({ action: 'acceptSurcharge', requestId: 'req-sur-4' });
  check('acceptSurcharge before any offer -> not_offered',
    r.status === 200 && r.data.ok === false && r.data.reason === 'not_offered', r.data);
  st = await getState();
  let sur4 = reqById(st, 'req-sur-4');
  sur4.noNearSince = Date.now() - 6 * 60 * 1000;
  r = await action({ action: 'save', req: sur4 });
  st = await getState();
  sur4 = reqById(st, 'req-sur-4');
  check('surcharge offered on request 4', sur4.surchargeOffered === true, sur4);
  r = await action({ action: 'acceptSurcharge', requestId: 'req-sur-4', surcharge: 0 });
  check('acceptSurcharge 0 -> invalid_surcharge',
    r.status === 200 && r.data.ok === false && r.data.reason === 'invalid_surcharge', r.data);
  r = await action({ action: 'acceptSurcharge', requestId: 'req-sur-4', surcharge: -5 });
  check('acceptSurcharge -5 -> invalid_surcharge',
    r.status === 200 && r.data.ok === false && r.data.reason === 'invalid_surcharge', r.data);
  r = await action({ action: 'acceptSurcharge', requestId: 'req-sur-4', surcharge: 'abc' });
  check('acceptSurcharge "abc" -> invalid_surcharge',
    r.status === 200 && r.data.ok === false && r.data.reason === 'invalid_surcharge', r.data);
  st = await getState();
  sur4 = reqById(st, 'req-sur-4');
  check('offer survives refused amounts, price unchanged',
    sur4.surchargeOffered === true && sur4.price === 30, sur4);
  r = await action({ action: 'acceptSurcharge', requestId: 'req-sur-4' });
  check('acceptSurcharge default 20 after refusals ok', r.status === 200 && r.data.ok === true, r.data);
  // The FINAL price (fare + surcharge) is what the monthly
  // earnings record when the trip completes.
  st = await getState();
  sur4 = reqById(st, 'req-sur-4');
  check('request 4 total is 50 after accept', sur4.price === 50 && sur4.surcharge === 20, sur4);
  sur4.status = 'done';
  sur4.endedAt = Date.now();
  r = await action({ action: 'save', req: sur4 });
  check('save done surcharge trip ok', r.status === 200 && r.data.ok === true, r.data);
  st = await getState();
  earnEntries = (st.earnings || []).filter((e) => e.requestId === 'req-sur-4');
  check('monthly earnings record the FINAL price (fare + surcharge = 50)',
    earnEntries.length === 1 && earnEntries[0].fare === 50, earnEntries);

  // --- payment validation ---
  r = await action({ action: 'create', req: { id: 'req-bad-pay', customerName: 'X', pickup: 'a', destination: 'b', price: 10, payment: 'visa', status: 'waiting', createdAt: Date.now() } });
  check('payment visa rejected -> 400 invalid_payment', r.status === 400 && r.data.error === 'invalid_payment', r.data);
  r = await encGet('/api/idphoto');
  check('GET /api/idphoto no params -> 401 (hash required)', r.status === 401, r.status);
}

// ---------------- run ----------------
async function main() {
  logicTests();

  const serverProc = spawn(process.execPath, [path.join(__dirname, 'serve.cjs'), String(PORT)], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let serverOut = '';
  serverProc.stdout.on('data', (d) => (serverOut += d));
  serverProc.stderr.on('data', (d) => (serverOut += d));

  // Wait for the harness to answer.
  let up = false;
  for (let i = 0; i < 50; i++) {
    try {
      const res = await fetch(BASE + '/api/health');
      if (res.ok) {
        up = true;
        break;
      }
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  if (!up) {
    console.log('FATAL: local HTTP harness did not start:\n' + serverOut);
    serverProc.kill();
    process.exit(1);
  }

  try {
    await httpTests();
  } catch (e) {
    failed++;
    failures.push('httpTests threw: ' + e.message);
    console.log('  FAIL httpTests threw: ' + (e && e.stack ? e.stack : e));
  } finally {
    serverProc.kill();
  }

  console.log('\n========================================');
  console.log(`RESULT: ${passed} passed, ${failed} failed`);
  if (failures.length) console.log('Failures:\n- ' + failures.join('\n- '));
  process.exit(failed === 0 ? 0 : 1);
}

main();
