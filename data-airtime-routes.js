
import crypto from 'crypto';
import { sendPush } from './push.js';

const MELE_BASE_URL = 'https://api.meledata.ng/api/v1/developer';
const ALLOWED_NETWORKS = new Set(['MTN', 'AIRTEL', 'GLO', '9MOBILE']);
const NETWORK_IDS = { MTN: 1, GLO: 2, '9MOBILE': 3, AIRTEL: 4 };
const MAX_PIN_ATTEMPTS = 5;
const PIN_LOCK_MS = 15 * 60 * 1000;
const ORDER_ID_PATTERN = /^vtu_[a-f0-9]{32}$/;
const PAIRGATE_BASE_URL = 'https://pairgate.com/api/v1';
// Pairgate plans are usable only when its key is set on the server.
const ALRAHUZ_BASE_URL = 'https://www.alrahuzdata.com.ng';
const alrahuzToken = () => String(process.env.ALRAHUZ_API_TOKEN || '').trim();
const alrahuzLogin = () => ({
  username: String(process.env.ALRAHUZ_USERNAME || '').trim(),
  password: String(process.env.ALRAHUZ_PASSWORD || '')
});
// Alrahuz is usable with either a long-lived API token, or (without one) the account username and password.
const alrahuzReady = () => !!alrahuzToken() || (!!alrahuzLogin().username && !!alrahuzLogin().password);
const isConnected = provider => provider === 'MELE' ||
  (provider === 'PAIRGATE' && !!String(process.env.PAIRGATE_API_KEY || '').trim()) ||
  (provider === 'ALRAHUZ' && alrahuzReady());
// Which providers' data plans customers can see and buy. Set ACTIVE_DATA_PROVIDERS on Render,
// for example PAIRGATE or PAIRGATE,ALRAHUZ. Empty means every connected provider.
const isOfferable = provider => {
  const list = String(process.env.ACTIVE_DATA_PROVIDERS || '')
    .split(',').map(x => x.trim().toUpperCase()).filter(Boolean);
  return isConnected(provider) && (list.length === 0 || list.includes(provider));
};
// Alrahuz has no test endpoint, so test mode only checks the token with a read-only balance call and sends nothing.
const alrahuzMode = () => String(process.env.ALRAHUZ_MODE || 'test').toLowerCase() === 'live' ? 'live' : 'test';
// Which provider sells airtime. Set AIRTIME_PROVIDER=ALRAHUZ (or PAIRGATE) on Render; otherwise MELE.
const airtimeProvider = () => {
  const choice = String(process.env.AIRTIME_PROVIDER || '').trim().toUpperCase();
  return (choice === 'PAIRGATE' || choice === 'ALRAHUZ') && isConnected(choice) ? choice : 'MELE';
};
// Anything other than "live" is test mode (no real data is sent).
const pairgateMode = () => String(process.env.PAIRGATE_MODE || 'test').toLowerCase() === 'live' ? 'live' : 'test';
// A plan with no provider field is an existing MELE plan.
const planProvider = plan => String(plan?.provider || 'MELE').trim().toUpperCase();

const now = () => Date.now();
const isNaira = value => Number.isSafeInteger(Number(value)) && Number(value) > 0;
const fail = (status, message) => Object.assign(new Error(message), { status });
const maskPhone = p => { const s = String(p || ''); return s.length >= 8 ? `${s.slice(0, 4)}***${s.slice(-4)}` : s; };
const naira = n => `₦${Number(n || 0).toLocaleString('en-NG')}`;

// AUDIT: customer notification, written by the backend only. The key makes it one-time per outcome
// (a retry or repeated status check cannot send it twice). Never throws: a failed notice must not affect money.
async function notifyOnce(db, uid, key, { type, title, message }) {
  try {
    if (!uid || !key) return;
    const ref = db.ref(`notifications/${uid}/${key}`);
    const tx = await ref.transaction(cur => (cur ? undefined : {
      type, title, message, link: type === 'wallet_security' ? 'settings.html' : 'airtime.html', read: false, createdAt: now()
    }));
    if (tx.committed) sendPush(uid, title, message, type === 'wallet_security' ? '/settings' : '/airtime');
  } catch (e) {
    console.error('[DATA-AIRTIME] notify failed:', e?.message);
  }
}
const orderNote = (o, outcome) => {
  const type = o.kind === 'data' ? 'data_purchase' : 'airtime_purchase';
  const what = `${o.description} to ${maskPhone(o.phone)}`;
  if (outcome === 'done') return { type, title: o.kind === 'data' ? 'Data delivered' : 'Airtime sent', message: `${what} was delivered. ${naira(o.customerAmount)} charged.` };
  if (outcome === 'pending') return { type, title: 'Purchase being confirmed', message: `${naira(o.customerAmount)} was held for ${what}. We will update you once it is confirmed.` };
  return { type, title: 'Purchase refunded', message: `${what} could not be completed. ${naira(o.customerAmount)} is back in your wallet.` };
};
const sha256 = value => crypto.createHash('sha256').update(String(value)).digest('hex');

function safeEqual(a, b) {
  const x = Buffer.from(String(a || ''));
  const y = Buffer.from(String(b || ''));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function providerKey() {
  const mode = String(process.env.MELE_MODE || 'test').toLowerCase();

  if (mode !== 'test' && mode !== 'live') {
    throw new Error('MELE_MODE must be test or live.');
  }

  const key = mode === 'test'
    ? String(process.env.MELE_TEST_API_KEY || '').trim()
    : String(process.env.MELE_LIVE_API_KEY || '').trim();

  if (!key) throw new Error(`MELE ${mode.toUpperCase()} API key is not configured.`);
  if (mode === 'test' && !key.startsWith('mele_test_')) throw new Error('The MELE test key format is invalid.');
  if (mode === 'live' && !key.startsWith('mele_live_')) throw new Error('The MELE live key format is invalid.');

  return { mode, key };
}

async function meleRequest(path, { method = 'GET', body, timeoutMs = 15000 } = {}) {
  const { mode, key } = providerKey();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(`${MELE_BASE_URL}${path}`, {
      method,
      headers: {
        Authorization: `Token ${key}`,
        'Content-Type': 'application/json',
        Accept: 'application/json'
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal
    });

    const raw = await response.text();
    let payload;

    try {
      payload = raw ? JSON.parse(raw) : {};
    } catch {
      payload = { raw: raw.slice(0, 500) };
    }

    return { response, payload, mode };
  } finally {
    clearTimeout(timer);
  }
}

// Turns Pairgate replies into the same shape the MELE flow already understands.
// A refund happens only on a clear rejection; anything doubtful stays pending.
function pairgateResult(httpStatus, body, mode, isStatusCheck) {
  const data = body?.data || {};
  const message = String(body?.message || data.message || '').slice(0, 240);
  const reply = (status, code) => ({
    mode,
    response: { ok: code < 400, status: code },
    payload: { status, message, data: { reference: data.reference_code || null } }
  });

  if (isStatusCheck) {
    if (httpStatus !== 200 || body?.status !== 'success') return reply('pending', 502);
    if (data.status === 'successful') return reply('success', 200);
    if (data.status === 'failed') return reply('failed', 200);
    return reply('pending', 200);
  }

  if (httpStatus >= 500 || httpStatus === 408 || /duplicate/i.test(message)) return reply('pending', 202);
  if (httpStatus >= 400 || body?.status === 'error') return reply('failed', 422);

  if (data.test_mode === true) {
    const result = reply('failed', 422);
    result.payload.message = 'Pairgate test only. No data was sent.';
    return result;
  }

  // "Successful & processing" means accepted, not yet delivered.
  return reply('pending', 202);
}

async function pairgateRequest(path, { body, mode = pairgateMode() } = {}) {
  const key = String(process.env.PAIRGATE_API_KEY || '').trim();
  if (!key) throw new Error('PAIRGATE_API_KEY is not configured.');

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);

  try {
    const isStatusCheck = !body;
    const prefix = !isStatusCheck && mode !== 'live' ? '/test' : '';
    const response = await fetch(`${PAIRGATE_BASE_URL}${prefix}${path}`, {
      method: body ? 'POST' : 'GET',
      headers: {
        Authorization: `Bearer ${key}`,
        'Content-Type': 'application/json',
        Accept: 'application/json'
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal
    });

    let payload = null;
    try { payload = await response.json(); } catch { /* unreadable reply */ }

    // An unreadable success reply is doubtful, so it stays pending.
    if (!payload && response.status < 400) return pairgateResult(502, {}, mode, isStatusCheck);

    return pairgateResult(response.status, payload || {}, mode, isStatusCheck);
  } finally {
    clearTimeout(timer);
  }
}

// Turns Alrahuz replies into the shape the MELE/Pairgate flow already understands.
// A refund happens only on a clear rejection or an explicit failed status; anything doubtful stays pending.
function alrahuzResult(httpStatus, body, mode, isStatusCheck) {
  const word = String(body?.Status ?? body?.status ?? '').toLowerCase();
  let status = 'pending';
  if (['successful', 'success', 'completed', 'delivered'].includes(word)) status = 'success';
  else if (['failed', 'fail', 'failure', 'rejected', 'reversed', 'refunded', 'cancelled', 'canceled'].includes(word)) status = 'failed';

  const rawMessage = body?.error ?? body?.message ?? body?.detail ?? body?.api_response ?? '';
  const message = (typeof rawMessage === 'string' ? rawMessage : JSON.stringify(rawMessage)).slice(0, 240);
  const reference = body?.id !== undefined && body?.id !== null ? String(body.id) : null;
  const reply = (st, code) => ({
    mode,
    response: { ok: code < 400, status: code },
    payload: { status: st, message, data: { reference } }
  });

  if (isStatusCheck) return httpStatus === 200 ? reply(status, 200) : reply('pending', 502);

  if (httpStatus >= 500 || httpStatus === 408) return reply('pending', 202);
  if (httpStatus >= 400) return reply('failed', 422); // for example "insufficient balance" or a wrong plan
  if (status === 'success') return reply('success', 200);
  if (status === 'failed') return reply('failed', 422);
  return reply('pending', 202);
}

// Authorization header for Alrahuz. With ALRAHUZ_API_TOKEN set it is the fixed token. Otherwise we sign in with
// ALRAHUZ_USERNAME / ALRAHUZ_PASSWORD (POST /api/v1/authorize/), keep the short-lived access token in memory
// until just before it expires, and sign in again when needed. Only one sign-in runs at a time.
let alrahuzJwtValue = null;
let alrahuzJwtExpires = 0;
let alrahuzJwtLogin = null;

async function alrahuzAuthorization(force = false) {
  const fixed = alrahuzToken();
  if (fixed) return `Token ${fixed}`;
  if (!force && alrahuzJwtValue && Date.now() < alrahuzJwtExpires) return `Bearer ${alrahuzJwtValue}`;

  if (!alrahuzJwtLogin) {
    alrahuzJwtLogin = (async () => {
      const { username, password } = alrahuzLogin();
      if (!username || !password) throw new Error('Alrahuz is not configured.');
      const response = await fetch(`${ALRAHUZ_BASE_URL}/api/v1/authorize/`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ username, password }),
        signal: AbortSignal.timeout(15000)
      });
      const body = await response.json().catch(() => null);
      const access = body?.access ?? body?.access_token ?? body?.token ?? body?.data?.access;
      if (!response.ok || typeof access !== 'string' || !access) {
        throw new Error(`Alrahuz sign-in failed (HTTP ${response.status}).`);
      }
      // Use the token's own expiry when it has one; otherwise assume 4 minutes.
      let expires = Date.now() + 4 * 60 * 1000;
      try {
        const exp = JSON.parse(Buffer.from(access.split('.')[1], 'base64url').toString()).exp;
        if (Number.isFinite(exp)) expires = Math.max(exp * 1000 - 30000, Date.now() + 5000);
      } catch { /* not a readable JWT; keep the default */ }
      alrahuzJwtValue = access;
      alrahuzJwtExpires = expires;
    })().finally(() => { alrahuzJwtLogin = null; });
  }

  await alrahuzJwtLogin;
  return `Bearer ${alrahuzJwtValue}`;
}

