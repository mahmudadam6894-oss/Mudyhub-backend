// push.js (ES module). Uses the Firebase app that server.js already initialised.
// Never throws: a failed push must not break wallet credits or approvals.
import admin from 'firebase-admin';

const DEAD = ['messaging/registration-token-not-registered', 'messaging/invalid-registration-token'];

// Collect every phone/browser this user turned notifications on for.
async function tokensFor(uid) {
  const db = admin.database();
  const [single, many] = await Promise.all([
    db.ref(`users/${uid}/fcmToken`).get(),
    db.ref(`users/${uid}/fcmTokens`).get()
  ]);
  const list = new Map(); // token -> where it is stored
  const one = single.exists() ? single.val() : null;
  if (typeof one === 'string' && one) list.set(one, `users/${uid}/fcmToken`);
  if (many.exists()) {
    const all = many.val() || {};
    for (const key of Object.keys(all)) {
      const t = all[key] && all[key].t;
      if (typeof t === 'string' && t && !list.has(t)) list.set(t, `users/${uid}/fcmTokens/${key}`);
    }
  }
  return [...list.entries()].slice(0, 10);
}

export async function sendPush(uid, title, body, url = '/notifications.html') {
  try {
    if (!uid || !admin.apps.length) return;
    const tokens = await tokensFor(uid);
    if (!tokens.length) return;
    const link = String(url || '/notifications.html');

    await Promise.all(tokens.map(async ([token, where]) => {
      try {
        await admin.messaging().send({
          token,
          notification: { title: String(title || 'MudyHub').slice(0, 100), body: String(body || '').slice(0, 300) },
          data: { url: link },
          webpush: {
            // High urgency lets the phone deliver it right away, even when it is idle.
            headers: { Urgency: 'high', TTL: '86400' },
            notification: { icon: '/icons/icon-192.png', badge: '/icons/favicon-48.png' }
            // No fcmOptions.link here: the service worker opens data.url itself.
          }
        });
      } catch (e) {
        if (DEAD.includes(e?.code)) {
          await admin.database().ref(where).remove().catch(() => {});
        } else {
          console.error('[PUSH]', e?.code || e?.message);
        }
      }
    }));
  } catch (e) {
    console.error('[PUSH]', e?.code || e?.message);
  }
}

// ---------------------------------------------------------------------------
// AUTO PUSH: every notification the backend writes to notifications/{uid}
// also becomes a phone push. Call enableAutoPush(db) once in server.js.
// ---------------------------------------------------------------------------
const SKIP_TYPES = new Set(['message', 'airtime_to_cash']); // these already send their own push
const recent = new Map();

function pageFor(type = '') {
  if (/^(topup|payout|withdrawal|wallet|airtime|data)/.test(type)) return '/wallet.html';
  if (/^(task|campaign|job)/.test(type)) return '/earning-hub.html';
  if (/^true_connection/.test(type)) return '/connect.html';
  if (/^(review|rating)/.test(type)) return '/notifications.html';
  return '/notifications.html';
}
function titleFor(type = '') {
  if (type === 'topup') return 'Wallet credited';
  if (type === 'payout') return 'Reward credited';
  if (type === 'wallet_adjustment') return 'Wallet updated';
  if (type === 'withdrawal_approved') return 'Withdrawal approved';
  if (type === 'withdrawal_rejected') return 'Withdrawal rejected';
  if (type === 'withdrawal_review') return 'Withdrawal under review';
  if (type === 'withdrawal_requested') return 'Withdrawal requested';
  if (type === 'withdrawal_paid') return 'Withdrawal paid';
  if (type === 'task_rejected') return 'Task not approved';
  if (type === 'campaign_approved') return 'Campaign approved';
  if (type === 'campaign_rejected') return 'Campaign rejected';
  if (type === 'account_status') return 'Account update';
  if (type === 'payout_account') return 'Payout account changed';
  if (type.startsWith('true_connection')) return 'True Connection';
  return 'MudyHub';
}

function autoPush(uid, value) {
  try {
    const type = String(value.type || '');
    if (SKIP_TYPES.has(type)) return;
    const message = String(value.message || '').trim();
    if (!message) return;
    const key = `${uid}|${message}`;
    const last = recent.get(key);
    if (last && Date.now() - last < 15000) return; // never send the same text twice in a row
    recent.set(key, Date.now());
    if (recent.size > 500) for (const [k, t] of recent) if (Date.now() - t > 60000) recent.delete(k);

    // Only relative links inside MudyHub are allowed.
    let link = typeof value.link === 'string' && /^[A-Za-z0-9_.\/?=&%-]+$/.test(value.link) && !value.link.startsWith('//')
      ? (value.link.startsWith('/') ? value.link : '/' + value.link)
      : pageFor(type);
    sendPush(uid, value.title || titleFor(type), message, link);
  } catch (e) {
    console.error('[AUTO-PUSH]', e?.message);
  }
}

export function enableAutoPush(db) {
  if (!db || db.__autoPush) return db;
  const originalRef = db.ref.bind(db);
  db.ref = function (path) {
    const r = originalRef(path);
    const m = typeof path === 'string' && path.match(/^notifications\/([A-Za-z0-9_-]{6,})(?:\/[^/]+)?$/);
    if (!m || m[1] === 'admin') return r;
    const uid = m[1];
    for (const method of ['push', 'set']) {
      const orig = r[method].bind(r);
      r[method] = function (...args) {
        const out = orig(...args);
        const value = args[0];
        if (value && typeof value === 'object' && value.read !== true) {
          Promise.resolve(out).then(() => autoPush(uid, value), () => {});
        }
        return out;
      };
    }
    return r;
  };
  db.__autoPush = true;
  return db;
}

export default sendPush;
