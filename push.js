// push.js (ES module). Uses the Firebase app that server.js already initialised.
// Never throws: a failed push must not break wallet credits or approvals.
import admin from 'firebase-admin';

const DEAD = ['messaging/registration-token-not-registered', 'messaging/invalid-registration-token', 'messaging/invalid-argument'];
const recent = new Map();   // uid|title|body -> time, so the same alert is never pushed twice in a row

function seenRecently(key) {
  const now = Date.now();
  for (const [k, t] of recent) if (now - t > 15000) recent.delete(k);
  if (recent.has(key)) return true;
  recent.set(key, now);
  return false;
}

// Every device the user turned notifications on for (users/{uid}/fcmTokens) plus the older single token.
async function tokensFor(db, uid) {
  const [one, many] = await Promise.all([
    db.ref(`users/${uid}/fcmToken`).get(),
    db.ref(`users/${uid}/fcmTokens`).get()
  ]);
  const map = new Map();   // token -> key under fcmTokens (or null for the legacy field)
  const legacy = one.val();
  if (typeof legacy === 'string' && legacy) map.set(legacy, null);
  const all = many.val() || {};
  for (const [key, v] of Object.entries(all)) if (v && typeof v.t === 'string' && v.t) map.set(v.t, key);
  return map;
}

export async function sendPush(uid, title, body, url = '/') {
  try {
    if (!uid || !admin.apps.length) return;
    title = String(title || 'MudyHub'); body = String(body || '');
    if (!body && !title) return;
    if (seenRecently(`${uid}|${title}|${body}`)) return;
    const db = admin.database();
    const tokens = await tokensFor(db, uid);
    if (!tokens.size) return;
    const list = [...tokens.keys()];
    const res = await admin.messaging().sendEachForMulticast({
      tokens: list,
      notification: { title: title.slice(0, 100), body: body.slice(0, 300) },
      data: { url: String(url) },
      webpush: { fcmOptions: { link: String(url).startsWith('/') ? url : '/' }, notification: { icon: '/icons/icon-192.png' } }
    });
    // Remove only the devices Firebase says no longer exist.
    await Promise.all(res.responses.map(async (r, i) => {
      if (r.success || !DEAD.includes(r.error?.code)) { if (!r.success) console.error('[PUSH]', r.error?.code); return; }
      const key = tokens.get(list[i]);
      if (key) await db.ref(`users/${uid}/fcmTokens/${key}`).remove().catch(() => {});
      else await db.ref(`users/${uid}/fcmToken`).remove().catch(() => {});
    }));
  } catch (e) {
    console.error('[PUSH]', e?.code || e?.message);
  }
}

const TITLES = {
  withdrawal_approved: 'Withdrawal approved', withdrawal_review: 'Withdrawal under review', task_rejected: 'Task not approved',
  task_approved: 'Task approved', topup: 'Wallet funded', account_status: 'Account update', message: 'New message'
};

// One hook for ALL notifications. Anywhere the backend saves an in-app notification
// (db.ref(`notifications/${uid}`).push(...) or .set(...)), this also sends a push to the user's phone.
// Call once, right after `const db = admin.database();` in server.js.
export function installNotificationPush(db, send = sendPush) {
  const orig = db.ref.bind(db);
  const fire = (uid, v) => {
    if (!v || typeof v !== 'object' || v.read === true) return;
    const body = v.message || v.body || '';
    const title = v.title || TITLES[v.type] || 'MudyHub';
    if (!body && !v.title) return;
    const link = typeof v.link === 'string' && v.link && !/^[a-z]+:/i.test(v.link) ? '/' + v.link.replace(/^\/+/, '') : '/notifications.html';
    send(uid, title, body, link);
  };
  // keyed = the ref points at one notification (notifications/uid/key); otherwise at a user's whole list.
  const wrap = (ref, uid, keyed) => {
    const oPush = ref.push.bind(ref), oSet = ref.set.bind(ref);
    if (!keyed) {
      ref.push = (value, cb) => {
        const t = oPush(value, cb);
        if (value === undefined) wrap(t, uid, true);   // push() with no value: the write happens later through .set
        else Promise.resolve(t).then(() => fire(uid, value), () => {});
        return t;
      };
    } else {
      ref.set = (value, cb) => {
        const p = oSet(value, cb);
        Promise.resolve(p).then(() => fire(uid, value), () => {});
        return p;
      };
    }
    return ref;
  };
  db.ref = (path, ...rest) => {
    const ref = orig(path, ...rest);
    const m = typeof path === 'string' ? path.match(/^notifications\/([^/]+)(\/[^/]+)?$/) : null;
    return m ? wrap(ref, m[1], !!m[2]) : ref;
  };
  return db;
}
export default sendPush;