async function alrahuzRequest(path, { body, mode = alrahuzMode() } = {}) {
  if (!alrahuzReady()) throw new Error('Alrahuz is not configured. Set ALRAHUZ_API_TOKEN, or ALRAHUZ_USERNAME and ALRAHUZ_PASSWORD.');

  const call = async (callPath, init = {}) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    try {
      const send = async force => fetch(`${ALRAHUZ_BASE_URL}${callPath}`, {
        ...init,
        headers: { Authorization: await alrahuzAuthorization(force), 'Content-Type': 'application/json', Accept: 'application/json' },
        signal: controller.signal
      });
      let response = await send(false);
      // 401 means the request was not processed, so one fresh sign-in and a retry is safe.
      if (response.status === 401 && !alrahuzToken()) response = await send(true);
      let payload = null;
      try { payload = await response.json(); } catch { /* unreadable reply */ }
      return { response, payload };
    } finally {
      clearTimeout(timer);
    }
  };

  const isStatusCheck = !body;

  if (!isStatusCheck && mode !== 'live') {
    await call('/api/v1/wallet-balance/'); // proves the token is reachable; nothing is bought
    return {
      mode,
      response: { ok: false, status: 422 },
      payload: { status: 'failed', message: 'Alrahuz test only. No data was sent.', data: { reference: null } }
    };
  }

  const { response, payload } = await call(path, body ? { method: 'POST', body: JSON.stringify(body) } : {});
  // An unreadable success reply is doubtful, so it stays pending.
  if (!payload && response.status < 400) return alrahuzResult(502, {}, mode, isStatusCheck);
  return alrahuzResult(response.status, payload || {}, mode, isStatusCheck);
}

// What the provider charges us for airtime, as a percent of face value (98 means N98 for N100 of airtime).
// Alrahuz: the "Smart Earner" rates from its pricing page; override with ALRAHUZ_AIRTIME_RATES, for example
// "MTN:98,GLO:94,9MOBILE:95,AIRTEL:98". Other providers use one flat AIRTIME_DISCOUNT_PERCENT. Null means unknown.
function airtimeCostPercent(provider, network) {
  if (provider === 'ALRAHUZ') {
    const table = { MTN: 98, GLO: 94, '9MOBILE': 95, AIRTEL: 98 };
    for (const pair of String(process.env.ALRAHUZ_AIRTIME_RATES || '').split(',')) {
      const [name, value] = pair.split(':').map(x => x.trim());
      if (name && value !== undefined && Number.isFinite(Number(value))) table[name.toUpperCase()] = Number(value);
    }
    const rate = table[network];
    return Number.isFinite(rate) && rate > 50 && rate <= 100 ? rate : null;
  }
  const flat = Number(process.env.AIRTIME_DISCOUNT_PERCENT);
  return process.env.AIRTIME_DISCOUNT_PERCENT && Number.isFinite(flat) && flat >= 0 && flat < 50 ? 100 - flat : null;
}

// Alrahuz airtime needs its own network ID. Taken from ALRAHUZ_NETWORK_IDS (for example
// "MTN:1,GLO:2,9MOBILE:3,AIRTEL:4") when set, otherwise from any synced Alrahuz plan on that network.
async function alrahuzAirtimeNetworkId(db, network) {
  const fromEnv = String(process.env.ALRAHUZ_NETWORK_IDS || '').split(',')
    .map(pair => pair.split(':').map(x => x.trim()))
    .find(([name]) => String(name || '').toUpperCase() === network);
  if (fromEnv && /^\d{1,4}$/.test(fromEnv[1] || '')) return Number(fromEnv[1]);

  const plans = (await db.ref('serviceCatalog/dataPlans').once('value')).val() || {};
  const match = Object.values(plans).find(p =>
    planProvider(p) === 'ALRAHUZ' && String(p?.network || '').toUpperCase() === network && /^\d{1,4}$/.test(String(p?.providerNetworkId ?? '')));
  return match ? Number(match.providerNetworkId) : null;
}

// Temporary helper: prints Alrahuz network IDs in the Render log when LOG_ALRAHUZ_NETWORKS=yes (read-only).
async function logAlrahuzNetworks() {
  for (const path of ['/api/network/', '/api/v1/networks/']) {
    try {
      const response = await fetch(`${ALRAHUZ_BASE_URL}${path}`, {
        headers: { Authorization: await alrahuzAuthorization(), Accept: 'application/json' },
        signal: AbortSignal.timeout(15000)
      });
      const text = (await response.text()).replace(/\s+/g, ' ');
      console.log('[ALRAHUZ NETWORKS]', path, response.status, text.slice(0, 1500));
    } catch (error) {
      console.log('[ALRAHUZ NETWORKS]', path, 'failed:', error.message);
    }
  }
}

function normalizeStatus(payload) {
  const nested = payload?.data?.status;
  const raw = nested !== undefined && nested !== null ? nested : payload?.status;

  // AUDIT FIX: MELE returns HTTP 200 + top-level status:true for "accepted" as well as "delivered"
  // (docs: "200 OK = Transaction Successful or Processing"). Success is only ever the explicit
  // data.status word ("success"/"delivered"), so a bare true must stay pending.
  if (raw === true) return 'pending';

  const value = String(raw ?? '').toLowerCase();

  if (['success', 'successful', 'completed', 'delivered'].includes(value)) return 'success';
  if (['failed', 'failure', 'error', 'rejected', 'reversed'].includes(value)) return 'failed';
  if (payload?.success === false) return 'failed';

  return 'pending';
}

function safeError(payload, fallback) {
  return String(payload?.message || payload?.error || payload?.data?.message || fallback).slice(0, 240);
}

function snapshotPayload(payload) {
  try {
    return JSON.stringify(payload).slice(0, 2000);
  } catch (_) {
    return '';
  }
}

function publicOrder(order) {
  return {
    id: order.id,
    kind: order.kind,
    network: order.network,
    phone: order.phone,
    description: order.description,
    amount: order.customerAmount,
    status: order.status,
    createdAt: order.createdAt,
    updatedAt: order.updatedAt
  };
}

async function verifyWalletPin(db, uid, pin) {
  if (!/^\d{4}$/.test(String(pin || ''))) {
    throw fail(400, 'Enter your 4-digit Wallet PIN.');
  }

  const snap = await db.ref(`users/${uid}`).once('value');
  const user = snap.val();

  if (!user) throw fail(404, 'User account was not found.');

  if (user.banned === true || user.status === 'banned' || user.walletFrozen === true) {
    throw fail(403, 'Your account or wallet is restricted.');
  }

  if (!user.pinHash) {
    throw fail(400, 'Please set your Wallet PIN before making a purchase.');
  }

  const attemptsRef = db.ref(`walletPinAttempts/${uid}`);
  const attempts = (await attemptsRef.once('value')).val() || {};

  if (Number(attempts.lockedUntil || 0) > now()) {
    const mins = Math.ceil((Number(attempts.lockedUntil) - now()) / 60000);
    throw fail(429, `Too many wrong PIN attempts. Try again in ${mins} minute${mins === 1 ? '' : 's'}.`);
  }

  if (!safeEqual(sha256(pin), user.pinHash)) {
    const lockTx = await attemptsRef.transaction(current => {
      const c = current || {};
      const lockExpired = Number(c.lockedUntil || 0) > 0 && Number(c.lockedUntil) <= now();
      const count = (lockExpired ? 0 : Number(c.count || 0)) + 1;

      if (count >= MAX_PIN_ATTEMPTS) {
        return { count: 0, lockedUntil: now() + PIN_LOCK_MS, updatedAt: now() };
      }

      return { count, lockedUntil: 0, updatedAt: now() };
    });

    const lockedUntil = Number(lockTx?.snapshot?.val()?.lockedUntil || 0);

    if (lockedUntil > now()) {
      await notifyOnce(db, uid, `pinlock_${lockedUntil}`, {
        type: 'wallet_security',
        title: 'Wallet locked for 15 minutes',
        message: `${MAX_PIN_ATTEMPTS} wrong PIN attempts. Purchases are paused for 15 minutes. If this was not you, change your password.`
      });
    }

    throw fail(401, 'Incorrect Wallet PIN.');
  }

  if (attempts.count || attempts.lockedUntil) {
    await attemptsRef.remove().catch(() => {});
  }

  return user;
}

