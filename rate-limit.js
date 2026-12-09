// rate-limit.js — small in-memory rate limiter (works for a single server instance; counters reset on restart).
//   ipLimiter({ name, max, windowMs, keyBy })  Express middleware. keyBy 'ip' (default) counts per visitor address;
//                                              keyBy 'token' counts per signed-in session (shared Wi-Fi safe).
//   takeToken(key, max, windowMs)              For use inside a route: returns { ok, remaining, retryAfterMs }.
import crypto from 'crypto';

const buckets = new Map();   // key -> { count, resetAt }

export function takeToken(key, max, windowMs) {
  const now = Date.now();
  let b = buckets.get(key);
  if (!b || now >= b.resetAt) { b = { count: 0, resetAt: now + windowMs }; buckets.set(key, b); }
  b.count += 1;
  return { ok: b.count <= max, remaining: Math.max(0, max - b.count), retryAfterMs: Math.max(0, b.resetAt - now) };
}

export function ipLimiter({ name = 'limit', max = 100, windowMs = 60 * 1000, keyBy = 'ip' } = {}) {
  return (req, res, next) => {
    if (req.method === 'OPTIONS') return next();                       // never block CORS preflight
    let who = req.ip || req.socket?.remoteAddress || 'unknown';
    if (keyBy === 'token') {
      const auth = req.headers.authorization || '';
      if (auth.startsWith('Bearer ') && auth.length > 20) who = 't:' + crypto.createHash('sha1').update(auth.slice(7)).digest('hex');
    }
    const r = takeToken(`${name}:${who}`, max, windowMs);
    if (r.ok) return next();
    res.set('Retry-After', String(Math.ceil(r.retryAfterMs / 1000)));
    return res.status(429).json({ error: 'Too many requests. Please slow down and try again shortly.' });
  };
}

// Drop expired counters so memory does not grow.
const sweep = setInterval(() => { const now = Date.now(); for (const [k, b] of buckets) if (now >= b.resetAt) buckets.delete(k); }, 60 * 1000);
if (sweep.unref) sweep.unref();
