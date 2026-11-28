// lib/util.js — small shared helpers for the handlers.

function json(res, status, obj) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify(obj));
}

// Vercel parses JSON POST bodies into req.body; be defensive about strings
// or missing bodies (local tests, curl without a content-type, ...).
function readBody(req) {
  const b = req.body;
  if (b === undefined || b === null) return {};
  if (typeof b === 'string') {
    try {
      return JSON.parse(b);
    } catch {
      return {};
    }
  }
  if (typeof b === 'object') return b;
  return {};
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// v2.3 envelope helpers (see lib/crypto.js for the scheme).
// sendEnvelope(res, status, obj): JSON-stringifies obj, encrypts it
// into {data, sig} and sends it as the response body. Throws
// Error('encryption_not_configured') when the env vars are missing —
// callers must check crypto.isConfigured() first and answer 503.
// readEnvelopeBody(req): decrypts req.body (already parsed by Vercel /
// the local harness) into the plaintext string. Throws
// Error('bad_envelope') / Error('bad_signature') /
// Error('encryption_not_configured') — callers map those to
// 400 / 401 / 503 with a PLAIN (unenveloped) error body, so a client
// can tell why its envelope was rejected without decrypting anything.
function sendEnvelope(res, status, obj) {
  const crypto = require('./crypto');
  const env = crypto.encryptEnvelope(JSON.stringify(obj));
  return json(res, status, env);
}

function readEnvelopeBody(req) {
  const crypto = require('./crypto');
  const body = readBody(req);
  if (typeof body === 'string') {
    let parsed;
    try {
      parsed = JSON.parse(body);
    } catch {
      throw new Error('bad_envelope');
    }
    return crypto.decryptEnvelope(parsed);
  }
  return crypto.decryptEnvelope(body);
}

module.exports = { json, readBody, sleep, sendEnvelope, readEnvelopeBody };
