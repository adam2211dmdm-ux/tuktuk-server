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

module.exports = { json, readBody, sleep };