async function reserveWallet(db, uid, amount) {
  const walletRef = db.ref(`users/${uid}/walletBalance`);
  let enough = false;

  const result = await walletRef.transaction(current => {
    enough = false;

    if (current === null) return 0;

    const balance = Number(current);

    if (!Number.isFinite(balance) || balance < amount) return;

    enough = true;
    return balance - amount;
  });

  if (!result.committed || !enough) {
    throw fail(400, 'Insufficient wallet balance.');
  }

  return Number(result.snapshot.val());
}

async function refundOnce(db, uid, orderRef, reason) {
  const claim = await orderRef.child('refundStatus').transaction(current => {
    if (current === 'completed' || current === 'processing') return;
    return 'processing';
  });

  if (!claim.committed) return false;

  const order = (await orderRef.once('value')).val();

  if (!order || !isNaira(order.customerAmount)) {
    await orderRef.update({
      refundStatus: 'error',
      refundError: 'Order amount is invalid.'
    }).catch(() => {});

    return false;
  }

  try {
    const wallet = await db.ref(`users/${uid}/walletBalance`).transaction(
      current => Number(current || 0) + Number(order.customerAmount)
    );

    if (!wallet.committed) {
      throw new Error('Wallet refund transaction did not commit.');
    }
  } catch (error) {
    await orderRef.update({
      refundStatus: 'error',
      refundError: String(error.message || error).slice(0, 200)
    }).catch(() => {});

    throw error;
  }

  const stamp = now();

  try {
    await orderRef.update({
      status: 'refunded',
      refundStatus: 'completed',
      refundReason: String(reason || '').slice(0, 240),
      refundedAt: stamp,
      updatedAt: stamp
    });
  } catch (error) {
    console.error(
      '[DATA-AIRTIME] Refund credited but order not updated (needs admin check):',
      order.id,
      error.message
    );
  }

  await Promise.allSettled([
    db.ref(`users/${uid}/transactions/${order.id}`).update({
      status: 'refunded',
      updatedAt: stamp
    }),

    db.ref(`walletLedger/${uid}/${order.id}`).update({
      status: 'refunded',
      updatedAt: stamp
    }),

    db.ref(`walletLedger/${uid}/${order.id}_refund`).set({
      id: `${order.id}_refund`,
      type: 'purchase_refund',
      direction: 'credit',
      amount: order.customerAmount,
      reference: order.id,
      description: `Refund for ${order.description || 'VTU purchase'}`,
      status: 'completed',
      createdAt: stamp
    })
  ]);

  return true;
}

function registerPurchaseRoute({ app, db, authenticatedUid, kind }) {
  app.post(`/api/data-airtime/${kind}/purchase`, async (req, res) => {
    let uid;
    let orderRef;
    let idempotencyRef;
    let ownsClaim = false;
    let debited = false;
    let providerCalled = false;

    try {
      uid = await authenticatedUid(req);

      try {
        const settings = (await db.ref('platformSettings').once('value')).val() || {};

        if (settings.walletOpsPaused === true) {
          return res.status(503).json({
            ok: false,
            error: 'Purchases are paused for a short while. Please try again later.'
          });
        }
      } catch (_) {}

      const body = req.body || {};
      const phone = String(body.phone || '').replace(/\s+/g, '');
      const network = String(body.network || '').trim().toUpperCase();
      const idempotencyKey = String(body.idempotencyKey || '').trim();

      if (!/^0\d{10}$/.test(phone)) {
        return res.status(400).json({
          ok: false,
          error: 'Enter a valid 11-digit Nigerian phone number.'
        });
      }

      if (!ALLOWED_NETWORKS.has(network)) {
        return res.status(400).json({
          ok: false,
          error: 'Select a supported network.'
        });
      }

      if (!/^[A-Za-z0-9_-]{8,100}$/.test(idempotencyKey)) {
        return res.status(400).json({
          ok: false,
          error: 'A valid idempotencyKey (8–100 characters) is required.'
        });
      }

      // AUDIT FIX: refuse BEFORE any money moves if the provider is not configured correctly.
      // Previously this error surfaced after the wallet was debited and was misreported as "pending".
      // (The provider-specific check now runs below, once we know which provider will be used.)

      await verifyWalletPin(db, uid, body.pin);

      let providerBody;
      let customerAmount;
      let description;
      let providerPlanId = null;
      let providerCost = null;
      let provider = 'MELE';

      const providerRequestId = `MH_${crypto.randomUUID().replace(/-/g, '')}`;

      if (kind === 'data') {
        const planId = String(body.planId || '').trim();

        if (!/^\d{1,10}$/.test(planId)) {
          return res.status(400).json({
            ok: false,
            error: 'Select a valid data plan.'
          });
        }

        const plan = (await db.ref(`serviceCatalog/dataPlans/${planId}`).once('value')).val();

        if (
          !plan ||
          !isNaira(plan.sellingPrice) ||
          !/^\d{1,10}$/.test(String(plan.providerPlanId || ''))
        ) {
          return res.status(503).json({
            ok: false,
            error: 'This plan is not fully configured yet. Please contact support.'
          });
        }

        // Never send another provider's plan ID to MELE. This runs before any money moves.
        if (!isOfferable(planProvider(plan))) {
          return res.status(503).json({
            ok: false,
            error: 'This plan is not available yet. You have not been charged.'
          });
        }

        if (planProvider(plan) === 'ALRAHUZ' && !/^\d{1,4}$/.test(String(plan.providerNetworkId ?? ''))) {
          return res.status(503).json({
            ok: false,
            error: 'This plan is not available yet. You have not been charged.'
          });
        }

        if (
          plan.enabled !== true ||
          plan.verified !== true ||
          String(plan.network || '').toUpperCase() !== network
        ) {
          return res.status(400).json({
            ok: false,
            error: 'This data plan is unavailable. Refresh the plans and try again.'
          });
        }

        const cost = Number(plan.providerCost);

        if (
          Number.isFinite(cost) &&
          cost > 0 &&
          Number(plan.sellingPrice) < cost
        ) {
          return res.status(503).json({
            ok: false,
            error: 'This plan is temporarily unavailable. Please contact support.'
          });
        }

        providerCost = Number.isFinite(cost) && cost > 0 ? cost : null;
        customerAmount = Number(plan.sellingPrice);
        providerPlanId = Number(plan.providerPlanId);
        description = `${network} ${String(plan.name || 'Data bundle').slice(0, 80)}`;
        provider = planProvider(plan);

        providerBody = provider === 'PAIRGATE'
          ? {
              provider_id: network.toLowerCase(),
              plan_id: String(providerPlanId),
              recipient: phone,
              reference: providerRequestId
            }
          : provider === 'ALRAHUZ'
            ? {
                network: Number(plan.providerNetworkId),
                plan: providerPlanId,
                mobile_number: phone,
                Ported_number: false,
                customer_ref: providerRequestId
              }
            : {
                network: NETWORK_IDS[network],
                phone,
                plan: providerPlanId,
                'request-id': providerRequestId
              };
      } else {
        const amount = Number(body.amount);

        if (!Number.isSafeInteger(amount) || amount < 50 || amount > 50000) {
          return res.status(400).json({
            ok: false,
            error: 'Airtime amount must be between ₦50 and ₦50,000.'
          });
        }

        customerAmount = amount;
        provider = airtimeProvider();

        // providerCost is what the provider charges us. AIRTIME_CUSTOMER_DISCOUNT_PERCENT (for example 1) is the
        // share of that saving passed on to the customer, never more than the saving itself. The price is
        // rounded up to whole naira because refunds only work on whole-naira amounts.
        const costPercent = airtimeCostPercent(provider, network);
        if (costPercent !== null) {
          providerCost = Math.round(amount * costPercent) / 100;
          const give = Math.min(Number(process.env.AIRTIME_CUSTOMER_DISCOUNT_PERCENT) || 0, 100 - costPercent);
          if (give > 0) customerAmount = Math.max(1, Math.ceil(Math.round(amount * (100 - give) * 100) / 10000));
        }

        description = `${network} airtime ₦${amount}`;

        let alrahuzNetworkId = null;
        if (provider === 'ALRAHUZ') {
          alrahuzNetworkId = await alrahuzAirtimeNetworkId(db, network);
          if (!alrahuzNetworkId) {
            return res.status(503).json({
              ok: false,
              error: 'Airtime is not available yet. You have not been charged.'
            });
          }
        }

        // MELE's airtime body format should still be verified against its documentation before going live.
        providerBody = provider === 'PAIRGATE'
          ? {
              provider_id: network.toLowerCase(),
              amount,
              recipient: phone,
              reference: providerRequestId
            }
          : provider === 'ALRAHUZ'
            ? {
                network: alrahuzNetworkId,
                mobile_number: phone,
                amount: String(amount),
                airtime_type: 'VTU',
                Ported_number: false
              }
            : {
              network,
              phone,
              amount,
              reference: providerRequestId
            };
      }

      idempotencyRef = db.ref(`dataAirtimeIdempotency/${uid}/${idempotencyKey}`);

      let createdClaim = false;

      const claim = await idempotencyRef.transaction(current => {
        createdClaim = false;

        if (current) return;

        createdClaim = true;
        return { state: 'claimed', createdAt: now() };
      });

      ownsClaim = claim.committed && createdClaim;

      if (!ownsClaim) {
        const existingClaim = claim.snapshot.val() || {};

        if (existingClaim.orderId) {
          const existing = (
            await db.ref(`dataAirtimeOrders/${uid}/${existingClaim.orderId}`).once('value')
          ).val();

          if (existing) {
            return res.status(200).json({
              ok: true,
              duplicate: true,
              orderId: existing.id,
              status: existing.status,
              message: 'This purchase was already submitted. Showing its current status.'
            });
          }
        }

        return res.status(409).json({
          ok: false,
          error: 'This purchase request is already being processed. Check Recent transactions shortly.'
        });
      }

      const id = `vtu_${crypto.randomUUID().replace(/-/g, '')}`;

      orderRef = db.ref(`dataAirtimeOrders/${uid}/${id}`);

      if (provider === 'MELE') {
        try {
          providerKey();
        } catch (configError) {
          console.error('[DATA-AIRTIME] Provider configuration error:', configError.message);
          return res.status(503).json({
            ok: false,
            error: 'This service is temporarily unavailable. You have not been charged. Please try again later.'
          });
        }
      }

      const mode = provider === 'PAIRGATE'
        ? pairgateMode()
        : provider === 'ALRAHUZ'
          ? alrahuzMode()
          : String(process.env.MELE_MODE || 'test').toLowerCase();

      const order = {
        id,
        uid,
        kind,
        network,
        phone,
        description,
        customerAmount,
        providerPlanId,
        providerCost,
        profit: providerCost !== null ? customerAmount - providerCost : null,
        provider: `${provider}_DATA`,
        providerReference: providerRequestId,
        mode,
        status: 'creating',
        refundStatus: 'not_required',
        idempotencyKey,
        createdAt: now(),
        updatedAt: now()
      };

      await orderRef.set(order);
      await idempotencyRef.update({
        orderId: id,
        state: 'processing',
        updatedAt: now()
      });

      const balanceAfter = await reserveWallet(db, uid, customerAmount);
      debited = true;

      await Promise.all([
        orderRef.update({
          status: 'processing',
          balanceAfter,
          debitedAt: now()
        }),

        db.ref(`users/${uid}/transactions/${id}`).set({
          type: kind === 'data' ? 'data_purchase' : 'airtime_purchase',
          direction: 'debit',
          amount: customerAmount,
          reference: id,
          description,
          status: 'processing',
          createdAt: now()
        }),

        db.ref(`walletLedger/${uid}/${id}`).set({
          id,
          type: kind === 'data' ? 'data_purchase' : 'airtime_purchase',
          direction: 'debit',
          amount: customerAmount,
          reference: id,
          description,
          status: 'processing',
          createdAt: now()
        })
      ]);

      providerCalled = true;

      let providerResult;

      try {
        providerResult = provider === 'PAIRGATE'
          ? await pairgateRequest(kind === 'data' ? '/data/purchase' : '/airtime/purchase', { body: providerBody, mode })
          : provider === 'ALRAHUZ'
            ? await alrahuzRequest(kind === 'data' ? '/api/data/' : '/api/topup/', { body: providerBody, mode })
            : await meleRequest(
              kind === 'data' ? '/data' : '/topup',
              { method: 'POST', body: providerBody }
            );
      } catch (networkError) {
        await orderRef.update({
          status: 'pending',
          providerMessage: 'Provider response not confirmed. Do not retry this order; check its status.',
          providerError: String(networkError.message || networkError).slice(0, 180),
          updatedAt: now()
        });

        await Promise.allSettled([
          db.ref(`users/${uid}/transactions/${id}`).update({ status: 'pending' }),
          idempotencyRef.update({ state: 'pending' }),
          notifyOnce(db, uid, `${id}_pending`, orderNote({ kind, description, phone, customerAmount }, 'pending'))
        ]);

        return res.status(202).json({
          ok: true,
          orderId: id,
          status: 'pending',
          message: 'Your purchase is being checked. Do not pay again; check its status in Recent transactions.'
        });
      }

      const httpStatus = providerResult.response.status;
      const providerStatus = normalizeStatus(providerResult.payload);
      const providerRef =
        providerResult.payload?.data?.reference ||
        providerResult.payload?.reference ||
        order.providerReference;

      if (providerStatus === 'success' && providerResult.response.ok) {
        await orderRef.update({
          status: 'completed',
          providerReference: providerRef,
          providerResponse: snapshotPayload(providerResult.payload),
          completedAt: now(),
          updatedAt: now()
        });

        await Promise.allSettled([
          db.ref(`users/${uid}/transactions/${id}`).update({
            status: 'completed',
            providerReference: providerRef,
            completedAt: now()
          }),

          db.ref(`walletLedger/${uid}/${id}`).update({
            status: 'completed',
            providerReference: providerRef
          }),

          idempotencyRef.update({ state: 'completed' }),
          notifyOnce(db, uid, `${id}_done`, orderNote({ kind, description, phone, customerAmount }, 'done'))
        ]);

        return res.json({
          ok: true,
          orderId: id,
          status: 'completed',
          message: 'Purchase completed successfully.'
        });
      }

      const clearlyFailed =
        httpStatus < 500 &&
        (providerStatus === 'failed' || (httpStatus >= 400 && httpStatus !== 408));

      if (clearlyFailed) {
        const message = safeError(providerResult.payload, 'Provider rejected the purchase.');

        await orderRef.update({
          status: 'failed',
          providerReference: providerRef,
          providerMessage: message,
          providerHttpStatus: httpStatus,
          providerResponse: snapshotPayload(providerResult.payload),
          updatedAt: now()
        });

        const refunded = await refundOnce(db, uid, orderRef, message);

        if (refunded) await notifyOnce(db, uid, `${id}_refund`, orderNote({ kind, description, phone, customerAmount }, 'refund'));

        await idempotencyRef.update({
          state: refunded ? 'refunded' : 'failed'
        }).catch(() => {});

        return res.status(200).json({
          ok: true,
          orderId: id,
          status: refunded ? 'refunded' : 'pending',
          message: refunded
            ? 'The provider could not complete this purchase. Your wallet has been refunded.'
            : 'The purchase could not be completed. Your refund is being processed.'
        });
      }

      await orderRef.update({
        status: 'pending',
        providerReference: providerRef,
        providerMessage: safeError(
          providerResult.payload,
          'Provider has not confirmed the transaction.'
        ),
        providerHttpStatus: httpStatus,
        providerResponse: snapshotPayload(providerResult.payload),
        updatedAt: now()
      });

      await Promise.allSettled([
        db.ref(`users/${uid}/transactions/${id}`).update({
          status: 'pending',
          providerReference: providerRef
        }),

        idempotencyRef.update({ state: 'pending' }),
        notifyOnce(db, uid, `${id}_pending`, orderNote({ kind, description, phone, customerAmount }, 'pending'))
      ]);

      return res.status(202).json({
        ok: true,
        orderId: id,
        status: 'pending',
        message: 'The provider has not confirmed this purchase yet. Do not retry or pay again.'
      });

    } catch (error) {
      console.error(`[DATA-AIRTIME] ${kind} purchase error:`, error);

      if (orderRef && providerCalled) {
        await orderRef.update({
          status: 'pending',
          providerMessage: 'Result could not be recorded. Needs a status check.',
          updatedAt: now()
        }).catch(() => {});

        return res.status(202).json({
          ok: true,
          orderId: orderRef.key,
          status: 'pending',
          message: 'Your purchase is being checked. Do not pay again; check its status in Recent transactions.'
        });
      }

      let refunded = false;

      if (debited && orderRef && uid) {
        try {
          refunded = await refundOnce(
            db,
            uid,
            orderRef,
            'Internal processing error before the provider was contacted.'
          );
        } catch (refundError) {
          console.error('[DATA-AIRTIME] Refund needs admin review:', refundError);
        }

        if (idempotencyRef && ownsClaim) {
          await idempotencyRef.update({
            state: refunded ? 'refunded' : 'failed'
          }).catch(() => {});
        }
      } else {
        if (orderRef) await orderRef.remove().catch(() => {});
        if (idempotencyRef && ownsClaim) await idempotencyRef.remove().catch(() => {});
      }

      const status = error.status || (error.message === 'Unauthorized' ? 401 : 500);
      const suffix = debited
        ? (refunded
          ? ' Your wallet has been refunded.'
          : ' If your wallet was charged, contact support with your order reference.')
        : '';

      return res.status(status).json({
        ok: false,
        error: (error.message || 'Purchase could not be processed.') + suffix
      });
    }
  });
}

