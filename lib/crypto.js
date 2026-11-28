// lib/crypto.js — v2.3 wire encryption for the TukTuk server.
//
// The SAME scheme as CineReels (see
// cinereels/github-videos/tools/auto_publish_action.py for the AES part
// and cinereels-apk/tools/sign_manifest.py for the HMAC part):
//   * AES-256-CBC, explicit key + IV, PKCS7 padding — byte-identical to
//     `openssl enc -aes-256-cbc -K <key> -iv <iv>` (the videos.enc scheme).
//     The ciphertext is base64, single line.
//   * Envelope: {"data":"<base64 ciphertext>","sig":"<hex HMAC-SHA256>"}
//     where the HMAC is computed over the base64 text itself
//     (encrypt-then-MAC, like videos.json.sig). The HMAC key is NOT the
//     encryption key directly: it is SHA-256 of the encryption-key bytes
//     (derivation, so one key never serves two purposes raw).
//
// Env vars (read lazily on every call, so tests can toggle them):
//   TUKTUK_ENC_KEY  64 hex chars (32 bytes)
//   TUKTUK_ENC_IV   32 hex chars (16 bytes)
// These are a TukTuk-only key pair — NOT the CineReels manifest key.
// They are set as Vercel env vars in production and must NEVER be
// committed (see .gitignore) or printed in any log or report.
//
// Errors (thrown as Error with one of these messages, so handlers can
// map them to HTTP codes without leaking detail):
//   'encryption_not_configured' — env vars missing/malformed
//   'bad_envelope'               — not an object, or data/sig not strings,
//                                  or the ciphertext does not decrypt
//                                  (bad padding / wrong length)
//   'bad_signature'              — HMAC mismatch (tampered ciphertext/sig)
// Only Node's built-in `crypto` is used — zero dependencies.

const nodeCrypto = require('node:crypto');

function readConfig() {
  const keyHex = process.env.TUKTUK_ENC_KEY || '';
  const ivHex = process.env.TUKTUK_ENC_IV || '';
  if (!/^[0-9a-fA-F]{64}$/.test(keyHex) || !/^[0-9a-fA-F]{32}$/.test(ivHex)) {
    return null;
  }
  return {
    key: Buffer.from(keyHex, 'hex'),
    iv: Buffer.from(ivHex, 'hex'),
  };
}

function isConfigured() {
  return readConfig() !== null;
}

// SHA-256(key bytes) — the HMAC key, derived from the encryption key.
function hmacKey(key) {
  return nodeCrypto.createHash('sha256').update(key).digest();
}

function requireConfig() {
  const cfg = readConfig();
  if (!cfg) throw new Error('encryption_not_configured');
  return cfg;
}

// plaintextString (UTF-8) -> {data, sig}
function encryptEnvelope(plaintextString) {
  if (typeof plaintextString !== 'string') {
    throw new Error('bad_envelope');
  }
  const cfg = requireConfig();
  const cipher = nodeCrypto.createCipheriv('aes-256-cbc', cfg.key, cfg.iv);
  const ciphertext = Buffer.concat([
    cipher.update(plaintextString, 'utf8'),
    cipher.final(),
  ]);
  const data = ciphertext.toString('base64');
  const sig = nodeCrypto
    .createHmac('sha256', hmacKey(cfg.key))
    .update(data, 'ascii')
    .digest('hex');
  return { data, sig };
}

// {data, sig} -> plaintextString. Verifies the HMAC FIRST (constant-time
// comparison) and only then decrypts, so a tampered envelope never
// reaches the decipher.
function decryptEnvelope(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    throw new Error('bad_envelope');
  }
  const data = obj.data;
  const sig = obj.sig;
  if (typeof data !== 'string' || typeof sig !== 'string' || !data || !sig) {
    throw new Error('bad_envelope');
  }
  if (!/^[A-Za-z0-9+/=]+$/.test(data.replace(/\s/g, ''))) {
    throw new Error('bad_envelope');
  }
  if (!/^[0-9a-fA-F]{64}$/.test(sig)) {
    throw new Error('bad_envelope');
  }
  const cfg = requireConfig();
  const expected = nodeCrypto
    .createHmac('sha256', hmacKey(cfg.key))
    .update(data, 'ascii')
    .digest();
  const given = Buffer.from(sig, 'hex');
  // timingSafeEqual throws on length mismatch — a wrong-length sig is
  // simply a bad signature.
  if (
    given.length !== expected.length ||
    !nodeCrypto.timingSafeEqual(given, expected)
  ) {
    throw new Error('bad_signature');
  }
  let plaintext;
  try {
    const decipher = nodeCrypto.createDecipheriv('aes-256-cbc', cfg.key, cfg.iv);
    plaintext = Buffer.concat([
      decipher.update(Buffer.from(data, 'base64')),
      decipher.final(),
    ]).toString('utf8');
  } catch {
    throw new Error('bad_envelope');
  }
  return plaintext;
}

module.exports = { encryptEnvelope, decryptEnvelope, isConfigured };
