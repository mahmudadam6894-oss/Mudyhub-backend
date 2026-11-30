// push.js (ES module). Uses the Firebase app that server.js already initialised.
// Never throws: a failed push must not break wallet credits or approvals.
import admin from 'firebase-admin';

export async function sendPush(uid, title, body, url = '/') {
  try {
    if (!uid || !admin.apps.length) return;
    const db = admin.database();
    const snap = await db.ref(`users/${uid}/fcmToken`).get();
    if (!snap.exists()) return;
    const token = snap.val();
    if (typeof token !== 'string' || !token) return;
    await admin.messaging().send({
      token,
      notification: { title: String(title).slice(0, 100), body: String(body).slice(0, 300) },
      data: { url: String(url) },
      webpush: { fcmOptions: { link: url }, notification: { icon: '/icon-192.png' } }
    });
  } catch (e) {
    const dead = ['messaging/registration-token-not-registered', 'messaging/invalid-registration-token', 'messaging/invalid-argument'];
    if (dead.includes(e?.code)) {
      await admin.database().ref(`users/${uid}/fcmToken`).remove().catch(() => {});
    } else {
      console.error('[PUSH]', e?.code || e?.message);
    }
  }
}
export default sendPush;