// Selling price = cost + margin. Margin is the smaller of 10% of cost and the larger of N20 and 4% of cost.
// Above N2,400 the margin is raised to 2% + N110 (never above 10%) so a Paystack top-up fee does not eat it.
// Size in MB from text like "75MB", "1.5GB" or "2GB (CG)". Null when no size is found.
function sizeInMB(text) {
  const m = String(text || '').match(/(\d+(?:\.\d+)?)\s*(MB|GB|TB)/i);
  if (!m) return null;
  const value = Number(m[1]);
  const unit = m[2].toUpperCase();
  return unit === 'MB' ? value : unit === 'GB' ? value * 1000 : value * 1000000;
}

function sellingPriceFor(cost, days, sizeMb = null) {
  // Plans of 250MB or less (75MB, 110MB, 200MB...) get a tiny margin so customers see low prices.
  if (sizeMb !== null && sizeMb <= 250) {
    const small = Number(process.env.SMALL_PLAN_MARGIN_NAIRA);
    return Math.ceil(cost + (Number.isFinite(small) && small >= 0 ? small : 3));
  }
  const tenPercent = cost * 0.10;
  const floor = Math.max(20, cost * 0.04, cost >= 2400 ? cost * 0.02 + 110 : 0);
  return Math.ceil(cost + Math.min(tenPercent, floor));
}

// Alrahuz writes validity many ways ("1DAY VALIDITY", "1 Daily (75MB)", "30DAYS", "1 month"). Returns whole days or null.
function daysFromValidity(text) {
  const t = String(text || '');
  let m = t.match(/(\d+)\s*(?:days?|daily)/i);
  if (m) return Number(m[1]);
  m = t.match(/(\d+)\s*weeks?/i);
  if (m) return Number(m[1]) * 7;
  m = t.match(/(\d+)\s*months?/i);
  if (m) return Number(m[1]) * 30;
  return null;
}

// Some Alrahuz rows give a size that disagrees with the size in brackets (for example "0.75 GB" and "(75MB)").
// The bracketed size is the one that matches the price, so it wins. Result looks like "75MB" or "2GB".
function cleanSize(size, validity) {
  const pick = String(validity || '').match(/\(\s*(\d+(?:\.\d+)?)\s*(MB|GB|TB)\s*\)/i) ||
    String(size || '').match(/(\d+(?:\.\d+)?)\s*(MB|GB|TB)/i);
  if (!pick) return String(size || '').trim();
  let value = Number(pick[1]);
  let unit = pick[2].toUpperCase();
  if (unit === 'MB' && value >= 1000 && value % 1000 === 0) { value /= 1000; unit = 'GB'; }
  return `${value}${unit}`;
}

