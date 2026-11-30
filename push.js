const admin = require("firebase-admin");
admin.initializeApp({
  credential: admin.credential.cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)),
  databaseURL: process.env.FIREBASE_DB_URL
});

async function sendPush(uid, title, body, url = "/") {
  const snap = await admin.database().ref(`users/${uid}/fcmToken`).get();
  if (!snap.exists()) return;
  try {
    await admin.messaging().send({ token: snap.val(), notification: { title, body }, data: { url } });
  } catch (e) {
    if (e.code === "messaging/registration-token-not-registered")
      await admin.database().ref(`users/${uid}/fcmToken`).remove();
  }
}
module.exports = { sendPush };
