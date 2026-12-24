import crypto from 'crypto';
import express from 'express';
import cors from 'cors';
import admin from 'firebase-admin';
import dotenv from 'dotenv';
import registerTrueConnection from './true-connection-routes.js';
import registerAdminV1 from './admin-v1-routes.js';
import registerAdminUserDelete from './admin-user-delete-routes.js';
import registerPromote from './promote-routes.js';
import registerTasks from './tasks-routes.js';
import registerRewards from './rewards-routes.js';
import registerBusiness from './business-routes.js';
import registerJobs from './jobs-routes.js';
import registerVerification from './verification-routes.js';
import registerStorage from './storage-routes.js';
import registerReviews from './reviews-routes.js';
import { ipLimiter } from './rate-limit.js';
import registerProfile from './profile-routes.js';
import registerFootball from './football-routes.js';
import registerNews from "./news-routes.js";
import registerMessageNotify from './message-notify-routes.js';
import registerSupport from './support-routes.js';
import registerAirtimeCash from './airtime-cash-routes.js';
import registerDataAirtime from './data-airtime-routes.js';
import registerCampus from './campus-routes.js';
import registerFeatureGate from './feature-gate.js';

dotenv.config();
const app = express();
app.set('trust proxy', 1);   // Render sits behind a proxy, so the real visitor address is used for limits


// -----------------------------------------------------
// MIDDLEWARE — CORS
// -----------------------------------------------------
const allowedOrigins = new Set(
  String(process.env.FRONTEND_ORIGINS || 'https://mudyhub.pages.dev')
    .split(',')
    .map(v => v.trim())
    .filter(Boolean)
);