// Switches every MELE plan off when REMOVE_MELE_PLANS=yes. Nothing is deleted, so a plan can be turned back on.
async function disableMelePlans(db) {
  const root = db.ref('serviceCatalog/dataPlans');
  const plans = (await root.once('value')).val() || {};
  const updates = {};
  let count = 0;
  for (const [key, plan] of Object.entries(plans)) {
    if (planProvider(plan) === 'MELE' && plan?.enabled !== false) {
      updates[`${key}/enabled`] = false;
      count++;
    }
  }
  if (count) await root.update(updates);
  console.log(`[MELE PLANS] switched off ${count} plans.`);
}

// Copies every Alrahuz data plan into the catalog at cost + margin, when SYNC_ALRAHUZ_PLANS=yes.
// It only reads Alrahuz's plan list (nothing is bought). Entry names are 800000 + Alrahuz plan ID,
// so MELE and Pairgate plans are never touched. A plan you switched off by hand stays off.
async function syncAlrahuzPlans(db) {
  const NET = { MTN: 'MTN', GLO: 'GLO', AIRTEL: 'AIRTEL', '9MOBILE': '9MOBILE', ETISALAT: '9MOBILE' };
  const cleanNet = v => NET[String(v || '').toUpperCase().replace(/_?PLANS?$/, '').replace(/\s+/g, '')] || null;
  // The result is also saved at serviceCatalog/syncStatus/alrahuz, so it can be read in the Firebase console.
  const saveStatus = (state, message, extra = {}) =>
    db.ref('serviceCatalog/syncStatus/alrahuz').set({ at: Date.now(), state, message: String(message).slice(0, 300), ...extra }).catch(() => {});

  const response = await fetch(`${ALRAHUZ_BASE_URL}/api/get/network/`, {
    headers: { Authorization: await alrahuzAuthorization(), Accept: 'application/json' },
    signal: AbortSignal.timeout(20000)
  });
  const text = await response.text();
  let body = null;
  try { body = JSON.parse(text); } catch { /* not JSON */ }
  if (!response.ok || !body) {
    console.log('[ALRAHUZ SYNC] could not read the plan list:', response.status, text.replace(/\s+/g, ' ').slice(0, 300));
    await saveStatus('failed', `Alrahuz replied HTTP ${response.status}: ${text.replace(/\s+/g, ' ').slice(0, 200)}`);
    return;
  }

  // The reply is grouped by network: { "MTN": { network_info: {...}, data_plans: [ {...}, ... ] }, ... }.
  // Walk it and collect every row that looks like a plan.
  const rows = [];
  let firstRaw = null;
  // Each plan carries one price per account type (plan_amount, Super_price, api_price, ...). plan_amount is used
  // unless ALRAHUZ_PRICE_FIELD names another one (for example api_price after an upgrade to an API account).
  const priceField = /^[A-Za-z_]{3,40}$/.test(String(process.env.ALRAHUZ_PRICE_FIELD || '').trim())
    ? String(process.env.ALRAHUZ_PRICE_FIELD).trim()
    : null;
  const TYPE_WORDS = /^(?:SME\s?\d?|GIFTING|CORPORATE\s*GIFTING|CG|AWOOF|DATA\s*SHARE|DATA\s*COUPONS?)$/i;
  const walk = (node, ctx) => {
    if (Array.isArray(node)) return node.forEach(item => walk(item, ctx));
    if (!node || typeof node !== 'object') return;
    const amount = Number((priceField ? node[priceField] : undefined) ?? node.plan_amount ?? node.amount ?? node.price);
    const id = node.id ?? node.plan_id;
    // Size is plan_size + plan_Volume ("75.0" + "MB"). Older shapes keep it in plan_name ("1000.0MB"), where
    // "plan" can be a plan ID, so only a field that really looks like a size is accepted.
    const volume = String(node.plan_Volume ?? node.plan_volume ?? '').trim();
    const size = [node.plan_size !== undefined && volume ? `${node.plan_size} ${volume}` : '', node.plan_name, node.size, node.plan, node.name]
      .map(v => (v === undefined || v === null ? '' : String(v)))
      .find(v => /\d\s*(?:MB|GB|TB)/i.test(v));
    if (id !== undefined && Number.isFinite(amount) && size !== undefined) {
      if (!firstRaw) firstRaw = node;
      const strings = Object.entries(node).filter(([, v]) => typeof v === 'string').map(([k, v]) => [k, v.trim()]);
      const typeText = strings.find(([, v]) => TYPE_WORDS.test(v));
      const validityText =
        strings.find(([k, v]) => /valid|duration|expir|month|day/i.test(k) && /\d/.test(v)) ||
        strings.find(([, v]) => /\d+\s*(?:days?|daily|weeks?|months?)/i.test(v));
      const netId = [node.network_id, node.network, ctx.id].map(Number).find(n => Number.isInteger(n) && n > 0 && n < 10000);
      const rawType = typeText ? typeText[1] : (typeof node.plan_type === 'string' ? node.plan_type : typeof node.type === 'string' ? node.type : '');
      rows.push({
        id: String(id),
        net: cleanNet(node.plan_network ?? node.network_name) || ctx.net,
        netId,
        type: rawType.replace(/\s+/g, ' ').trim().toUpperCase() || null,
        size: String(size).trim(),
        validity: (validityText ? validityText[1] : String(node.month_validate ?? node.validity ?? '')).trim() || null,
        cost: amount
      });
      return;
    }
    const own = cleanNet(node.name ?? node.network_name ?? node.plan_network);
    const next = own ? { net: own, id: node.id ?? node.network_id ?? ctx.id } : ctx;
    for (const [key, value] of Object.entries(node)) walk(value, { net: cleanNet(key) || next.net, id: next.id });
  };
  walk(body, { net: null, id: null });
  // A short look at one plan (empty fields left out), saved with the result so mistakes are easy to spot.
  const compact = value => JSON.stringify(value, (k, v) => (v === null || v === '' ? undefined : v)) || '';

  const root = db.ref('serviceCatalog/dataPlans');
  const existing = (await root.once('value')).val() || {};
  const updates = {};
  let count = 0;
  let skipped = 0;
  const dailyNetworks = new Set();

  for (const row of rows) {
    if (!row.net || !/^\d{1,5}$/.test(row.id) || !(row.cost > 0) || !row.netId) { skipped++; continue; }
    const key = String(800000 + Number(row.id));
    const days = daysFromValidity(row.validity);
    if (days === 1) dailyNetworks.add(row.net);
    updates[key] = {
      provider: 'ALRAHUZ',
      network: row.net,
      type: row.type,
      name: cleanSize(row.size, row.validity).slice(0, 80),
      validity: days ? `${days} Days` : row.validity,
      providerPlanId: Number(row.id),
      providerNetworkId: row.netId,
      providerCost: row.cost,
      sellingPrice: sellingPriceFor(row.cost, days, sizeInMB(cleanSize(row.size, row.validity))),
      enabled: existing[key]?.enabled !== false,
      verified: true
    };
    count++;
  }

  // Alrahuz's 1-day plans replace Pairgate's 1-day plans on every network where Alrahuz has some.
  // Nothing is deleted; switch a plan back on in the admin panel if you want it again.
  let retired = 0;
  for (const [key, plan] of Object.entries(existing)) {
    if (plan?.provider === 'PAIRGATE' && plan.enabled !== false && dailyNetworks.has(plan.network) && daysFromValidity(plan.validity) === 1) {
      updates[`${key}/enabled`] = false;
      retired++;
    }
  }

  if (count) await root.update(updates);
  if (retired) console.log(`[ALRAHUZ SYNC] switched off ${retired} Pairgate 1-day plans (replaced by Alrahuz).`);
  if (!count) {
    console.log('[ALRAHUZ SYNC] no plans recognised. Reply started with:', compact(body).slice(0, 900));
    await saveStatus('failed', `No plans recognised. Reply began: ${compact(body).slice(0, 250)}`);
  } else {
    await saveStatus('ok', `${count} plans saved, ${skipped} skipped, ${retired} Pairgate 1-day plans switched off.`, { plans: count, skipped, retired, sample: compact(firstRaw).slice(0, 700) });
  }
  console.log(`[ALRAHUZ SYNC] finished: ${count} plans saved, ${skipped} rows skipped.`);
}

// Copies every Pairgate data plan into the catalog at cost + 10%, when SYNC_PAIRGATE_PLANS=yes.
// It only reads from Pairgate (nothing is bought). Entry names are 900000 + Pairgate plan ID,
// so MELE plans are never touched. A plan you switched off by hand stays off.
async function syncPairgatePlans(db, pauseMs = 6000) {
  const root = db.ref('serviceCatalog/dataPlans');
  const existing = (await root.once('value')).val() || {};
  const updates = {};
  let count = 0;

  for (const network of ['MTN', 'AIRTEL', 'GLO', '9MOBILE']) {
    for (const type of ['CG', 'CG_LITE', 'SME', 'GIFTING', 'AWOOF']) {
      await new Promise(done => setTimeout(done, pauseMs)); // Pairgate rate limit
      try {
        const ask = () => fetch(`${PAIRGATE_BASE_URL}/data-plans?provider_id=${network.toLowerCase()}&plan_type=${type}`, {
          headers: { Authorization: `Bearer ${String(process.env.PAIRGATE_API_KEY || '').trim()}`, Accept: 'application/json' },
          signal: AbortSignal.timeout(15000)
        });
        let response = await ask();
        // Too many requests: wait about a minute and try again, up to 3 times.
        for (let attempt = 0; response.status === 429 && attempt < 3; attempt++) {
          await new Promise(done => setTimeout(done, pauseMs * 11));
          response = await ask();
        }
        const body = await response.json();
        if (!response.ok || body?.status !== 'success') {
          console.log('[PAIRGATE SYNC]', network, type, 'skipped:', response.status, body?.message || '');
          continue;
        }

        for (const plan of Object.values(body.data || {}).flat()) {
          const id = String(plan?.plan_id || '');
          const cost = Number(plan?.price);
          if (!/^\d{1,5}$/.test(id) || !(cost > 0)) continue;

          const key = String(900000 + Number(id));
          const days = Number(plan.duration);
          updates[key] = {
            provider: 'PAIRGATE',
            network,
            type,
            name: String(plan.name || 'Data bundle').slice(0, 80),
            validity: days > 0 ? `${days} Days` : null,
            providerPlanId: Number(id),
            providerCost: cost,
            sellingPrice: sellingPriceFor(cost, Number(plan.duration) || null, sizeInMB(plan.name)),
            enabled: existing[key]?.enabled !== false,
            verified: true
          };
          count++;
        }
      } catch (error) {
        console.log('[PAIRGATE SYNC]', network, type, 'failed:', error.message);
      }
    }
  }

  // The hand-made test plan would show twice, so switch it off once the real copy exists.
  if (updates['900015'] && existing['9001']?.provider === 'PAIRGATE') updates['9001/enabled'] = false;

  // Both syncs start at boot. Re-read the on/off switches just before saving, so a plan the Alrahuz sync
  // switched off in the meantime (a replaced 1-day plan) is not switched back on by this older snapshot.
  const fresh = (await root.once('value')).val() || {};
  for (const [key, plan] of Object.entries(updates)) {
    if (plan && typeof plan === 'object' && fresh[key]?.enabled === false) plan.enabled = false;
  }

  if (count) await root.update(updates);
  console.log(`[PAIRGATE SYNC] finished: ${count} plans saved.`);
}

