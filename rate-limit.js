// rate-limit.js — a small in-memory rate limiter. No extra packages needed.
// It works for a single server instance (one Render service). If you ever run
// several instances, move the counters to a shared store such as Redis.
import crypto from "crypto";

const windows = new Map();   // key -> { count, resetAt }

// Clean up old counters once a minute so memory stays small.
setInterval(() => {
    const now = Date.now();
    for (const [key, w] of windows) if (w.resetAt <= now) windows.delete(key);
}, 60 * 1000).unref();

// Count one request for a key. Returns { ok, retryAfter } (retryAfter in seconds).
export function takeToken(key, max, windowMs) {
    const now = Date.now();
    let w = windows.get(key);
    if (!w || w.resetAt <= now) {
        w = { count: 0, resetAt: now + windowMs };
        windows.set(key, w);
    }
    w.count += 1;
    return { ok: w.count <= max, retryAfter: Math.max(1, Math.ceil((w.resetAt - now) / 1000)) };
}

// Express middleware.
//   keyBy "ip"    -> one counter per IP address
//   keyBy "token" -> one counter per signed-in session (falls back to the IP when there is no token),
//                    so many students on the same campus Wi-Fi do not block each other.
export function ipLimiter({ name, max, windowMs, keyBy = "ip" }) {
    return (req, res, next) => {
        if (req.method === "OPTIONS") return next();          // CORS preflight is never counted

        let who = req.ip || req.socket?.remoteAddress || "unknown";
        if (keyBy === "token") {
            const h = String(req.headers.authorization || "");
            if (h.startsWith("Bearer ") && h.length > 20) {
                who = "t:" + crypto.createHash("sha1").update(h.slice(7)).digest("hex").slice(0, 16);
            }
        }

        const r = takeToken(`${name}:${who}`, max, windowMs);
        if (!r.ok) {
            res.set("Retry-After", String(r.retryAfter));
            return res.status(429).json({ error: "Too many requests. Please wait a moment and try again." });
        }
        return next();
    };
}
