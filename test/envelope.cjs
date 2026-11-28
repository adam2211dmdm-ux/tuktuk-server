// test/envelope.cjs — dev-only helper to encrypt/decrypt v2.3 envelopes
// from the command line (for the curl smoke test in README.md).
//   node test/envelope.cjs enc '{"action":"checkAdmin","hash":"..."}'
//     -> prints {"data":"...","sig":"..."} (pipe it into curl -d @-)
//   node test/envelope.cjs dec '{"data":"...","sig":"..."}'
//     -> prints the decrypted plaintext JSON
// The key comes from TUKTUK_ENC_KEY/TUKTUK_ENC_IV env vars if set,
// otherwise from .enc_key.txt next to this server folder (gitignored,
// never committed). This file NEVER prints the key itself.
// Usage with curl:
//   BODY=$(node test/envelope.cjs enc '{"action":"checkAdmin","hash":"<hex>"}')
//   curl -s -X POST $BASE/api/action -H 'Content-Type: application/json' -d "$BODY"
//   # then decrypt the answer:
//   node test/envelope.cjs dec '<the {"data","sig"} answer>'

const fs = require('node:fs');
const path = require('node:path');

function loadKey() {
  let key = process.env.TUKTUK_ENC_KEY || '';
  let iv = process.env.TUKTUK_ENC_IV || '';
  if (!key || !iv) {
    const keyFile = path.join(__dirname, '..', '.enc_key.txt');
    try {
      const text = fs.readFileSync(keyFile, 'utf8');
      for (const line of text.split('\n')) {
        const m = line.match(/^\s*(TUKTUK_ENC_KEY|TUKTUK_ENC_IV)\s*=\s*([0-9a-fA-F]+)\s*$/);
        if (m && m[1] === 'TUKTUK_ENC_KEY') key = m[2];
        if (m && m[1] === 'TUKTUK_ENC_IV') iv = m[2];
      }
    } catch {
      // no key file — isConfigured() below will fail with a clear error
    }
  }
  process.env.TUKTUK_ENC_KEY = key;
  process.env.TUKTUK_ENC_IV = iv;
}

function main() {
  const [mode, input] = process.argv.slice(2);
  if ((mode !== 'enc' && mode !== 'dec') || !input) {
    console.error('Usage: node test/envelope.cjs enc \'<json>\' | dec \'<envelope-json>\'');
    process.exit(2);
  }
  loadKey();
  const crypto = require('../lib/crypto');
  if (!crypto.isConfigured()) {
    console.error('ERROR: TUKTUK_ENC_KEY/TUKTUK_ENC_IV not set and .enc_key.txt not found.');
    process.exit(1);
  }
  try {
    if (mode === 'enc') {
      console.log(JSON.stringify(crypto.encryptEnvelope(input)));
    } else {
      console.log(crypto.decryptEnvelope(JSON.parse(input)));
    }
  } catch (e) {
    console.error('ERROR: ' + (e && e.message ? e.message : e));
    process.exit(1);
  }
}

main();