// Asks the provider about an order that has not finished, and completes or refunds it only when the
// provider itself confirms the result. Used by the customer's status check and by the background job.
async function settleOrderWithProvider(db, uid, order, orderRef) {
      // AUDIT FIX: an order stuck in 'processing' (server restarted after the debit) older than 2 minutes
      // is also checked with the provider. It is only completed/refunded when MELE itself confirms the outcome.
      const staleProcessing = order.status === 'processing' && now() - Number(order.createdAt || 0) > 120000;

      // Each order is checked only with the provider that received it.
      // Pairgate can be checked only once it has given us its TRX reference code.
      const isPairgateOrder = order.provider === 'PAIRGATE_DATA' &&
        String(order.providerReference || '').startsWith('TRX');
      const isAlrahuzOrder = order.provider === 'ALRAHUZ_DATA' &&
        !!order.providerReference && !String(order.providerReference).startsWith('MH_');
      const isMeleOrder = !order.provider || order.provider === 'MELE_DATA';

      if ((isMeleOrder || isPairgateOrder || isAlrahuzOrder) && (order.status === 'pending' || staleProcessing) && order.providerReference) {
        const ref = encodeURIComponent(order.providerReference);

        const statusPath = order.kind === 'data'
          ? `/data/status?ref=${ref}`
          : (
              process.env.MELE_AIRTIME_STATUS_PATH
                ? `${String(process.env.MELE_AIRTIME_STATUS_PATH).trim()}${ref}`
                : `/airtime/status?ref=${ref}` // AUDIT FIX: documented MELE airtime status endpoint
            );

        if (statusPath) {
          try {
            const result = isPairgateOrder
              ? await pairgateRequest(`/transaction/status?reference_code=${ref}`)
              : isAlrahuzOrder
                ? await alrahuzRequest(order.kind === 'data' ? `/api/data/${ref}` : `/api/topup/${ref}`)
                : await meleRequest(statusPath);

            if (result.response.ok) {
              const status = normalizeStatus(result.payload);

              if (status === 'success') {
                await orderRef.update({
                  status: 'completed',
                  providerResponse: snapshotPayload(result.payload),
                  completedAt: now(),
                  updatedAt: now()
                });

                await Promise.allSettled([
                  db.ref(`users/${uid}/transactions/${order.id}`).update({
                    status: 'completed',
                    completedAt: now()
                  }),

                  db.ref(`walletLedger/${uid}/${order.id}`).update({
                    status: 'completed'
                  }),

                  db.ref(`dataAirtimeIdempotency/${uid}/${order.idempotencyKey}`).update({
                    state: 'completed'
                  }),

                  notifyOnce(db, uid, `${order.id}_done`, orderNote(order, 'done'))
                ]);

                order.status = 'completed';

              } else if (status === 'failed') {
                const message = safeError(
                  result.payload,
                  'Provider confirmed the transaction failed.'
                );

                await orderRef.update({
                  status: 'failed',
                  updatedAt: now(),
                  providerResponse: snapshotPayload(result.payload)
                });

                const refunded = await refundOnce(db, uid, orderRef, message);

                if (refunded) await notifyOnce(db, uid, `${order.id}_refund`, orderNote(order, 'refund'));

                await db.ref(
                  `dataAirtimeIdempotency/${uid}/${order.idempotencyKey}`
                ).update({
                  state: refunded ? 'refunded' : 'failed'
                }).catch(() => {});

                order.status = refunded ? 'refunded' : 'pending';
              }
            }

          } catch (statusError) {
            console.error(
              '[DATA-AIRTIME] Status query failed:',
              statusError.message
            );
          }
        }
      }

  return order;
}

const OPEN_STATUSES = ['pending', 'creating', 'processing'];

// Every few minutes, re-check open orders that already have a provider reference.
async function autoCheckOpenOrders(db) {
  const snap = await db.ref('dataAirtimeOrders').once('value');
  const jobs = [];
  snap.forEach(userSnap => {
    userSnap.forEach(child => {
      const o = child.val();
      const age = now() - Number(o?.createdAt || 0);
      if (o?.id && OPEN_STATUSES.includes(o.status) && age > 120000 && age < 10 * 24 * 3600 * 1000) {
        jobs.push({ uid: userSnap.key, order: o });
      }
    });
  });
  for (const { uid, order } of jobs.slice(0, 20)) {
    try {
      await settleOrderWithProvider(db, uid, order, db.ref(`dataAirtimeOrders/${uid}/${order.id}`));
    } catch (error) {
      console.error('[DATA-AIRTIME] Auto-check failed for', order.id, error.message);
    }
  }
}