app.use(cors({
  origin(origin, callback) {
    // Allow non-browser clients without an Origin header.
    if (!origin) return callback(null, true);

    // Allow configured production frontend origins.
    if (allowedOrigins.has(origin)) {
      return callback(null, true);
    }

    // Allow localhost for SPCK local development only.
    try {
      const parsed = new URL(origin);

      if (
        parsed.protocol === 'http:' &&
        ['localhost', '127.0.0.1'].includes(parsed.hostname)
      ) {
        return callback(null, true);
      }
    } catch (_) {}

    return callback(new Error('Origin not allowed by CORS.'));
  },
  methods: ['GET', 'POST', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization']
}));

// -----------------------------------------------------
// RATE LIMITS (in memory, one server). Campus Wi-Fi shares one IP, so the whole-site limit is generous and
// the strict ones count each signed-in session separately.
// -----------------------------------------------------
app.use(ipLimiter({ name: 'all', max: 1500, windowMs: 60 * 1000 }));
app.use('/api/files/upload-link', ipLimiter({ name: 'upload-link', max: 60, windowMs: 60 * 1000, keyBy: 'token' }));
app.use('/api/files/trim-video', ipLimiter({ name: 'trim', max: 10, windowMs: 60 * 1000, keyBy: 'token' }));
app.use('/api/reviews/submit', ipLimiter({ name: 'reviews', max: 20, windowMs: 60 * 1000, keyBy: 'token' }));
app.use('/api/generate', ipLimiter({ name: 'generate', max: 30, windowMs: 60 * 1000, keyBy: 'token' }));
app.use('/api/siwes', ipLimiter({ name: 'siwes', max: 10, windowMs: 60 * 1000, keyBy: 'token' }));
app.use('/api/withdraw', ipLimiter({ name: 'withdraw', max: 10, windowMs: 60 * 1000, keyBy: 'token' }));
app.use('/api/payout-account', ipLimiter({ name: 'payout-account', max: 30, windowMs: 60 * 1000, keyBy: 'token' }));
app.use('/api/create-topup-intent', ipLimiter({ name: 'topup-intent', max: 10, windowMs: 60 * 1000, keyBy: 'token' }));
app.use('/api/verify-topup', ipLimiter({ name: 'verify-topup', max: 20, windowMs: 60 * 1000, keyBy: 'token' }));
app.use('/api/auth/complete-registration', ipLimiter({ name: 'register', max: 20, windowMs: 60 * 1000, keyBy: 'token' }));

// Only the two campus routes that receive images may send big bodies, and only when signed in.
// The Paystack webhook needs the exact raw body to check its signature, so that is kept for both.
const keepRawBody = (req, _res, buf) => {
  if (
    req.originalUrl &&
    (
      req.originalUrl.startsWith('/api/paystack/webhook') ||
      req.originalUrl.startsWith('/api/data-airtime/pairgate/webhook')
    )
  ) {
    req.rawBody = buf;
  }
};
const bigJson = express.json({ limit: '50mb', verify: keepRawBody });
const normalJson = express.json({ limit: '5mb', verify: keepRawBody });
const BIG_BODY_PATHS = new Set(['/api/generate', '/api/siwes']);
app.use((req, res, next) => (BIG_BODY_PATHS.has(req.path) && req.headers.authorization ? bigJson : normalJson)(req, res, next));


// -----------------------------------------------------
// ENV CHECK & FIREBASE ADMIN SETUP
// -----------------------------------------------------
if (!process.env.FIREBASE_SERVICE_ACCOUNT) {
  console.error("FATAL: FIREBASE_SERVICE_ACCOUNT environment variable is not set in Render dashboard.");
}

if (!process.env.FIREBASE_SERVICE_ACCOUNT) {
  throw new Error('FIREBASE_SERVICE_ACCOUNT is required. Server startup stopped.');
}
try {
  const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
  admin.initializeApp({
    credential: admin.credential.cert(serviceAccount),
    databaseURL: process.env.FIREBASE_DATABASE_URL || 'https://mudyhub-default-rtdb.firebaseio.com'
  });
  console.log('Firebase Admin initialized.');
} catch (error) {
  console.error('Firebase Admin initialization failed:', error.message);
  throw error;
}
const db = admin.database();


// =====================================================================
// MINI-BANK ROUTES (SECURE MONEY HANDLING)
// =====================================================================

// --- A. Paystack wallet funding: one canonical wallet, test/live key pairs ---
function paystackMode() { return String(process.env.PAYSTACK_MODE || "test").toLowerCase() === "live" ? "live" : "test"; }
function paystackKeys() {
  const mode = paystackMode();
  const clean = v => String(v || "").trim().replace(/^["']|["']$/g, "");
  // Preferred names first; then legacy names, accepted only if the key prefix matches the active mode.
  const pick = (names, prefix) => {
    for (const n of names) { const v = clean(process.env[n]); if (v && v.startsWith(prefix)) return v; }
    return "";
  };
  return mode === "live"
    ? { mode, publicKey: pick(["PAYSTACK_LIVE_PUBLIC_KEY", "PAYSTACK_PUBLIC_KEY"], "pk_live_"), secretKey: pick(["PAYSTACK_LIVE_SECRET_KEY", "PAYSTACK_SECRET_KEY"], "sk_live_") }
    : { mode, publicKey: pick(["PAYSTACK_TEST_PUBLIC_KEY", "PAYSTACK_PUBLIC_KEY"], "pk_test_"), secretKey: pick(["PAYSTACK_TEST_SECRET_KEY", "PAYSTACK_SECRET_KEY"], "sk_test_") };
}
const recentlyBanned = new Map();   // uid -> time of ban (kept 1 hour, the life of a sign-in token)
async function authenticatedUid(req) {
  const token = req.headers.authorization?.startsWith("Bearer ") ? req.headers.authorization.slice(7) : null;
  if (!token) throw new Error("Unauthorized");
  let decoded;
  try {
    decoded = await admin.auth().verifyIdToken(token);
  } catch (_) {
    throw new Error("Unauthorized");
  }
  const bannedAt = recentlyBanned.get(decoded.uid);
  if (bannedAt) {
    if (Date.now() - bannedAt < 60 * 60 * 1000) throw new Error("Unauthorized");
    recentlyBanned.delete(decoded.uid);
  }
  return decoded.uid;
}
// Wallet safety helpers: the admin "walletOpsPaused" / "emergencyLock" switches and the min/max settings are enforced here.
async function walletSettings() {
  try { return (await db.ref("platformSettings").once("value")).val() || {}; } catch (_) { return {}; }
}
function assertWalletOpen(settings) {
  if (settings.emergencyLock === true || settings.walletOpsPaused === true) {
    const e = new Error("Wallet operations are temporarily paused. Please try again later.");
    e.status = 503;
    throw e;
  }
}
function topupLimits(settings) {
  const envMin = Number(process.env.MIN_TOPUP_NAIRA || 100), envMax = Number(process.env.MAX_TOPUP_NAIRA || 100000);
  const min = Number(settings.minTopup) > 0 ? Number(settings.minTopup) : envMin;
  const max = Number(settings.maxTopup) > 0 ? Number(settings.maxTopup) : envMax;
  return { min, max: Math.max(min, max) };
}
const PIN_MAX_FAILS = 5, PIN_LOCK_MS = 15 * 60 * 1000;



// -----------------------------------------------------
// ACCOUNT ACTIVATION — called by login.html and signup after verification
// -----------------------------------------------------
// FINAL REGISTRATION ACTIVATION — verify Firebase Auth state on the server.
// Client-submitted emailVerified/phoneVerified values are never trusted.
// -----------------------------------------------------
// Phone verification stays built in but is optional until REQUIRE_PHONE_VERIFICATION=true is set on Render.
const REQUIRE_PHONE_VERIFICATION = String(process.env.REQUIRE_PHONE_VERIFICATION || "").toLowerCase() === "true";
// Same for email: optional until REQUIRE_EMAIL_VERIFICATION=true is set on Render.
const REQUIRE_EMAIL_VERIFICATION = String(process.env.REQUIRE_EMAIL_VERIFICATION || "").toLowerCase() === "true";
// Feature switches: must stay above every user route.
registerFeatureGate({ app, db, requireAdmin, writeAudit, adminResponseError });

app.post("/api/auth/complete-registration", async (req, res) => {
  let uid;
  try {
    uid = await authenticatedUid(req);
  } catch (_) {
    return res.status(401).json({ ok: false, error: "Please sign in again." });
  }

  try {
    const [authUser, profileSnap] = await Promise.all([
      admin.auth().getUser(uid),
      db.ref(`users/${uid}`).once("value")
    ]);
    const profile = profileSnap.val();

    if (authUser.disabled || !profile || !authUser.email || String(profile.email || "").trim().toLowerCase() !== authUser.email.toLowerCase()) {
      return res.status(403).json({ ok: false, error: "Registration cannot be completed." });
    }
    if (REQUIRE_EMAIL_VERIFICATION && !authUser.emailVerified) {
      return res.status(409).json({ ok: false, code: "EMAIL_NOT_VERIFIED", error: "Verify your email address first." });
    }
    if (REQUIRE_PHONE_VERIFICATION && !authUser.phoneNumber) {
      return res.status(409).json({ ok: false, code: "PHONE_NOT_VERIFIED", error: "Verify your phone number first." });
    }
    const phoneIsVerified = !!authUser.phoneNumber;

    const normalizedProfilePhone = String(profile.phone || "").replace(/[^+\d]/g, "");
    const normalizedAuthPhone = String(authUser.phoneNumber || "").replace(/[^+\d]/g, "");
    if (phoneIsVerified && (!normalizedProfilePhone || normalizedProfilePhone !== normalizedAuthPhone)) {
      return res.status(409).json({ ok: false, code: "PHONE_MISMATCH", error: "The verified phone number does not match your saved profile number." });
    }

    const username = String(profile.username || "").trim().toLowerCase();
    const fullName = String(profile.fullName || profile.fullname || "").trim();
    const role = String(profile.role || "").trim();
    const skill = String(profile.skill || profile.skills || "").trim();
    if (!fullName || !/^[a-z0-9_]{3,20}$/.test(username) || !role || !skill) {
      return res.status(409).json({ ok: false, code: "PROFILE_INCOMPLETE", error: "Complete your required profile details first." });
    }

    const [usernameSnap, publicProfileSnap] = await Promise.all([
      db.ref(`usernameIndex/${username}`).once("value"),
      db.ref(`publicProfiles/${uid}`).once("value")
    ]);
    if (usernameSnap.val() !== uid || !publicProfileSnap.exists() || publicProfileSnap.val()?.uid !== uid || publicProfileSnap.val()?.username !== username) {
      return res.status(409).json({ ok: false, code: "PROFILE_NOT_READY", error: "Your profile setup is not complete. Please return to signup and try again." });
    }

    const now = admin.database.ServerValue.TIMESTAMP;
    await db.ref(`users/${uid}`).update({
      emailVerified: !!authUser.emailVerified,
      ...(authUser.emailVerified ? { emailVerifiedAt: now } : {}),
      phoneVerified: phoneIsVerified,
      ...(phoneIsVerified ? { phoneVerifiedAt: now } : {}),
      registrationStatus: "active",
      accountActivatedAt: now
    });

    return res.json({ ok: true, registrationStatus: "active" });
  } catch (error) {
    console.error("[Registration activation] Failed:", error.message);
    return res.status(500).json({ ok: false, error: "We could not complete your registration. Please try again." });
  }
});


// =====================================================================
// ADMIN AUTHORIZATION + AUDIT — all privileged actions are server-checked
// =====================================================================
const ADMIN_MODULES = new Set(['tasks', 'campaigns', 'withdrawals', 'campus', 'support', 'verification', 'moderation', 'trueConnection', 'business', 'airtimeCash']); // AUDIT: airtimeCash added so a Normal Admin can be assigned Airtime to Cash. dataAirtime (sales) stays Super Admin only.
async function requireAdmin(req, permission = null) {
  const uid = await authenticatedUid(req);
  const authUser = await admin.auth().getUser(uid).catch(() => null);
  if (!authUser || authUser.disabled || !authUser.emailVerified) throw new Error('Forbidden');
  const snap = await db.ref(`admins/${uid}`).once('value');
  const raw = snap.val();
  if (!raw) throw new Error('Forbidden');
  const record = raw === true ? { role: 'super_admin', status: 'active', name: 'Super Admin' } : raw;
  const adminStatus = record.status || 'active';

  if (adminStatus !== 'active') {
  throw new Error('Forbidden');
   }
  if (!['super_admin', 'normal_admin'].includes(record.role)) throw new Error('Forbidden');
  if (permission && record.role !== 'super_admin') {
    const allowed = permission === 'tc:moderate'
      ? record.permissions?.trueConnection === true
      : record.permissions?.[permission] === true;
    if (!allowed) throw new Error('Forbidden');
  }
  return { uid, role: record.role, name: record.name || record.fullName || 'Admin', permissions: record.permissions || {}, status: record.status || 'active' };
}
async function writeAudit(actor, action, targetType = 'platform', targetId = '', reason = '', before = null, after = null) {
  const entry = {
    adminUid: actor.uid, adminName: actor.name || 'Admin', role: actor.role,
    action: String(action || 'admin_action').slice(0, 120), targetType: String(targetType || '').slice(0, 80),
    targetId: String(targetId || '').slice(0, 160), reason: String(reason || '').slice(0, 500),
    before: before == null ? null : before, after: after == null ? null : after, createdAt: Date.now()
  };
  const ref = db.ref('adminAuditLog').push();
  await ref.set(entry);
  await db.ref('admin_logs').push().set(entry);
  return ref.key;
}
function adminResponseError(res, error) {
  const status = error.message === 'Unauthorized' ? 401 : error.message === 'Forbidden' ? 403 : 400;
  return res.status(status).json({ ok: false, error: status === 403 ? 'You do not have permission for this action.' : error.message || 'Admin action failed.' });
}
app.get('/api/admin/me', async (req, res) => {
  try { return res.json({ ok: true, admin: await requireAdmin(req) }); }
  catch (e) { return adminResponseError(res, e); }
});
app.post('/api/admin/log', async (req, res) => {
  try { const actor = await requireAdmin(req); const id = await writeAudit(actor, req.body?.action || 'admin_log'); return res.json({ ok: true, id }); }
  catch (e) { return adminResponseError(res, e); }
});
app.post('/api/admin/manager/grant', async (req, res) => {
  try {
    const actor = await requireAdmin(req);
    if (actor.role !== 'super_admin') throw new Error('Forbidden');
    const uid = String(req.body?.uid || '').trim();
    if (!/^[A-Za-z0-9_-]{20,128}$/.test(uid)) throw new Error('Invalid user ID.');
    const authUser = await admin.auth().getUser(uid);
    if (authUser.disabled) throw new Error('This account is disabled.');
    const current = await db.ref(`admins/${uid}`).once('value');
    if (current.exists()) throw new Error('This user already has an admin record.');
    const record = { name: String(req.body?.name || authUser.displayName || 'Admin').slice(0,100), phone: String(req.body?.phone || '').slice(0,30), role: 'normal_admin', status: 'active', permissions: {}, createdAt: Date.now(), createdBy: actor.uid };
    await db.ref(`admins/${uid}`).set(record);
    await writeAudit(actor, 'grant_admin_access', 'admin', uid, '', null, { role: record.role, status: record.status });
    return res.json({ ok: true });
  } catch (e) { return adminResponseError(res, e); }
});
app.post('/api/admin/manager/update', async (req, res) => {
  try {
    const actor = await requireAdmin(req);
    if (actor.role !== 'super_admin') throw new Error('Forbidden');
    const uid = String(req.body?.uid || '').trim();
    if (!uid || uid === actor.uid) throw new Error('You cannot change your own admin record here.');
    const targetRef = db.ref(`admins/${uid}`); const snap = await targetRef.once('value');
    if (!snap.exists()) throw new Error('Admin not found.');
    const old = snap.val(); if (old === true || old.role === 'super_admin') throw new Error('Super Admin records cannot be changed here.');
    const patch = {};
    if (req.body?.status !== undefined) {
      if (!['active','banned','disabled'].includes(req.body.status)) throw new Error('Invalid admin status.');
      patch.status = req.body.status;
    }
    if (req.body?.permissions !== undefined) {
      const perms = req.body.permissions || {};
      const keys = Object.keys(perms).filter(k => perms[k] === true);
      if (keys.length > 3) throw new Error('A Normal Admin can have no more than 3 assigned modules.');
      if (keys.some(k => !ADMIN_MODULES.has(k))) throw new Error('One or more permissions are not available in V1.');
      patch.permissions = Object.fromEntries([...ADMIN_MODULES].map(k => [k, keys.includes(k)]));
    }
    if (!Object.keys(patch).length) throw new Error('No valid admin changes supplied.');
    await targetRef.update(patch);
    await writeAudit(actor, 'update_admin', 'admin', uid, '', old, patch);
    return res.json({ ok: true });
  } catch (e) { return adminResponseError(res, e); }
});
app.post('/api/admin/wallet/adjust', async (req, res) => {
  try {
    const actor = await requireAdmin(req);
    if (actor.role !== 'super_admin') throw new Error('Forbidden');
    const uid = String(req.body?.uid || '').trim();
    const amount = Number(req.body?.amount);
    const reason = String(req.body?.reason || '').trim().slice(0,500);
    if (!uid || uid === actor.uid || !Number.isFinite(amount) || amount === 0 || Math.abs(amount) > 1000000 || reason.length < 10) throw new Error('Provide a valid user, adjustment amount (maximum ₦1,000,000), and a reason of at least 10 characters.');
    const adjustmentId = db.ref(`walletLedger/${uid}`).push().key;
    const userRef = db.ref(`users/${uid}`);
    const targetSnap = await userRef.once('value');
    if (!targetSnap.exists()) throw new Error('User not found.');
    const ledgerRef = db.ref(`walletLedger/${uid}/${adjustmentId}`);
    await ledgerRef.set({ type:'admin_adjustment', direction:amount>0?'credit':'debit', amount:Math.abs(amount), signedAmount:amount, reference:adjustmentId, description:reason, status:'processing', createdAt:Date.now(), adminUid:actor.uid, adminName:actor.name });
    const result = await userRef.transaction(user => {
      if (user === null) return user;   // first local run is null in the Admin SDK: let Firebase retry with the real value
      const claims = user.adminWalletAdjustments || {};
      if (claims[adjustmentId]) return user;
      const balance = Number(user.walletBalance || 0);
      const next = Math.round((balance + amount) * 100) / 100;
      if (!Number.isFinite(next) || next < 0) return;
      user.walletBalance = next;
      claims[adjustmentId] = { amount, reason, by:actor.uid, at:Date.now() };
      user.adminWalletAdjustments = claims;
      return user;
    });
    if (!result.committed) {
      await ledgerRef.update({ status:'failed', failedAt:Date.now(), failureReason:'Wallet transaction was not committed.' });
      throw new Error('Wallet adjustment was not committed. Check the user balance and try again.');
    }
    await ledgerRef.update({ status:'completed', completedAt:Date.now(), balanceAfter:Number(result.snapshot.val()?.walletBalance || 0) });
    await writeAudit(actor, 'admin_wallet_adjustment', 'userWallet', uid, reason, { balanceBefore:Number(targetSnap.val()?.walletBalance || 0) }, { amount, adjustmentId, balanceAfter:Number(result.snapshot.val()?.walletBalance || 0) });
    await db.ref(`notifications/${uid}/wallet_adjust_${adjustmentId}`).set({ type:'wallet_adjustment', amount, message:amount>0?`An admin adjustment of ₦${amount.toLocaleString()} was credited to your wallet.`:`An admin adjustment of ₦${Math.abs(amount).toLocaleString()} was debited from your wallet.`, createdAt:Date.now(), read:false });
    return res.json({ok:true, adjustmentId, balance:Number(result.snapshot.val()?.walletBalance || 0)});
  } catch (e) { return adminResponseError(res, e); }
});
app.post('/api/admin/user/ban', async (req, res) => {
  try {
    const actor = await requireAdmin(req, 'support');
    const uid = String(req.body?.uid || '').trim();
    const banned = req.body?.banned === true;
    const reason = String(req.body?.reason || '').trim().slice(0,500);
    if (!uid || uid === actor.uid) throw new Error('Invalid target user.');
    const userRef = db.ref(`users/${uid}`); const snap = await userRef.once('value');
    if (!snap.exists()) throw new Error('User not found.');
    const before = { banned: snap.val().banned === true, status: snap.val().status || 'active' };
    await userRef.update({ banned, status: banned ? 'banned' : 'active', bannedAt: banned ? Date.now() : null, bannedBy: banned ? actor.uid : null, banReason: banned ? (reason || 'Policy violation') : null });
    if (banned) { recentlyBanned.set(uid, Date.now()); try { await admin.auth().revokeRefreshTokens(uid); } catch (_) {} }
    else { recentlyBanned.delete(uid); }
    await writeAudit(actor, banned ? 'ban_user' : 'unban_user', 'user', uid, reason, before, { banned, status: banned ? 'banned' : 'active' });
    await db.ref(`notifications/${uid}`).push({ type: 'account_status', message: banned ? 'Your MudyHub account has been restricted. Contact support for assistance.' : 'Your MudyHub account restriction has been lifted.', createdAt: Date.now(), read: false });
    return res.json({ ok: true });
  } catch (e) { return adminResponseError(res, e); }
});
app.post('/api/admin/task/review', async (req, res) => {
  try {
    const actor = await requireAdmin(req, 'tasks');
    const id = String(req.body?.id || '').trim(); const decision = req.body?.decision;
    const reason = String(req.body?.reason || '').trim().slice(0,500);
    if (!id || !['approve','reject'].includes(decision)) throw new Error('Invalid task review request.');
    const itemRef = db.ref(`submissions/${id}`); const snap = await itemRef.once('value');
    if (!snap.exists()) throw new Error('Submission not found.');
    const item = snap.val();
    if (item.status === 'approved' || item.status === 'rejected') throw new Error('This submission has already been reviewed.');
    const uid = String(item.userId || item.uid || ''); if (!uid) throw new Error('Submission has no user ID.');
    if (decision === 'reject') {
      // Give the slot back (once) and let the user try again.
      if (item.slotReserved === true && item.campaignId && ['campaigns','adminCreatedTasks','adminAds'].includes(item.srcNode)) {
        const rel = await db.ref(`slotReleases/${id}`).transaction(cur => cur ? undefined : { at: Date.now() });
        if (rel.committed) {
          const field = item.srcNode === 'adminAds' ? 'viewsCompleted' : 'completedSlots';
          await db.ref(`${item.srcNode}/${item.campaignId}/${field}`).transaction(cur => Math.max(0, Number(cur || 0) - 1));
          await db.ref(`taskClaims/${item.campaignId}/${uid}`).remove();
        }
      }
      await itemRef.update({ status: 'rejected', rejectionReason: reason || 'Submission did not meet the task requirements.', reviewedAt: Date.now(), reviewedBy: actor.uid });
      await db.ref(`notifications/${uid}`).push({ type:'task_rejected', message:`Your task submission was rejected. Reason: ${reason || 'Submission did not meet the task requirements.'}`, createdAt:Date.now(), read:false });
      await writeAudit(actor, 'reject_task_submission', 'submission', id, reason, {status:item.status}, {status:'rejected'});
      return res.json({ ok:true, status:'rejected' });
    }
    // Never trust a reward typed into the browser: take it from the campaign/task record when one exists.
    let gross = Number(item.rewardAmount || 0);
    const sourceId = String(item.campaignId || '').trim();
    let srcNode = null, srcData = null;
    if (sourceId && !/[.#$\[\]\/]/.test(sourceId)) {
      for (const node of ['campaigns', 'adminCreatedTasks', 'adminAds']) {
        const src = (await db.ref(`${node}/${sourceId}`).once('value')).val();
        const trusted = src ? Number(src.reward ?? src.rewardPerAction ?? src.rewardPerView ?? 0) : 0;
        if (Number.isFinite(trusted) && trusted > 0) { gross = trusted; srcNode = node; srcData = src; break; }
      }
    }
    if (!Number.isFinite(gross) || gross <= 0 || gross > 1000000) throw new Error('Invalid task reward amount.');
    const settings = (await db.ref('platformSettings').once('value')).val() || {};
    const rate = Math.min(1, Math.max(0, Number(settings.platformFeeRate ?? 0.20)));
    const calculatedFee = Math.round(gross * rate * 100) / 100;
    const calculatedNet = Math.round((gross - calculatedFee) * 100) / 100;
    const userRef = db.ref(`users/${uid}`);
    let alreadyCredited = false, net = calculatedNet, fee = calculatedFee;
    const credit = await userRef.transaction(user => {
      if (user === null) return user;   // first local run is null in the Admin SDK: let Firebase retry with the real value
      const claims = user.adminCreditClaims || {};
      const existing = claims[`task_${id}`];
      if (existing) { alreadyCredited = true; net = Number(existing.net || calculatedNet); fee = Number(existing.fee || calculatedFee); return user; }
      user.walletBalance = Number(user.walletBalance || 0) + calculatedNet;
      user.lifetimeEarned = Number(user.lifetimeEarned || 0) + calculatedNet;
      claims[`task_${id}`] = { net: calculatedNet, fee: calculatedFee, gross, at: Date.now() }; user.adminCreditClaims = claims;
      return user;
    });
    if (!credit.committed || !credit.snapshot.exists()) throw new Error('Wallet credit could not be committed.');
    const ts = Date.now();
    if (fee > 0 && !alreadyCredited) {
      const revenueClaim = await db.ref(`platformRevenue/creditClaims/task_${id}`).transaction(cur => cur ? undefined : { by:actor.uid, at:ts, fee });
      if (revenueClaim.committed) {
        await db.ref('platformRevenue/total').transaction(v => Number(v || 0) + fee);
        await db.ref('platformRevenue/bySource/earning_hub').transaction(v => Number(v || 0) + fee);
        await db.ref('platformRevenue/recent').push({ amount:fee, gross, userShare:net, source:'earning_hub', sourceId:id, userId:uid, description:item.campaignTitle || 'Earning Hub task payout', createdAt:ts });
      }
    }
    await db.ref(`walletLedger/${uid}/task_${id}`).set({ type:'earning', direction:'credit', amount:net, gross, fee, reference:id, description:item.campaignTitle || 'Earning Hub task payout', status:'completed', createdAt:ts, adminUid:actor.uid });
    await itemRef.update({ status:'approved', reviewedAt:ts, reviewedBy:actor.uid, netCredited:net, platformFee:fee });
    await db.ref(`notifications/${uid}/task_${id}`).set({ type:'payout', amount:net, gross, fee, message:`Your task reward of ₦${net.toLocaleString()} has been credited to your wallet.`, createdAt:ts, read:false });
    await writeAudit(actor, 'approve_task_submission', 'submission', id, '', {status:item.status, reward:gross}, {status:'approved', netCredited:net, platformFee:fee});
    return res.json({ ok:true, status:'approved', netCredited:net, platformFee:fee });
  } catch (e) { return adminResponseError(res, e); }
});
app.post('/api/admin/withdrawal/action', async (req, res) => {
  try {
    const actor = await requireAdmin(req, 'withdrawals');
    const id = String(req.body?.id || '').trim(); const action = req.body?.action;
    const reason = String(req.body?.reason || '').trim().slice(0,500);
    if (!id || !['approve','reject_refund','fraud_review','force_approve'].includes(action)) throw new Error('Invalid withdrawal action.');
    if (action === 'force_approve' && actor.role !== 'super_admin') throw new Error('Forbidden');
    const reqRef = db.ref(`withdrawalRequests/${id}`); const snap = await reqRef.once('value');
    if (!snap.exists()) throw new Error('Withdrawal request not found.');
    const w = snap.val(); const uid = String(w.uid || w.userId || ''); const amount = Number(w.amount || 0);
    if (!uid || !Number.isFinite(amount) || amount <= 0) throw new Error('Withdrawal record is incomplete.');
    // A withdrawal sent to fraud review (status "processing") must still be resolvable, otherwise the user's funds stay reserved forever.
    const inFraudReview = w.status === 'processing' && w.payoutStatus === 'fraud_review';
    if (w.status !== 'pending' && !inFraudReview) throw new Error('This withdrawal is no longer awaiting review.');
    if (inFraudReview && action === 'fraud_review') throw new Error('This withdrawal is already under security review.');
    if (inFraudReview && action === 'approve') throw new Error('This withdrawal is under security review. Refund it, or ask a super admin to force-approve it with a reason.');
    if (action === 'approve' || action === 'force_approve') {
      if (action === 'force_approve' && reason.length < 10) throw new Error('Force-approval requires a reason of at least 10 characters.');
      await reqRef.update({ status:'approved', payoutStatus:'approved_awaiting_manual_payout', payoutNotice:'Admin approved this request; bank payout must be completed and confirmed separately.', approvedAt:Date.now(), approvedBy:actor.uid, ...(inFraudReview ? {rejectionReason:null, fraudReviewClearedAt:Date.now()} : {}), ...(action === 'force_approve' ? {forceApprovedBy:actor.uid, forceApproveReason:reason} : {}) });
      await db.ref(`notifications/${uid}`).push({ type:'withdrawal_approved', amount, message:`Your withdrawal of ₦${amount.toLocaleString()} has been approved. Bank payout is not yet confirmed.`, createdAt:Date.now(), read:false });
      await writeAudit(actor, action === 'force_approve' ? 'force_approve_withdrawal' : 'approve_withdrawal', 'withdrawal', id, reason, {status:w.status}, {status:'approved', payoutStatus:'approved_awaiting_manual_payout'});
      return res.json({ok:true,status:'approved'});
    }
    if (action === 'fraud_review') {
      if (reason.length < 5) throw new Error('Provide a fraud-review reason of at least 5 characters.');
      await db.ref(`users/${uid}`).update({ walletFrozen:true, walletFrozenAt:Date.now(), walletFrozenBy:actor.uid, walletFreezeReason:reason });
      await reqRef.update({ status:'processing', payoutStatus:'fraud_review', rejectionReason:reason, fraudReviewAt:Date.now(), fraudReviewBy:actor.uid });
      await writeAudit(actor, 'withdrawal_fraud_review', 'withdrawal', id, reason, {status:w.status}, {status:'processing', payoutStatus:'fraud_review'});
      await db.ref(`notifications/${uid}`).push({ type:'withdrawal_review', message:'Your withdrawal is under additional security review. The requested funds remain reserved.', createdAt:Date.now(), read:false });
      return res.json({ok:true,status:'processing'});
    }
    if (!reason) throw new Error('A rejection reason is required.');
    const userRef = db.ref(`users/${uid}`);
    let alreadyRefunded = false;
    const refund = await userRef.transaction(user => {
      if (user === null) return user;   // first local run is null in the Admin SDK: let Firebase retry with the real value
      const claims = user.adminRefundClaims || {};
      if (claims[`withdrawal_${id}`]) { alreadyRefunded = true; return user; }
      user.walletBalance = Number(user.walletBalance || 0) + amount;
      claims[`withdrawal_${id}`] = { amount, at: Date.now() }; user.adminRefundClaims = claims;
      return user;
    });
    if (!refund.committed || !refund.snapshot.exists()) throw new Error('User record is unavailable; refund was not processed.');
    await reqRef.update({ status:'rejected', rejectionReason:reason, rejectedAt:Date.now(), refundedAt:Date.now(), refundedAmount:amount, refundProcessedBy:actor.uid });
    if (w.ledgerId) await db.ref(`walletLedger/${uid}/${w.ledgerId}`).update({status:'refunded', refundedAt:Date.now(), refundReason:reason});
    await db.ref(`walletLedger/${uid}/withdrawal_refund_${id}`).set({type:'withdrawal_refund',direction:'credit',amount,reference:id,description:'Refund for rejected withdrawal',status:'completed',createdAt:Date.now(),adminUid:actor.uid});
    await db.ref(`notifications/${uid}/withdrawal_rejected_${id}`).set({type:'withdrawal_rejected',amount,message:`Withdrawal rejected. ${reason}. Funds returned to your wallet.`,createdAt:Date.now(),read:false});
    await writeAudit(actor, 'reject_withdrawal_refund', 'withdrawal', id, reason, {status:w.status}, {status:'rejected', refundedAmount:amount});
    return res.json({ok:true,status:'rejected',refundedAmount:amount});
  } catch (e) { return adminResponseError(res, e); }
});

app.post('/api/admin/campaign/review', async (req, res) => {
  try {
    const actor = await requireAdmin(req, 'campaigns');
    const id = String(req.body?.id || '').trim();
    const node = req.body?.node === 'adminAds' ? 'adminAds' : 'campaigns';
    const decision = req.body?.decision;
    const reason = String(req.body?.reason || '').trim().slice(0, 500);

    if (!id || !['approve', 'reject'].includes(decision)) {
      throw new Error('Invalid campaign review request.');
    }

    if (decision === 'reject' && !reason) {
      throw new Error('A rejection reason is required.');
    }

    const itemRef = db.ref(`${node}/${id}`);
    const now = Date.now();

    // Atomically claim approval or rejection.
    // Cancellation uses the same item transaction, so only one decision wins.
    const claim = await itemRef.transaction(current => {
      if (!current) return;

      const expectedType = decision === 'reject'
        ? 'admin_reject'
        : 'admin_approve';

      // Allow the same decision to resume after an interrupted request.
      if (
        current.status === (decision === 'reject' ? 'rejected' : 'active') &&
        current.decisionType === expectedType
      ) {
        return current;
      }

      // Only items awaiting review can receive a new decision.
      if (!['pending', 'review'].includes(current.status)) {
        return;
      }

      return {
        ...current,
        status: decision === 'reject' ? 'rejected' : 'active',
        decisionType: expectedType,
        decisionAt: now,
        reviewedAt: now,
        reviewedBy: actor.uid,
        ...(decision === 'reject' ? { rejectionReason: reason } : {})
      };
    });

    if (!claim.committed || !claim.snapshot.exists()) {
      throw new Error('This campaign has already been processed by another request.');
    }

    const item = claim.snapshot.val();
    const creatorUid = String(item.creatorId || item.userId || '');

    if (decision === 'reject') {
      const escrow = Math.max(0, Number(item.totalEscrowLocked || 0));

      if (escrow > 0 && creatorUid) {
        // Same refund claim used by owner cancellation.
        await db.ref(`users/${creatorUid}`).transaction(user => {
          if (user === null) return user;

          const claims = user.adminRefundClaims || {};

          if (claims[`campaign_${id}`]) {
            return user;
          }

          user.walletBalance = Number(user.walletBalance || 0) + escrow;
          claims[`campaign_${id}`] = {
            amount: escrow,
            at: Date.now()
          };
          user.adminRefundClaims = claims;

          return user;
        }).then(async refund => {
          if (!refund.committed || !refund.snapshot.exists()) {
            throw new Error('Campaign escrow refund could not be committed. Retry the review.');
          }
        });

        // Always write the ledger, including on retry.
        await db.ref(`walletLedger/${creatorUid}/campaign_refund_${id}`).set({
          type: 'campaign_refund',
          direction: 'credit',
          amount: escrow,
          reference: id,
          description: 'Refund for rejected Promote campaign',
          status: 'completed',
          createdAt: Date.now(),
          adminUid: actor.uid
        });
      }

      // Clear escrow only after the refund and ledger have completed.
      await itemRef.update({
        totalEscrowLocked: 0,
        escrowReleasedAt: Date.now()
      });

      if (creatorUid) {
        await db.ref(`notifications/${creatorUid}/campaign_rejected_${id}`).set({
          type: 'campaign_rejected',
          message: `Your campaign was rejected. Reason: ${reason}${escrow > 0 ? ' Escrow was returned to your wallet.' : ''}`,
          createdAt: Date.now(),
          read: false
        });
      }

      await writeAudit(
        actor,
        'reject_campaign',
        'campaign',
        id,
        reason,
        { status: item.status, totalEscrowLocked: escrow },
        { status: 'rejected', refunded: escrow }
      );

      return res.json({
        ok: true,
        status: 'rejected',
        refunded: escrow
      });
    }

    if (creatorUid) {
      await db.ref(`notifications/${creatorUid}/campaign_approved_${id}`).set({
        type: 'campaign_approved',
        message: 'Your Promote campaign is now live.',
        createdAt: Date.now(),
        read: false
      });
    }

    await writeAudit(
      actor,
      'approve_campaign',
      'campaign',
      id,
      '',
      { status: item.status },
      { status: 'active' }
    );

    return res.json({ ok: true, status: 'active' });

  } catch (e) {
    return adminResponseError(res, e);
  }
});

app.post('/api/admin/support/resolve', async (req, res) => {
  try {
    const actor = await requireAdmin(req, 'support'); const id = String(req.body?.id || '').trim();
    if (!id) throw new Error('Ticket ID is required.');
    const ticketRef = db.ref(`supportTickets/${id}`); const snap = await ticketRef.once('value');
    if (!snap.exists()) throw new Error('Support ticket not found.');
    const before = snap.val(); await ticketRef.update({status:'resolved',resolvedAt:Date.now(),resolvedBy:actor.uid});
    await writeAudit(actor, 'resolve_support_ticket', 'supportTicket', id, '', {status:before.status}, {status:'resolved'});
    return res.json({ok:true});
  } catch (e) { return adminResponseError(res, e); }
});
app.post('/api/admin/settings', async (req, res) => {
  try {
    const actor = await requireAdmin(req); if (actor.role !== 'super_admin') throw new Error('Forbidden');
    const input = req.body?.updates || {}; const allowed = ['platformFeeRate','minWithdrawal','minTopup','maxTopup','referralBonus','requireAdminApproval','campusVerificationRequired','announcement','announcementActive','maintenanceMode','maintenanceMessage','supportEmail','supportWhatsApp','featureFlags','emergencyLock','walletOpsPaused','trueConnectionEnabled','trueConnectionRequiresApproval'];
    const patch = {}; for (const key of allowed) if (Object.prototype.hasOwnProperty.call(input,key)) patch[key] = input[key];
    if (!Object.keys(patch).length) throw new Error('No supported V1 settings supplied.');
    if (patch.platformFeeRate !== undefined && (!Number.isFinite(Number(patch.platformFeeRate)) || Number(patch.platformFeeRate)<0 || Number(patch.platformFeeRate)>1)) throw new Error('Platform fee rate must be between 0 and 1.');
    if (patch.minTopup !== undefined && (!Number.isFinite(Number(patch.minTopup)) || Number(patch.minTopup)<0)) throw new Error('Minimum top-up is invalid.');
    if (patch.maxTopup !== undefined && (!Number.isFinite(Number(patch.maxTopup)) || Number(patch.maxTopup)<0)) throw new Error('Maximum top-up is invalid.');
    if (patch.minTopup !== undefined && patch.maxTopup !== undefined && Number(patch.maxTopup)<Number(patch.minTopup)) throw new Error('Maximum top-up cannot be lower than minimum top-up.');
    for (const k of ['emergencyLock','walletOpsPaused','trueConnectionEnabled','trueConnectionRequiresApproval']) if (patch[k] !== undefined && typeof patch[k] !== 'boolean') throw new Error('Invalid value for ' + k + '.');
    if (patch.featureFlags !== undefined) {
      const flags = patch.featureFlags || {}; const allowedFlags = new Set(['earningHubEnabled','jobsEnabled','campusEnabled','aiEnabled','socialEnabled']);
      if (Object.keys(flags).some(k => !allowedFlags.has(k) || typeof flags[k] !== 'boolean')) throw new Error('Only V1 feature flags are supported.');
      patch.featureFlags = flags;
    }
    const before = (await db.ref('platformSettings').once('value')).val() || {};
    await db.ref('platformSettings').update({...patch, updatedAt:Date.now(), updatedBy:actor.uid});
    await writeAudit(actor, 'update_platform_settings', 'platformSettings', 'root', '', before, patch);
    return res.json({ok:true});
  } catch (e) { return adminResponseError(res, e); }
});
app.post('/api/admin/publish', async (req, res) => {
  try {
    const actor = await requireAdmin(req); if (actor.role !== 'super_admin') throw new Error('Forbidden');
    const type = String(req.body?.type || ''); const p = req.body?.payload || {};
    const title = String(p.title || '').trim().slice(0,120); if (title.length < 3) throw new Error('Enter a valid title.');
    const now = Date.now(); let node, payload;
    if (type === 'campaign') {
      const reward=Number(p.reward), slots=Math.floor(Number(p.totalSlots));
      if (!Number.isFinite(reward) || reward < 20 || !Number.isInteger(slots) || slots<1 || slots>100000) throw new Error('Invalid campaign reward or target slots.');
      if (!/^https?:\/\//i.test(String(p.targetUrl||'')) || String(p.instructions||'').trim().length<20) throw new Error('Campaign URL or instructions are invalid.');
      const required=reward*slots; const external=p.isExternalCustomerCampaign===true;
      if (external && (String(p.customerName||'').trim().length<2 || Number(p.customerPaymentReceived)<required)) throw new Error('External customer payment must cover the complete campaign budget.');
      node='campaigns';
      payload={
        ...p,
        title,
        creatorId:"",
        creatorName:"MudyHub",
        creatorAvatar:"favicon.png",
        createdByAdmin:true,
        status:"active",
        createdAt:now,
        updatedAt:now,
        totalSlots:slots,
        completedSlots:0,
        reward,
        platformBudget:external?0:required,
        customerOutstanding:external?Math.max(0,required-Number(p.customerPaymentReceived)):0
      };
    } else if (type === 'ad' || type === 'sponsored_ad' || type === 'sponsoredAd' || type === 'adminAds') {
      const reward=Number(p.reward), slots=Math.floor(Number(p.totalSlots));
      if (!Number.isFinite(reward) || reward < 20 || !Number.isInteger(slots) || slots<1 || slots>100000) throw new Error('Invalid ad reward or target slots.');
      if (!/^https?:\/\//i.test(String(p.targetUrl||''))) throw new Error('Ad URL is invalid.');
      const required=reward*slots; const external=p.isExternalCustomerCampaign===true;
      if (external && (String(p.customerName||'').trim().length<2 || Number(p.customerPaymentReceived)<required)) throw new Error('External customer payment must cover the complete ad budget.');
      node='adminAds'; payload={...p,title,creatorId:actor.uid,creatorName:actor.name,createdByAdmin:true,status:'active',createdAt:now,updatedAt:now,totalSlots:slots,rewardPerView:reward,platformBudget:external?0:required,customerOutstanding:external?Math.max(0,required-Number(p.customerPaymentReceived)):0};
    } else if (type === 'job') {
      const budget=Number(p.budget); if (!Number.isFinite(budget)||budget<0 || String(p.description||'').trim().length<10 || String(p.location||'').trim().length<2) throw new Error('Job description, location or budget is invalid.');
      node='jobs'; payload={...p,title,posterId:actor.uid,posterName:actor.name,createdByAdmin:true,status:'open',createdAt:now,updatedAt:now};
    } else throw new Error('Only V1 campaigns, sponsored ads and jobs can be published here.');
    const ref=db.ref(node).push(); payload.id=ref.key; await ref.set(payload);
    await writeAudit(actor,'publish_v1_content',node,ref.key,'',null,{title,type});
    return res.json({ok:true,id:ref.key,node});
  } catch (e) { return adminResponseError(res, e); }
});
// Rules Test: returns the live published database rules (Super Admin only) so the scanner can read them.
app.get('/api/admin/rules-test/live-rules', async (req, res) => {
  try {
    const actor = await requireAdmin(req); if (actor.role !== 'super_admin') throw new Error('Forbidden');
    if (typeof db.getRules !== 'function') throw new Error('This firebase-admin version cannot read the rules.');
    const rules = String(await db.getRules());
    await writeAudit(actor, 'rules_scan_read', 'platformSettings', 'rules', '', null, { bytes: rules.length });
    return res.json({ ok: true, rules });
  } catch (e) { return adminResponseError(res, e); }
});

// True Connection server routes: matching, eligibility, requests and moderation are server-only.
registerTrueConnection({ app, admin, db, authenticatedUid, requireAdmin, writeAudit });
// V1 admin extras: user lookup/verify, verification (KYC) review, content moderation, mark-withdrawal-paid.
registerAdminV1({ app, admin, db, requireAdmin, writeAudit, adminResponseError });
registerAdminUserDelete({ app, admin, db, requireAdmin, writeAudit, adminResponseError });
registerPromote({ app, admin, db, authenticatedUid });
registerTasks({ app, admin, db, authenticatedUid });
registerRewards({ app, admin, db, authenticatedUid });
registerBusiness({ app, admin, db, authenticatedUid, requireAdmin, writeAudit });
registerJobs({ app, admin, db, authenticatedUid });
registerVerification({ app, admin, db, authenticatedUid, requireAdmin, writeAudit });
registerStorage({ app, admin, db, authenticatedUid, requireAdmin });
registerReviews({ app, admin, db, authenticatedUid });
registerProfile({ app, admin, db, authenticatedUid });
registerFootball({ app, db, authenticatedUid });
registerNews({ app, authenticatedUid });
registerMessageNotify({ app, db, authenticatedUid });
registerSupport({ app, db, authenticatedUid, requireAdmin, writeAudit });
registerAirtimeCash({ app, db, authenticatedUid });
registerDataAirtime({ app, db, authenticatedUid, requireAdmin });
// Campus Hub: AI chat, quiz, SIWES report generator and My Reports.
const campus = registerCampus({ app, admin, db, authenticatedUid });
app.get("/api/payment-config", async (req, res) => {
  const keys = paystackKeys();
  if (!keys.publicKey) return res.status(503).json({ error: `Paystack ${keys.mode} public key is not configured (it must start with pk_${keys.mode}_).` });
  const limits = topupLimits(await walletSettings());
  return res.json({ mode: keys.mode, publicKey: keys.publicKey, minTopup: limits.min, maxTopup: limits.max });
});
app.post("/api/create-topup-intent", async (req, res) => {
  try {
    const uid = await authenticatedUid(req);
    const amount = Number(req.body?.amount);
    const settings = await walletSettings();
    assertWalletOpen(settings);
    const { min, max } = topupLimits(settings);
    if (!Number.isSafeInteger(amount) || amount < min || amount > max) return res.status(400).json({ error: `Top-up must be between ₦${min} and ₦${max}.` });
    const keys = paystackKeys();
    if (!keys.publicKey || !keys.secretKey) return res.status(503).json({ error: `Paystack ${keys.mode} keys are not configured on the server.` });
    const user = await admin.auth().getUser(uid);
    if (!user.email || !user.emailVerified) return res.status(403).json({ error: "Verify your email address before funding your wallet." });
    const reference = `mudy_${keys.mode}_${crypto.randomUUID()}`;
    await db.ref(`topupRefs/${reference}`).set(uid);
    await db.ref(`topupIntents/${uid}/${reference}`).set({ uid, amount, amountKobo: amount * 100, currency: "NGN", mode: keys.mode, status: "created", email: user.email, createdAt: admin.database.ServerValue.TIMESTAMP });
    return res.json({ reference, email: user.email, amount, mode: keys.mode });
  } catch (error) { return res.status(error.status || (error.message === "Unauthorized" ? 401 : 500)).json({ error: error.message || "Could not create payment." }); }
});
class TopupError extends Error { constructor(message, status = 400) { super(message); this.status = status; } }

// One safe place that checks a Paystack payment and credits the wallet exactly once.
// Used by the browser (verify-topup), the Paystack webhook, and the missed-payment recovery check.
async function settleTopup(uid, reference) {
  const keys = paystackKeys();
  if (!keys.secretKey) throw new TopupError(`Paystack ${keys.mode} secret key is not configured.`, 503);
  const intentRef = db.ref(`topupIntents/${uid}/${reference}`);
  const intentSnap = await intentRef.once("value");
  if (!intentSnap.exists()) throw new TopupError("Payment intent not found for this account.");
  const intent = intentSnap.val();
  if (intent.uid !== uid || intent.mode !== keys.mode || intent.status === "cancelled") throw new TopupError("Payment does not match this account or payment mode.");
  const topupRef = db.ref(`walletTopups/${uid}/${reference}`);
  const existing = await topupRef.once("value");
  if (existing.exists() && existing.val()?.status === "completed") return { amount: existing.val().amount, alreadyCredited: true, mode: keys.mode };
  const verifyResponse = await fetch(`https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`, { headers: { Authorization: `Bearer ${keys.secretKey}` } });
  const paystack = await verifyResponse.json().catch(() => ({}));
  const tx = paystack?.data;
  if (!verifyResponse.ok && verifyResponse.status >= 500) throw new TopupError("Paystack is not reachable right now. Try again shortly.", 502);
  if (!paystack?.status || tx?.status !== "success") throw new TopupError("Paystack has not confirmed a successful payment.");
  if (Number(tx.amount) !== Number(intent.amountKobo) || tx.currency !== "NGN" || String(tx.reference) !== reference) throw new TopupError("Verified payment amount, currency or reference does not match the payment request.");
  if (String(tx.customer?.email || "").toLowerCase() !== String(intent.email || "").toLowerCase()) throw new TopupError("Paystack payer email does not match the payment intent.");
  const claim = await topupRef.transaction(current => {
    if (!current) return { uid, amount: intent.amount, reference, mode: keys.mode, currency: "NGN", status: "processing", createdAt: admin.database.ServerValue.TIMESTAMP };
    if (current.status === "credit_failed") return { ...current, status: "processing", retriedAt: Date.now() };
    return current;
  });
  const claimedRecord = claim.snapshot.val();
  if (claimedRecord?.status === "completed") return { amount: claimedRecord.amount, alreadyCredited: true, mode: keys.mode };
  if (Number(claimedRecord?.amount) !== Number(intent.amount) || claimedRecord?.uid !== uid) throw new TopupError("Top-up reference is already associated with a different payment.", 409);
  // Atomic credit: the "this reference was credited" marker and the balance change happen in ONE transaction,
  // so a crash can never leave a payment marked as credited without the money arriving (or the reverse).
  let creditedNow = false;
  const credit = await db.ref(`users/${uid}`).transaction(user => {
    creditedNow = false;
    if (user === null) return user;   // first local run is null in the Admin SDK: let Firebase retry with the real value
    const credits = user.topupCredits || {};
    if (credits[reference]) return user;   // already credited (older records stored `true` here)
    credits[reference] = { amount: Number(intent.amount), at: Date.now() };
    user.topupCredits = credits;
    user.walletBalance = Math.round((Number(user.walletBalance || 0) + Number(intent.amount)) * 100) / 100;
    creditedNow = true;
    return user;
  });
  if (!credit.committed || !credit.snapshot.exists()) {
    await topupRef.update({ status: "credit_failed", failureReason: "Wallet transaction not committed" });
    throw new TopupError("Payment verified but wallet credit failed. Try again or contact support with your reference.", 500);
  }
  await topupRef.update({ status: "completed", verifiedAt: admin.database.ServerValue.TIMESTAMP, paystackTransactionId: tx.id || null });
  await intentRef.update({ status: "completed", completedAt: admin.database.ServerValue.TIMESTAMP });
  await db.ref(`users/${uid}/transactions/${reference}`).set({ type: "topup", amount: intent.amount, reference, mode: keys.mode, description: "Paystack wallet top-up", status: "completed", createdAt: admin.database.ServerValue.TIMESTAMP }).catch(e => console.error("Topup history write failed:", e));
  if (creditedNow) {
    await db.ref(`notifications/${uid}`).push({ type: "topup", amount: intent.amount, message: `Wallet credited with ₦${Number(intent.amount).toLocaleString()}.`, createdAt: admin.database.ServerValue.TIMESTAMP, read: false }).catch(e => console.error("Topup notification failed:", e));
  }
  return { amount: intent.amount, alreadyCredited: !creditedNow, mode: keys.mode };
}

app.post("/api/verify-topup", async (req, res) => {
  try {
    const uid = await authenticatedUid(req);
    const reference = String(req.body?.reference || "").trim();
    if (!reference || reference.length > 120) return res.status(400).json({ error: "Valid payment reference is required." });
    const result = await settleTopup(uid, reference);
    return res.json({ success: true, ...result });
  } catch (error) { console.error("Topup verification error:", error); return res.status(error.status || (error.message === "Unauthorized" ? 401 : 500)).json({ error: error.message || "Payment verification failed." }); }
});

// Paystack webhook: Paystack tells us about every successful payment, even if the user closed the page.
// Set this URL in the Paystack dashboard (Settings > API Keys & Webhooks): https://mudyhub-backend-1.onrender.com/api/paystack/webhook
// The request is trusted ONLY if its x-paystack-signature matches an HMAC-SHA512 of the raw body made with your secret key.
app.post("/api/paystack/webhook", async (req, res) => {
  try {
    const keys = paystackKeys();
    const signature = String(req.headers["x-paystack-signature"] || "");
    if (!keys.secretKey || !req.rawBody || !signature) return res.sendStatus(401);
    const expected = crypto.createHmac("sha512", keys.secretKey).update(req.rawBody).digest("hex");
    const a = Buffer.from(expected), b = Buffer.from(signature);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return res.sendStatus(401);

    const event = req.body || {};
    if (event.event !== "charge.success") return res.sendStatus(200);   // other events are not needed
    const reference = String(event.data?.reference || "");
    if (!reference.startsWith("mudy_") || reference.length > 120) return res.sendStatus(200);   // not a MudyHub top-up

    let uid = (await db.ref(`topupRefs/${reference}`).once("value")).val();
    if (!uid) {   // payments created before topupRefs existed: find the owner by the payer email
      const email = String(event.data?.customer?.email || "").trim();
      if (email) { try { uid = (await admin.auth().getUserByEmail(email)).uid; } catch (_) {} }
    }
    if (!uid) { console.warn("Paystack webhook: no account found for reference", reference); return res.sendStatus(200); }

    const result = await settleTopup(String(uid), reference);
    console.log(`Paystack webhook: ${reference} ${result.alreadyCredited ? "already credited" : "credited"} (₦${result.amount})`);
    return res.sendStatus(200);
  } catch (error) {
    console.error("Paystack webhook error:", error);
    // 4xx problems (mismatch, unknown payment) will never succeed on retry, so answer 200. Temporary problems answer 500 so Paystack retries.
    return res.sendStatus(error instanceof TopupError && error.status < 500 ? 200 : 500);
  }
});

// Recovery for payments that were taken but never credited (user closed the page, lost network, etc.).
// The wallet/top-up pages call this when they open. It re-checks the user's recent unfinished payments with Paystack.
const topupRecoverThrottle = new Map();
app.post("/api/recover-topups", async (req, res) => {
  try {
    const uid = await authenticatedUid(req);
    if (Date.now() - (topupRecoverThrottle.get(uid) || 0) < 30000) return res.json({ success: true, credited: 0, total: 0, throttled: true });
    topupRecoverThrottle.set(uid, Date.now());
    if (topupRecoverThrottle.size > 5000) topupRecoverThrottle.clear();
    const snap = await db.ref(`topupIntents/${uid}`).once("value");
    const cutoff = Date.now() - 7 * 24 * 3600 * 1000;
    const pending = Object.entries(snap.val() || {})
      .filter(([, i]) => i && i.status === "created" && Number(i.createdAt) >= cutoff && !(Number(i.recoverCheckedAt) > Date.now() - 10 * 60 * 1000))
      .sort((x, y) => Number(y[1].createdAt) - Number(x[1].createdAt))
      .slice(0, 10);
    let credited = 0, total = 0;
    for (const [reference] of pending) {
      try {
        const r = await settleTopup(uid, reference);
        if (!r.alreadyCredited) { credited++; total += Number(r.amount); }
      } catch (_) {
        await db.ref(`topupIntents/${uid}/${reference}`).update({ recoverCheckedAt: Date.now() }).catch(() => {});
      }
    }
    return res.json({ success: true, credited, total });
  } catch (error) { return res.status(error.status || (error.message === "Unauthorized" ? 401 : 500)).json({ error: error.message || "Could not check payments." }); }
});
// =====================================================================
// PAYOUT ACCOUNT: one saved bank account per user.
// The full account number lives only in payoutAccounts/{uid} (server-only). The browser only ever receives the last 4 digits.
// Changing or removing the account needs the wallet PIN, is logged, and notifies the user.
// =====================================================================
const PAYOUT_BANKS = [
  ["999992", "OPay"], ["999991", "PalmPay"], ["50515", "Moniepoint"], ["50211", "Kuda Bank"], ["51318", "FairMoney"],
  ["044", "Access Bank"], ["058", "Guaranty Trust Bank (GTBank)"], ["011", "First Bank of Nigeria"], ["057", "Zenith Bank"],
  ["033", "United Bank for Africa (UBA)"], ["070", "Fidelity Bank"], ["035", "Wema Bank / ALAT"], ["221", "Stanbic IBTC Bank"],
  ["232", "Sterling Bank"], ["032", "Union Bank"], ["050", "Ecobank Nigeria"], ["214", "FCMB"], ["076", "Polaris Bank"],
  ["082", "Keystone Bank"], ["101", "Providus Bank"], ["301", "Jaiz Bank"], ["215", "Unity Bank"], ["030", "Heritage Bank"]
];
const PAYOUT_BANK_MAP = new Map(PAYOUT_BANKS);
const cleanHolderName = v => String(v || "").replace(/[^\p{L}\p{M}\s.'\-]/gu, " ").replace(/\s+/g, " ").trim().slice(0, 80);
const payoutAccountView = a => a ? {
  bankCode: a.bankCode, bankName: a.bankName, last4: String(a.accountNumber || "").slice(-4),
  accountName: a.accountName, nameVerified: a.nameVerified === true, updatedAt: Number(a.updatedAt || 0)
} : null;

// Asks Paystack who owns an account number. Never blocks the user if Paystack cannot answer.
//  verified    -> Paystack returned the real account name
//  invalid     -> (live mode only) Paystack says this bank/number pair does not exist
//  unavailable -> could not check (test mode, Paystack down, timeout): the user types the name and we mark it "not verified"
async function resolveBankAccount(accountNumber, bankCode) {
  const keys = paystackKeys();
  if (!keys.secretKey) return { status: "unavailable" };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const r = await fetch(`https://api.paystack.co/bank/resolve?account_number=${encodeURIComponent(accountNumber)}&bank_code=${encodeURIComponent(bankCode)}`,
      { headers: { Authorization: `Bearer ${keys.secretKey}` }, signal: controller.signal });
    const j = await r.json().catch(() => ({}));
    const name = cleanHolderName(j?.data?.account_name);
    if (r.ok && j?.status && name) return { status: "verified", accountName: name };
    if (r.status === 422) return { status: keys.mode === "live" ? "invalid" : "unavailable" };
    return { status: "unavailable" };
  } catch (_) { return { status: "unavailable" }; }
  finally { clearTimeout(timer); }
}

// Account-name lookups are limited so the route cannot be used to scan account numbers.
const resolveThrottle = new Map();
function resolveAllowed(uid) {
  const now = Date.now();
  const recent = (resolveThrottle.get(uid) || []).filter(t => now - t < 10 * 60 * 1000);
  if (recent.length >= 10) { resolveThrottle.set(uid, recent); return false; }
  recent.push(now); resolveThrottle.set(uid, recent);
  if (resolveThrottle.size > 5000) resolveThrottle.clear();
  return true;
}

// Shared by save / remove / withdraw so all of them use the same PIN counter and lockout.
// Returns null when the PIN is correct, otherwise { status, error, code }.
async function checkWalletPin(uid, user, pin) {
  if (!/^\d{4}$/.test(String(pin ?? ""))) return { status: 400, error: "Valid 4-digit PIN required." };
  if (!user.pinHash) return { status: 400, error: "No wallet PIN set. Please set one in Settings.", code: "NO_PIN" };
  const pinRef = db.ref(`pinAttempts/${uid}`);
  const pinState = (await pinRef.once("value")).val() || {};
  if (Number(pinState.lockedUntil) > Date.now()) {
    const mins = Math.ceil((Number(pinState.lockedUntil) - Date.now()) / 60000);
    return { status: 429, error: `Too many wrong PIN attempts. Try again in ${mins} minute${mins === 1 ? "" : "s"}.`, code: "PIN_LOCKED" };
  }
  const entered = Buffer.from(crypto.createHash("sha256").update(String(pin)).digest("hex"));
  const stored = Buffer.from(String(user.pinHash));
  if (entered.length === stored.length && crypto.timingSafeEqual(entered, stored)) {
    if (pinState.fails || pinState.lockedUntil) await pinRef.remove().catch(() => {});
    return null;
  }
  const failed = await pinRef.transaction(cur => {
    const now = Date.now();
    const base = cur && !(Number(cur.lockedUntil) && Number(cur.lockedUntil) <= now) ? cur : {};
    const fails = Number(base.fails || 0) + 1;
    return fails >= PIN_MAX_FAILS ? { fails: 0, lastFailAt: now, lockedUntil: now + PIN_LOCK_MS } : { fails, lastFailAt: now };
  });
  const st = failed.snapshot.val() || {};
  if (Number(st.lockedUntil) > Date.now()) return { status: 429, error: "Too many wrong PIN attempts. Withdrawals are locked for 15 minutes.", code: "PIN_LOCKED" };
  const left = Math.max(0, PIN_MAX_FAILS - Number(st.fails || 0));
  return { status: 401, error: `Incorrect Wallet PIN. ${left} attempt${left === 1 ? "" : "s"} left.`, code: "BAD_PIN" };
}

// Loads the user and blocks banned / frozen / unverified accounts. Used by the routes that change the payout account.
async function loadActiveWalletUser(uid) {
  const user = (await db.ref(`users/${uid}`).once("value")).val();
  if (!user) { const e = new Error("User not found."); e.status = 404; throw e; }
  const authUser = await admin.auth().getUser(uid);
  if (!authUser.emailVerified) { const e = new Error("Verify your email address before changing payout details."); e.status = 403; throw e; }
  if (user.banned === true || user.status === "banned" || user.walletFrozen === true) { const e = new Error("Your account or wallet is restricted. Contact support."); e.status = 403; throw e; }
  return user;
}
const payoutErr = (res, error, fallback) => res.status(error.status || (error.message === "Unauthorized" ? 401 : 500)).json({ error: error.message || fallback });

app.get("/api/payout-account", async (req, res) => {
  try {
    const uid = await authenticatedUid(req);
    const [accSnap, pinSnap, settings] = await Promise.all([db.ref(`payoutAccounts/${uid}`).once("value"), db.ref(`users/${uid}/pinHash`).once("value"), walletSettings()]);
    const account = accSnap.val();
    const cooldownHours = Number(settings.payoutChangeCooldownHours) || 0;
    const cooldownUntil = account && account.changedAt && cooldownHours > 0 ? Number(account.changedAt) + cooldownHours * 3600000 : 0;
    return res.json({
      success: true, account: payoutAccountView(account), hasPin: !!pinSnap.val(),
      banks: PAYOUT_BANKS.map(([code, name]) => ({ code, name })),
      minWithdrawal: Math.max(1, Number(settings.minWithdrawal) || 1),
      walletPaused: settings.emergencyLock === true || settings.walletOpsPaused === true,
      cooldownUntil: cooldownUntil > Date.now() ? cooldownUntil : 0
    });
  } catch (error) { return payoutErr(res, error, "Could not load payout account."); }
});

app.post("/api/payout-account/resolve", async (req, res) => {
  try {
    const uid = await authenticatedUid(req);
    const bankCode = String(req.body?.bankCode || ""), accountNumber = String(req.body?.accountNumber || "");
    if (!PAYOUT_BANK_MAP.has(bankCode)) return res.status(400).json({ error: "Select a bank." });
    if (!/^\d{10}$/.test(accountNumber)) return res.status(400).json({ error: "Account number must be 10 digits." });
    if (!resolveAllowed(uid)) return res.status(429).json({ error: "Too many account checks. Please wait a few minutes." });
    return res.json({ success: true, ...(await resolveBankAccount(accountNumber, bankCode)) });
  } catch (error) { return payoutErr(res, error, "Could not check this account."); }
});

app.post("/api/payout-account/save", async (req, res) => {
  try {
    const uid = await authenticatedUid(req);
    const bankCode = String(req.body?.bankCode || ""), accountNumber = String(req.body?.accountNumber || "");
    if (!PAYOUT_BANK_MAP.has(bankCode)) return res.status(400).json({ error: "Select a bank." });
    if (!/^\d{10}$/.test(accountNumber)) return res.status(400).json({ error: "Account number must be 10 digits." });
    assertWalletOpen(await walletSettings());
    const user = await loadActiveWalletUser(uid);
    const pinProblem = await checkWalletPin(uid, user, req.body?.pin);
    if (pinProblem) return res.status(pinProblem.status).json({ error: pinProblem.error, code: pinProblem.code });

    // The server decides the account name: Paystack's answer wins, the typed name is only a fallback.
    const lookup = await resolveBankAccount(accountNumber, bankCode);
    if (lookup.status === "invalid") return res.status(400).json({ error: "We could not find this account. Check the bank and account number." });
    let accountName = lookup.status === "verified" ? lookup.accountName : cleanHolderName(req.body?.accountName);
    if (!accountName || accountName.length < 3) return res.status(400).json({ error: "Enter the account holder name exactly as it appears on your bank account." });

    const accRef = db.ref(`payoutAccounts/${uid}`);
    const before = (await accRef.once("value")).val();
    const now = Date.now();
    const bankName = PAYOUT_BANK_MAP.get(bankCode);
    const sameAccount = before && before.bankCode === bankCode && before.accountNumber === accountNumber;
    const record = {
      bankCode, bankName, accountNumber, accountName, nameVerified: lookup.status === "verified",
      createdAt: before?.createdAt || now, updatedAt: now,
      // changedAt starts the optional security cooldown. It is set only when an existing account is replaced.
      ...(before && !sameAccount ? { changedAt: now } : (before?.changedAt ? { changedAt: before.changedAt } : {}))
    };
    await accRef.set(record);
    await db.ref(`payoutAccountHistory/${uid}`).push({
      action: !before ? "added" : (sameAccount ? "updated" : "changed"), at: now, bankName, last4: accountNumber.slice(-4), nameVerified: record.nameVerified,
      ...(before ? { fromBank: before.bankName || "", fromLast4: String(before.accountNumber || "").slice(-4) } : {})
    }).catch(e => console.error("Payout history write failed:", e));
    await db.ref(`notifications/${uid}`).push({
      type: "payout_account", createdAt: now, read: false,
      message: `Your payout account was ${!before ? "added" : "changed"}: ${bankName} ending ${accountNumber.slice(-4)}. If this was not you, contact support immediately.`
    }).catch(e => console.error("Payout notification failed:", e));
    return res.json({ success: true, account: payoutAccountView(record) });
  } catch (error) { console.error("Payout account save error:", error); return payoutErr(res, error, "Could not save payout account."); }
});

app.post("/api/payout-account/remove", async (req, res) => {
  try {
    const uid = await authenticatedUid(req);
    assertWalletOpen(await walletSettings());
    const user = await loadActiveWalletUser(uid);
    const pinProblem = await checkWalletPin(uid, user, req.body?.pin);
    if (pinProblem) return res.status(pinProblem.status).json({ error: pinProblem.error, code: pinProblem.code });
    const accRef = db.ref(`payoutAccounts/${uid}`);
    const before = (await accRef.once("value")).val();
    if (!before) return res.json({ success: true, account: null });
    await accRef.remove();
    const now = Date.now();
    await db.ref(`payoutAccountHistory/${uid}`).push({ action: "removed", at: now, bankName: before.bankName || "", last4: String(before.accountNumber || "").slice(-4) }).catch(() => {});
    await db.ref(`notifications/${uid}`).push({
      type: "payout_account", createdAt: now, read: false,
      message: `Your payout account (${before.bankName || "bank"} ending ${String(before.accountNumber || "").slice(-4)}) was removed. If this was not you, contact support immediately.`
    }).catch(() => {});
    return res.json({ success: true, account: null });
  } catch (error) { console.error("Payout account remove error:", error); return payoutErr(res, error, "Could not remove payout account."); }
});

// --- B. WITHDRAWAL: saved payout account, atomic reservation, no fee, manual payout review ---
// The browser sends only { amount, pin, idempotencyKey }. The destination is ALWAYS the saved payout account,
// so a stolen session or a typo can never send money to a different account at withdrawal time.
app.post("/api/withdraw", async (req, res) => {
  let uid = null, requestRef = null, ledgerRef = null, walletRef = null, deducted = false, idemRef = null, idemDone = false;
  let withdrawAmount = 0;
  try {
    uid = await authenticatedUid(req);
    const { amount, pin } = req.body || {};
    const idemKey = /^[A-Za-z0-9_-]{8,64}$/.test(String(req.body?.idempotencyKey || "")) ? String(req.body.idempotencyKey) : null;
    withdrawAmount = Number(amount);
    if (!Number.isSafeInteger(withdrawAmount) || withdrawAmount < 1) return res.status(400).json({ error: "Enter a valid whole-naira withdrawal amount." });
    if (!/^\d{4}$/.test(String(pin ?? ""))) return res.status(400).json({ error: "Valid 4-digit PIN required." });

    const settings = await walletSettings();
    assertWalletOpen(settings);
    const minWithdrawal = Math.max(1, Number(settings.minWithdrawal) || 1);
    if (withdrawAmount < minWithdrawal) return res.status(400).json({ error: `Minimum withdrawal is ₦${minWithdrawal.toLocaleString()}.` });

    const user = await loadActiveWalletUser(uid).catch(e => { if (e.message.startsWith("Verify your email")) e.message = "Verify your email address before requesting a withdrawal."; throw e; });
    const pinProblem = await checkWalletPin(uid, user, pin);
    if (pinProblem) return res.status(pinProblem.status).json({ error: pinProblem.error, code: pinProblem.code });

    const account = (await db.ref(`payoutAccounts/${uid}`).once("value")).val();
    if (!account || !account.accountNumber || !account.bankCode) return res.status(400).json({ error: "Add your bank account before withdrawing.", code: "NO_PAYOUT_ACCOUNT" });
    const cooldownHours = Number(settings.payoutChangeCooldownHours) || 0;
    if (cooldownHours > 0 && account.changedAt && Date.now() < Number(account.changedAt) + cooldownHours * 3600000) {
      const hoursLeft = Math.ceil((Number(account.changedAt) + cooldownHours * 3600000 - Date.now()) / 3600000);
      return res.status(403).json({ error: `Your payout account was changed recently. For your security, withdrawals unlock in about ${hoursLeft} hour${hoursLeft === 1 ? "" : "s"}.`, code: "ACCOUNT_COOLDOWN" });
    }

    // Idempotency: if the phone lost network after sending, a retry with the same key returns the original request instead of withdrawing twice.
    if (idemKey) {
      idemRef = db.ref(`withdrawalIdem/${uid}/${idemKey}`);
      const claim = await idemRef.transaction(cur => cur ? undefined : { at: Date.now(), state: "processing" });
      if (!claim.committed) {
        idemRef = null;
        const prev = claim.snapshot.val() || {};
        if (prev.requestId) return res.json({ success: true, duplicate: true, requestId: prev.requestId, message: "Withdrawal request already submitted." });
        return res.status(409).json({ error: "This request is already being processed. Check your history in a moment." });
      }
    }

    requestRef = db.ref("withdrawalRequests").push();
    ledgerRef = db.ref(`walletLedger/${uid}`).push();
    walletRef = db.ref(`users/${uid}/walletBalance`);

    // Create a durable reservation record before touching the balance.
    await requestRef.set({
      id: requestRef.key, uid, userId: uid, amount: withdrawAmount, fee: 0, netAmount: withdrawAmount,
      mode: paystackMode(), bank: String(account.bankName), bankName: String(account.bankName), bankCode: String(account.bankCode),
      accountNumber: String(account.accountNumber), accountName: String(account.accountName), accountNameVerified: account.nameVerified === true,
      status: "creating", payoutStatus: "not_paid", payoutNotice: "No bank payout has occurred.",
      createdAt: admin.database.ServerValue.TIMESTAMP, timestamp: Date.now(), ledgerId: ledgerRef.key
    });

    // Firebase first calls this with null (a guess); aborting there would wrongly reject every withdrawal.
    // Return a placeholder on null so Firebase retries with the real balance, and only debit when the real check passes.
    let canDebit = false;
    const result = await walletRef.transaction(current => {
      canDebit = false;
      if (current === null) return 0;
      const balance = Number(current);
      if (!Number.isFinite(balance) || balance < withdrawAmount) return;
      canDebit = true;
      return balance - withdrawAmount;
    });
    if (!result.committed || !canDebit) {
      await requestRef.remove();
      if (idemRef) { await idemRef.remove().catch(() => {}); idemRef = null; }
      return res.status(400).json({ error: "Insufficient available wallet balance." });
    }
    deducted = true;
    const now = admin.database.ServerValue.TIMESTAMP;
    await Promise.all([
      requestRef.update({ status: "pending", balanceBefore: Number(result.snapshot.val()) + withdrawAmount, balanceAfter: Number(result.snapshot.val()), reservedAt: now }),
      ledgerRef.set({ id: ledgerRef.key, type: "withdrawal", direction: "debit", amount: withdrawAmount, reference: requestRef.key, description: "Withdrawal request — funds reserved", status: "pending", createdAt: now }),
      db.ref(`users/${uid}/transactions/${requestRef.key}`).set({ type: "withdrawal", direction: "debit", amount: withdrawAmount, reference: requestRef.key, description: "Withdrawal request — funds reserved", status: "pending", fee: 0, createdAt: now })
    ]);
    if (idemRef) { await idemRef.update({ requestId: requestRef.key, state: "done" }).catch(() => {}); idemDone = true; }
    // The request is already safely recorded, so a failed notification must never roll the withdrawal back.
    try {
      await db.ref(`notifications/${uid}`).push({
        type: "withdrawal_requested", amount: withdrawAmount,
        message: `Withdrawal request of ₦${withdrawAmount.toLocaleString()} to ${account.bankName} ending ${String(account.accountNumber).slice(-4)} submitted for admin review. No bank payout has yet occurred.`,
        createdAt: now, read: false
      });
    } catch (notifyError) { console.error("Withdrawal notification failed:", notifyError); }
    return res.json({
      success: true, requestId: requestRef.key, newBalance: Number(result.snapshot.val()), fee: 0,
      account: { bankName: account.bankName, last4: String(account.accountNumber).slice(-4), accountName: account.accountName },
      message: "Withdrawal request submitted. Funds are reserved while admin reviews it."
    });
  } catch (error) {
    console.error("Withdraw Error:", error);
    // If any post-debit write failed, restore the user's balance and remove the incomplete request.
    if (deducted && walletRef) {
      try { await walletRef.transaction(current => Number(current || 0) + withdrawAmount); } catch (refundError) { console.error("Withdrawal rollback failed:", refundError); }
    }
    if (requestRef) await requestRef.remove().catch(() => {});
    if (ledgerRef) await ledgerRef.remove().catch(() => {});
    if (requestRef && uid) await db.ref(`users/${uid}/transactions/${requestRef.key}`).remove().catch(() => {});
    if (idemRef && !idemDone) await idemRef.remove().catch(() => {});
    return res.status(error.status || (error.message === "Unauthorized" ? 401 : 500)).json({ error: error.message || "Withdrawal request failed." });
  }
});

// -----------------------------------------------------
// HEALTH CHECK
// -----------------------------------------------------
app.get('/health', (req, res) => {
  // "build" lets you confirm from a phone browser which version is running. Nothing private is shown.
  res.json({ status: "ok", build: "current-2026-12-09" });
});


app.get('/', (req, res) => {
  res.send("MudyHub AI & Mini-Bank Server is Live!");
});

// Last stop for errors: always answer with JSON so the app can show a clear message.
app.use((err, req, res, next) => {
  if (err && err.type === 'entity.too.large') return res.status(413).json({ error: 'That request is too large.' });
  if (err && err.type === 'entity.parse.failed') return res.status(400).json({ error: 'The request could not be read.' });
  if (err && /CORS/i.test(String(err.message || ''))) return res.status(403).json({ error: 'This website is not allowed to use the server.' });
  console.error('[server]', err);
  return res.status(500).json({ error: 'Something went wrong. Please try again.' });
});


const PORT = process.env.PORT || 3000;
const HOST = "0.0.0.0";

app.listen(PORT, HOST, () => {
  console.log(`MudyHub server running on ${HOST}:${PORT}`);
});



        