// For each network, size and validity band (daily, weekly, monthly, long), shows up to 3 options:
//   cheapest  - the lowest price
//   strong    - the cheapest plan of a "stronger" type (STRONG_PLAN_TYPES, default GIFTING then SME)
//   long      - the longest validity
// and one extra only when needed so that every provider with that size is represented (so at most 4).
// Bundles with extras ("+ YouTube", "+ minutes") and plans with no clear size or validity are always kept.
// Firebase is not changed. Turn off with DEDUPE_PLANS=no on Render.
function pickPlanOptions(plans) {
  if (String(process.env.DEDUPE_PLANS || '').toLowerCase() === 'no') return plans;

  const PLAIN = /^\s*\d+(?:\.\d+)?\s*(?:MB|GB|TB)\s*(?:\([^)]*\))?\s*$/i;
  const strongTypes = String(process.env.STRONG_PLAN_TYPES || 'GIFTING,SME')
    .split(',').map(x => x.trim().toUpperCase()).filter(Boolean);
  const band = days => (days <= 2 ? 'daily' : days <= 10 ? 'weekly' : days <= 45 ? 'monthly' : 'long');

  const kept = [];
  const groups = new Map();
  for (const p of plans) {
    const mb = sizeInMB(p.name);
    const days = daysFromValidity(p.validity);
    if (mb === null || !days || !PLAIN.test(String(p.name || ''))) { kept.push(p); continue; }
    const key = `${p.network}|${mb}|${band(days)}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push({ ...p, _days: days });
  }

  const byPrice = (a, b) => a.price - b.price || b._days - a._days || String(a.id).localeCompare(String(b.id));
  const out = [...kept];

  for (const list of groups.values()) {
    const picked = new Map();
    const take = (plan, tag) => {
      if (!plan) return;
      if (picked.has(plan.id)) picked.get(plan.id).tags.push(tag);
      else picked.set(plan.id, { plan, tags: [tag] });
    };

    take([...list].sort(byPrice)[0], 'cheapest');

    for (const type of strongTypes) {
      const candidate = list
        .filter(p => String(p.type || '').toUpperCase() === type && !picked.has(p.id))
        .sort(byPrice)[0];
      if (candidate) { take(candidate, 'strong'); break; }
    }

    // Only offer a "long validity" option when it really lasts longer than the options already chosen.
    const longestPicked = Math.max(...[...picked.values()].map(x => x.plan._days));
    const longer = [...list]
      .filter(p => !picked.has(p.id) && p._days > longestPicked)
      .sort((a, b) => b._days - a._days || byPrice(a, b))[0];
    take(longer, 'long');

    for (const provider of new Set(list.map(p => p.provider))) {
      if (![...picked.values()].some(x => x.plan.provider === provider)) {
        take(list.filter(p => p.provider === provider).sort(byPrice)[0], 'alternative');
      }
    }

    for (const { plan, tags } of picked.values()) out.push({ ...plan, tags });
  }
  return out;
}

export default function registerDataAirtime({ app, db, authenticatedUid, requireAdmin }) {
  if (String(process.env.AUTO_CHECK_ORDERS || '').toLowerCase() !== 'no') {
    const timer = setInterval(() => {
      autoCheckOpenOrders(db).catch(error => console.error('[DATA-AIRTIME] Auto-check error:', error.message));
    }, 3 * 60 * 1000);
    if (typeof timer.unref === 'function') timer.unref();
  }
  if (process.env.LOG_ALRAHUZ_NETWORKS === 'yes' && alrahuzReady()) logAlrahuzNetworks();
  if (process.env.REMOVE_MELE_PLANS === 'yes') {
    disableMelePlans(db).catch(error => console.error('[MELE PLANS] error:', error.message));
  }
  if (process.env.SYNC_ALRAHUZ_PLANS === 'yes') {
    const saveFailure = message =>
      db.ref('serviceCatalog/syncStatus/alrahuz').set({ at: Date.now(), state: 'failed', message: String(message).slice(0, 300) }).catch(() => {});
    if (!alrahuzReady()) {
      console.error('[ALRAHUZ SYNC] skipped: set ALRAHUZ_API_TOKEN, or ALRAHUZ_USERNAME and ALRAHUZ_PASSWORD, on Render.');
      saveFailure('Skipped: no ALRAHUZ_API_TOKEN, or ALRAHUZ_USERNAME and ALRAHUZ_PASSWORD, is set on Render.');
    } else {
      syncAlrahuzPlans(db).catch(error => {
        console.error('[ALRAHUZ SYNC] error:', error.message);
        saveFailure(error.message || 'Unknown error');
      });
    }
  }
  if (process.env.SYNC_PAIRGATE_PLANS === 'yes') {
    syncPairgatePlans(db).catch(error => console.error('[PAIRGATE SYNC] error:', error.message));
  }


  // ==========================================================================
  // CUSTOMER-FACING VERIFIED DATA PLANS
  // ==========================================================================
  // ==========================================================================
  // CUSTOMER: WALLET SUMMARY (balance, PIN status, restriction) for the Data & Airtime page
  // ==========================================================================
  app.get('/api/data-airtime/wallet', async (req, res) => {
    try {
      const uid = await authenticatedUid(req);
      const user = (await db.ref(`users/${uid}`).once('value')).val() || {};

      return res.json({
        ok: true,
        balance: Number(user.walletBalance) || 0,
        pinSet: !!user.pinHash,
        restricted: user.banned === true || user.status === 'banned' || user.walletFrozen === true
      });
    } catch (error) {
      return res.status(
        error.message === 'Unauthorized' ? 401 : 500
      ).json({
        ok: false,
        error: error.message || 'Could not load wallet.'
      });
    }
  });

  app.get('/api/data-airtime/plans', async (req, res) => {
    try {
      await authenticatedUid(req);

      const network = String(req.query.network || '').trim().toUpperCase();

      if (network && !ALLOWED_NETWORKS.has(network)) {
        return res.status(400).json({
          ok: false,
          error: 'Select a supported network.'
        });
      }

      const snap = await db.ref('serviceCatalog/dataPlans').once('value');
      const raw = snap.val() || {};

      const candidates = Object.entries(raw)
        .map(([id, p]) => ({
          id,
          network: String(p?.network || '').toUpperCase(),
          name: p?.name || 'Data bundle',
          validity: p?.validity || null,
          type: p?.type || null,
          price: Number(p?.sellingPrice),
          cost: Number(p?.providerCost),
          providerPlanId: String(p?.providerPlanId || ''),
          enabled: p?.enabled === true,
          verified: p?.verified === true,
          provider: planProvider(p)
        }))
        .filter(p =>
          p.enabled &&
          p.verified &&
          isOfferable(p.provider) &&
          ALLOWED_NETWORKS.has(p.network) &&
          (!network || p.network === network) &&
          Number.isSafeInteger(p.price) &&
          p.price > 0 &&
          /^\d{1,10}$/.test(p.providerPlanId) &&
          !(Number.isFinite(p.cost) && p.cost > 0 && p.price < p.cost)
        )
        ;

      const plans = pickPlanOptions(candidates).map(p => ({
        id: p.id,
        network: p.network,
        name: p.name,
        validity: p.validity,
        type: p.type,
        price: p.price,
        tags: p.tags || [],
        currency: 'NGN'
      }));

      return res.json({ ok: true, plans });

    } catch (error) {
      console.error('[DATA-AIRTIME] Plans error:', error);

      return res.status(
        error.message === 'Unauthorized' ? 401 : 500
      ).json({
        ok: false,
        error: error.message || 'Could not load data plans.'
      });
    }
  });

  // ==========================================================================
  // AUDIT: WALLET PIN SET / CHANGE (moved from the browser so the backend can verify the
  // current PIN with lockout and tell the customer when the PIN changes)
  // ==========================================================================
  app.post('/api/data-airtime/pin', async (req, res) => {
    try {
      const uid = await authenticatedUid(req);
      const newPin = String(req.body?.newPin || '').trim();
      const currentPin = String(req.body?.currentPin || '').trim();

      if (!/^\d{4}$/.test(newPin)) {
        return res.status(400).json({ ok: false, error: 'New PIN must be exactly 4 digits.' });
      }

      const user = (await db.ref(`users/${uid}`).once('value')).val();

      if (!user) return res.status(404).json({ ok: false, error: 'User account was not found.' });

      if (user.banned === true || user.status === 'banned') {
        return res.status(403).json({ ok: false, error: 'Your account is restricted.' });
      }

      const hadPin = !!user.pinHash;

      if (hadPin) {
        if (!/^\d{4}$/.test(currentPin)) {
          return res.status(400).json({ ok: false, error: 'Enter your current PIN to change it.' });
        }

        await verifyWalletPin(db, uid, currentPin);
      }

      await db.ref(`users/${uid}`).update({ pinHash: sha256(newPin), pinFailedAttempts: 0, pinLockedUntil: 0 });
      await db.ref(`walletPinAttempts/${uid}`).remove().catch(() => {});

      await notifyOnce(db, uid, `pinchange_${now()}`, {
        type: 'wallet_security',
        title: hadPin ? 'Wallet PIN changed' : 'Wallet PIN set',
        message: 'If this was not you, change your password and contact support now.'
      });

      return res.json({ ok: true, message: 'Wallet PIN saved.' });
    } catch (error) {
      const status = error.status || (error.message === 'Unauthorized' ? 401 : 500);
      if (status === 500) console.error('[DATA-AIRTIME] PIN route error:', error);
      return res.status(status).json({ ok: false, error: status === 500 ? 'Could not save your PIN.' : error.message });
    }
  });

  // ==========================================================================
  // SUPER ADMIN: PROVIDER WALLET BALANCE
  // ==========================================================================
  app.get('/api/data-airtime/provider/balance', async (req, res) => {
    try {
      if (typeof requireAdmin !== 'function') {
        return res.status(403).json({
          ok: false,
          error: 'You do not have permission for this action.'
        });
      }

      const actor = await requireAdmin(req);

      if (actor.role !== 'super_admin') {
        throw new Error('Forbidden');
      }

      if (String(req.query.provider || '').toLowerCase() === 'alrahuz') {
        if (!alrahuzReady()) throw new Error('Alrahuz is not configured.');
        const response = await fetch(`${ALRAHUZ_BASE_URL}/api/v1/wallet-balance/`, {
          headers: { Authorization: await alrahuzAuthorization(), Accept: 'application/json' },
          signal: AbortSignal.timeout(15000)
        });
        const body = await response.json().catch(() => ({}));
        const value = Number(body?.balance);
        if (!response.ok || !Number.isFinite(value)) {
          return res.status(502).json({ ok: false, error: 'Could not read the Alrahuz balance.' });
        }
        return res.json({ ok: true, mode: alrahuzMode(), balance: value, currency: body.currency || 'NGN' });
      }

      if (String(req.query.provider || '').toLowerCase() === 'pairgate') {
        const key = String(process.env.PAIRGATE_API_KEY || '').trim();
        if (!key) throw new Error('Pairgate is not configured.');
        const response = await fetch(`${PAIRGATE_BASE_URL}/wallet/balance`, {
          headers: { Authorization: `Bearer ${key}`, 'Cache-Control': 'no-cache', Accept: 'application/json' },
          signal: AbortSignal.timeout(15000)
        });
        const body = await response.json().catch(() => ({}));
        const value = Number(body?.data?.balance);
        if (!response.ok || body?.status !== 'success' || !Number.isFinite(value)) {
          return res.status(502).json({ ok: false, error: 'Could not read the Pairgate balance.' });
        }
        return res.json({ ok: true, mode: pairgateMode(), balance: value, currency: body.data.currency || 'NGN' });
      }

      const result = await meleRequest('/user');

      if (!result.response.ok) {
        return res.status(502).json({
          ok: false,
          error: safeError(result.payload, 'Could not read provider balance.')
        });
      }

      const balance =
        result.payload?.data?.balance ??
        result.payload?.user?.wallet_balance;

      return res.json({
        ok: true,
        mode: result.mode,
        balance: Number.isFinite(Number(balance)) ? Number(balance) : null,
        currency: result.payload?.data?.currency || 'NGN'
      });

    } catch (error) {
      const status = error.message === 'Unauthorized'
        ? 401
        : error.message === 'Forbidden'
          ? 403
          : 503;

      return res.status(status).json({
        ok: false,
        error: status === 403
          ? 'You do not have permission for this action.'
          : (error.message || 'Provider balance is unavailable.')
      });
    }
  });

  // ==========================================================================
  // SUPER ADMIN: DATA & AIRTIME ANALYTICS
  // GET /api/data-airtime/admin/analytics?mode=all|test|live
  // ==========================================================================
  app.get('/api/data-airtime/admin/analytics', async (req, res) => {
    try {
      if (typeof requireAdmin !== 'function') {
        return res.status(403).json({
          ok: false,
          error: 'Admin authorization is unavailable.'
        });
      }

      const actor = await requireAdmin(req);

      // Explicit role check: only the Super Admin can access financial analytics.
      if (actor.role !== 'super_admin') {
        return res.status(403).json({
          ok: false,
          error: 'Super Admin access required.'
        });
      }

      const requestedMode = String(req.query.mode || 'all').toLowerCase();

      if (!['all', 'test', 'live'].includes(requestedMode)) {
        return res.status(400).json({
          ok: false,
          error: 'Invalid mode filter.'
        });
      }

      const usersSnap = await db.ref('dataAirtimeOrders').once('value');
      const usersOrders = usersSnap.val() || {};

      const summary = {
        totalOrders: 0,
        completedOrders: 0,
        pendingOrders: 0,
        failedOrders: 0,
        refundedOrders: 0,
        totalSales: 0,
        providerCosts: 0,
        knownProfit: 0,
        unknownCostOrders: 0,
        dataOrders: 0,
        airtimeOrders: 0
      };

      const networks = {};
      const providers = {};
      const transactions = [];

      for (const [uid, orders] of Object.entries(usersOrders)) {
        if (!orders || typeof orders !== 'object') continue;

        for (const [orderId, order] of Object.entries(orders)) {
          if (!order || typeof order !== 'object') continue;

          const mode = String(order.mode || 'unknown').toLowerCase();

          if (requestedMode !== 'all' && mode !== requestedMode) {
            continue;
          }

          summary.totalOrders++;

          const status = String(order.status || 'unknown').toLowerCase();
          const kind = String(order.kind || 'unknown').toLowerCase();
          const network = String(order.network || 'unknown').toUpperCase();
          const amount = Number(order.customerAmount);
          const cost = Number(order.providerCost);

          const validAmount = Number.isFinite(amount) && amount > 0;
          const validCost = Number.isFinite(cost) && cost > 0;

          if (kind === 'data') summary.dataOrders++;
          if (kind === 'airtime') summary.airtimeOrders++;

          if (!networks[network]) {
            networks[network] = {
              orders: 0,
              completedOrders: 0,
              sales: 0
            };
          }

          networks[network].orders++;

          // Sales per provider. Older orders have no provider field and came from MELE.
          const providerName = String(order.provider || 'MELE').replace(/_(DATA|AIRTIME)$/, '').toUpperCase() || 'MELE';
          if (!providers[providerName]) {
            providers[providerName] = { orders: 0, completedOrders: 0, pendingOrders: 0, refundedOrders: 0, sales: 0, cost: 0, profit: 0 };
          }
          const pv = providers[providerName];
          pv.orders++;
          if (status === 'pending' || status === 'creating' || status === 'processing') pv.pendingOrders++;
          if (status === 'refunded') pv.refundedOrders++;
          if (status === 'completed') {
            pv.completedOrders++;
            if (mode === 'live' && validAmount) {
              pv.sales += amount;
              if (validCost) { pv.cost += cost; pv.profit += amount - cost; }
            }
          }

          if (status === 'completed') {
            summary.completedOrders++;
            networks[network].completedOrders++;

            // Only completed LIVE transactions count as real sales.
            if (mode === 'live' && validAmount) {
              summary.totalSales += amount;
              networks[network].sales += amount;

              if (validCost) {
                summary.providerCosts += cost;
                summary.knownProfit += amount - cost;
              } else {
                summary.unknownCostOrders++;
              }
            }

          } else if (
            status === 'pending' ||
            status === 'creating' ||
            status === 'processing'
          ) {
            summary.pendingOrders++;

          } else if (status === 'failed') {
            summary.failedOrders++;

          } else if (status === 'refunded') {
            summary.refundedOrders++;
          }

          transactions.push({
            id: String(order.id || orderId),
            uid: String(order.uid || uid),
            kind,
            network,
            provider: providerName,
            phone: String(order.phone || ''),
            description: String(order.description || ''),
            amount: validAmount ? amount : null,
            providerCost: validCost ? cost : null,
            profit:
              status === 'completed' &&
              mode === 'live' &&
              validAmount &&
              validCost
                ? amount - cost
                : null,
            mode,
            status,
            providerReference: String(order.providerReference || ''),
            createdAt: Number(order.createdAt || 0),
            updatedAt: Number(order.updatedAt || 0)
          });
        }
      }

      transactions.sort((a, b) => b.createdAt - a.createdAt);

      return res.json({
        ok: true,
        mode: requestedMode,
        // AUDIT FIX: admin.js reads this flag; this route is Super Admin only, so profit may be shown.
        canSeeProfit: true,
        summary,
        networks,
        providers,
        transactions
      });

    } catch (error) {
      console.error('[DATA-AIRTIME] Admin analytics error:', error);

      const status = error.message === 'Unauthorized'
        ? 401
        : error.message === 'Forbidden'
          ? 403
          : 500;

      return res.status(status).json({
        ok: false,
        error: status === 403
          ? 'Super Admin access required.'
          : (error.message || 'Could not load Data & Airtime analytics.')
      });
    }
  });

  // ==========================================================================
  // CUSTOMER PURCHASE ROUTES
  // ==========================================================================
  registerPurchaseRoute({ app, db, authenticatedUid, kind: 'data' });
  registerPurchaseRoute({ app, db, authenticatedUid, kind: 'airtime' });

  // ==========================================================================
  // CUSTOMER: LAST 20 PURCHASES
  // ==========================================================================
  app.get('/api/data-airtime/transactions', async (req, res) => {
    try {
      const uid = await authenticatedUid(req);

      const snap = await db.ref(`dataAirtimeOrders/${uid}`)
        .orderByChild('createdAt')
        .limitToLast(20)
        .once('value');

      const orders = [];

      snap.forEach(child => {
        const o = child.val();
        if (o && o.id) orders.push(publicOrder(o));
      });

      orders.sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0));

      return res.json({ ok: true, orders });

    } catch (error) {
      return res.status(
        error.message === 'Unauthorized' ? 401 : 500
      ).json({
        ok: false,
        error: error.message || 'Could not load transactions.'
      });
    }
  });

  // ==========================================================================
  // SUPER ADMIN: ORDERS THAT NEED ATTENTION, AND SETTLING THEM BY HAND
  // ==========================================================================
  const superActor = async (req, res) => {
    if (typeof requireAdmin !== 'function') {
      res.status(403).json({ ok: false, error: 'Admin authorization is unavailable.' });
      return null;
    }
    const actor = await requireAdmin(req);
    if (actor.role !== 'super_admin') {
      res.status(403).json({ ok: false, error: 'Super Admin access required.' });
      return null;
    }
    return actor;
  };

  app.get('/api/data-airtime/admin/attention', async (req, res) => {
    try {
      const actor = await superActor(req, res);
      if (!actor) return;

      const minutes = Math.max(1, Math.min(1440, Number(req.query.minutes) || 5));
      const cutoff = now() - minutes * 60000;
      const snap = await db.ref('dataAirtimeOrders').once('value');
      const items = [];

      snap.forEach(userSnap => {
        userSnap.forEach(child => {
          const o = child.val();
          if (!o?.id || !OPEN_STATUSES.includes(o.status) || Number(o.createdAt || 0) > cutoff) return;
          items.push({
            uid: userSnap.key,
            id: o.id,
            kind: o.kind,
            network: o.network,
            description: o.description,
            phone: o.phone,
            amount: o.customerAmount,
            provider: String(o.provider || 'MELE').replace(/_(DATA|AIRTIME)$/, ''),
            status: o.status,
            mode: o.mode,
            createdAt: o.createdAt,
            providerReference: o.providerReference || '',
            providerMessage: o.providerMessage || ''
          });
        });
      });

      items.sort((a, b) => Number(a.createdAt || 0) - Number(b.createdAt || 0));
      return res.json({ ok: true, count: items.length, items: items.slice(0, 50) });
    } catch (error) {
      return res.status(error.message === 'Unauthorized' ? 401 : 500).json({
        ok: false,
        error: error.message || 'Could not load orders.'
      });
    }
  });

  app.post('/api/data-airtime/admin/orders/resolve', async (req, res) => {
    try {
      const actor = await superActor(req, res);
      if (!actor) return;

      const uid = String(req.body?.uid || '');
      const orderId = String(req.body?.orderId || '');
      const outcome = String(req.body?.outcome || '');

      if (!/^[A-Za-z0-9_-]{6,128}$/.test(uid) || !ORDER_ID_PATTERN.test(orderId) || !['delivered', 'refund'].includes(outcome)) {
        return res.status(400).json({ ok: false, error: 'Invalid request.' });
      }

      const orderRef = db.ref(`dataAirtimeOrders/${uid}/${orderId}`);
      const order = (await orderRef.once('value')).val();

      if (!order) return res.status(404).json({ ok: false, error: 'Order not found.' });
      if (!OPEN_STATUSES.includes(order.status)) {
        return res.status(409).json({ ok: false, error: 'This order is already settled.' });
      }
      if (now() - Number(order.createdAt || 0) < 120000) {
        return res.status(409).json({ ok: false, error: 'Wait 2 minutes before settling a new order.' });
      }

      const by = String(actor.uid || actor.id || actor.email || 'super_admin');
      await db.ref(`dataAirtimeAdminActions/${orderId}`).set({ by, outcome, at: now() });

      if (outcome === 'delivered') {
        await orderRef.update({
          status: 'completed',
          providerMessage: 'Marked delivered by admin after checking the provider.',
          completedAt: now(),
          updatedAt: now()
        });
        await Promise.allSettled([
          db.ref(`users/${uid}/transactions/${orderId}`).update({ status: 'completed', completedAt: now() }),
          db.ref(`walletLedger/${uid}/${orderId}`).update({ status: 'completed' }),
          db.ref(`dataAirtimeIdempotency/${uid}/${order.idempotencyKey}`).update({ state: 'completed' }),
          notifyOnce(db, uid, `${orderId}_done`, orderNote(order, 'done'))
        ]);
        return res.json({ ok: true, status: 'completed' });
      }

      await orderRef.update({
        status: 'failed',
        providerMessage: 'Refunded by admin.',
        updatedAt: now()
      });
      const refunded = await refundOnce(db, uid, orderRef, 'Refunded by admin.');
      if (refunded) await notifyOnce(db, uid, `${orderId}_refund`, orderNote(order, 'refund'));
      await db.ref(`dataAirtimeIdempotency/${uid}/${order.idempotencyKey}`)
        .update({ state: refunded ? 'refunded' : 'failed' }).catch(() => {});
      return res.json({ ok: true, status: refunded ? 'refunded' : 'pending' });
    } catch (error) {
      return res.status(error.message === 'Unauthorized' ? 401 : 500).json({
        ok: false,
        error: error.message || 'Could not settle the order.'
      });
    }
  });

  // ==========================================================================
  // CUSTOMER: CHECK ONE TRANSACTION
  // ==========================================================================
  app.get('/api/data-airtime/transactions/:orderId', async (req, res) => {
    try {
      const uid = await authenticatedUid(req);
      const orderId = String(req.params.orderId || '');

      if (!ORDER_ID_PATTERN.test(orderId)) {
        return res.status(400).json({
          ok: false,
          error: 'That order ID is not valid.'
        });
      }

      const orderRef = db.ref(`dataAirtimeOrders/${uid}/${orderId}`);
      const order = (await orderRef.once('value')).val();

      if (!order) {
        return res.status(404).json({
          ok: false,
          error: 'Transaction not found.'
        });
      }

      await settleOrderWithProvider(db, uid, order, orderRef);

      return res.json({
        ok: true,
        order: publicOrder(order)
      });

    } catch (error) {
      return res.status(
        error.message === 'Unauthorized' ? 401 : 500
      ).json({
        ok: false,
        error: error.message || 'Could not check transaction.'
      });
    }
  });
}
