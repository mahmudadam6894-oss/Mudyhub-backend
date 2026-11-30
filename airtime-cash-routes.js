// ============================================================================
// airtime-cash-routes.js  (USER side of Airtime to Cash)
//
// Matches the admin review routes in admin-v1-routes.js exactly:
//   - settings:   serviceCatalog/airtimeToCash   (set by /api/admin/airtime-cash/settings)
//   - requests:   airtimeCashRequests/{acr_<32 hex>}   (flat, NOT per-user)
//   - statuses:   pending -> processing -> credited | rejected | cancelled
//   - credit:     done ONLY by the admin approve route (creditOnce + ledger + notification)
// Admin routes are intentionally NOT here any more, so there is one source of truth.
// ============================================================================

import crypto from 'crypto';
import { sendPush } from './push.js';

const NETWORKS = ['MTN', 'AIRTEL', 'GLO', '9MOBILE'];
const now = () => Date.now();
const fail = (status, message) => Object.assign(new Error(message), { status });
const clean = (v, max = 120) => String(v ?? '').trim().slice(0, max);
const int = (v, fallback, min, max) => {
  const n = Number(v);
  return Number.isFinite(n) && n >= min && n <= max ? Math.floor(n) : fallback;
};
const naira = n => `₦${Number(n).toLocaleString('en-NG')}`;

async function readSettings(db) {
  const r = (await db.ref('serviceCatalog/airtimeToCash').once('value')).val() || {};
  const networks = {};
  for (const net of NETWORKS) {
    const n = (r.networks && r.networks[net]) || {};
    const number = String(n.number || '').replace(/\s+/g, '');
    const ok = /^0\d{10}$/.test(number);
    networks[net] = { enabled: n.enabled === true && ok, number: ok ? number : '' };
  }
  return {
    enabled: r.enabled === true,
    payoutPercent: int(r.payoutPercent, 80, 1, 100),
    minAmount: int(r.minAmount, 500, 50, 1000000),
    maxAmount: int(r.maxAmount, 20000, 50, 1000000),
    dailyLimit: int(r.dailyLimit, 50000, 50, 10000000),
    maxPending: int(r.maxPending, 3, 1, 20),
    networks
  };
}

function publicRequest(r) {
  return {
    id: r.id,
    network: r.network,
    amount: r.amount,
    payout: r.creditedAmount ?? r.expectedPayout ?? 0,
    expectedPayout: r.expectedPayout ?? 0,
    payoutPercent: r.payoutPercent,
    senderPhone: r.senderPhone,
    receivingNumber: r.receivingNumber || '',
    reference: r.reference || '',
    status: r.status,
    rejectReason: r.rejectReason || '',
    reviewNote: r.reviewNote || '',
    receivedAmount: r.receivedAmount ?? null,
    creditedAmount: r.creditedAmount ?? null,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt
  };
}

function sendError(res, error, fallback) {
  const status = Number(error?.status) || (
    error?.message === 'Unauthorized' ? 401 :
    error?.message === 'Forbidden' ? 403 : 500
  );
  if (status >= 500) console.error('[AIRTIME-CASH]', error?.message || error);
  return res.status(status).json({ ok: false, error: error?.message || fallback || 'The request could not be processed.' });
}

async function userRequests(db, uid) {
  const snap = await db.ref('airtimeCashRequests').orderByChild('uid').equalTo(uid).once('value');
  return Object.values(snap.val() || {}).filter(r => r && r.id && r.uid === uid);
}

export function registerAirtimeCash({ app, db, authenticatedUid }) {
  if (!app || !db || typeof authenticatedUid !== 'function') {
    throw new Error('Airtime Cash route dependencies are missing.');
  }

  // ---- Settings the page needs (receiver numbers only for enabled networks) ----
  app.get('/api/airtime-cash/config', async (req, res) => {
    try {
      await authenticatedUid(req);
      const s = await readSettings(db);
      const networks = NETWORKS
        .filter(n => s.networks[n].enabled)
        .map(n => ({ network: n, number: s.networks[n].number }));
      return res.json({
        ok: true,
        enabled: s.enabled && networks.length > 0,
        minAmount: s.minAmount, maxAmount: s.maxAmount,
        payoutPercent: s.payoutPercent, dailyLimit: s.dailyLimit, maxPending: s.maxPending,
        networks
      });
    } catch (e) { return sendError(res, e, 'Could not load Airtime to Cash settings.'); }
  });

  // ---- Submit a request (no wallet credit here; admin credits after checking the line) ----
  app.post('/api/airtime-cash/request', async (req, res) => {
    let idemRef, ownsClaim = false;
    try {
      const uid = await authenticatedUid(req);
      const user = (await db.ref(`users/${uid}`).once('value')).val();
      if (!user || user.banned === true || user.status === 'banned') {
        throw fail(403, 'Your account is not permitted to use Airtime to Cash.');
      }

      const b = req.body || {};
      const network = clean(b.network, 20).toUpperCase();
      const senderPhone = clean(b.senderPhone, 20).replace(/\s+/g, '');
      const amount = Number(b.amount);
      const reference = clean(b.reference, 80);
      const key = clean(b.idempotencyKey, 100);

      if (!NETWORKS.includes(network)) throw fail(400, 'Select a supported network.');
      if (!/^0\d{10}$/.test(senderPhone)) throw fail(400, 'Enter a valid 11-digit Nigerian sender phone number.');
      if (!Number.isSafeInteger(amount) || amount <= 0) throw fail(400, 'Enter a valid airtime amount.');
      if (!/^[A-Za-z0-9_-]{8,100}$/.test(key)) throw fail(400, 'A valid request key is required.');

      const s = await readSettings(db);
      const net = s.networks[network];
      if (!s.enabled || !net.enabled) throw fail(503, 'Airtime to Cash is not available for this network right now.');
      if (amount < s.minAmount || amount > s.maxAmount) {
        throw fail(400, `Amount must be between ${naira(s.minAmount)} and ${naira(s.maxAmount)}.`);
      }

      // Idempotency: the same tap twice returns the same request.
      idemRef = db.ref(`airtimeCashIdempotency/${uid}/${key}`);
      let created = false;
      const claim = await idemRef.transaction(cur => {
        created = false;
        if (cur) return;
        created = true;
        return { state: 'claimed', createdAt: now() };
      });
      if (!claim.committed || !created) {
        const ex = claim.snapshot.val() || {};
        if (ex.requestId) {
          const old = (await db.ref(`airtimeCashRequests/${ex.requestId}`).once('value')).val();
          if (old && old.uid === uid) {
            return res.json({ ok: true, duplicate: true, request: publicRequest(old),
              message: 'This request was already submitted. Here is its current status.' });
          }
        }
        throw fail(409, 'A similar request is already being processed. Please check My Requests.');
      }
      ownsClaim = true;

      // Limits: waiting requests and 24h total.
      const mine = await userRequests(db, uid);
      const waiting = mine.filter(r => r.status === 'pending' || r.status === 'processing').length;
      if (waiting >= s.maxPending) {
        throw fail(429, `You already have ${waiting} request(s) waiting. Please wait for them to be reviewed.`);
      }
      const since = now() - 24 * 60 * 60 * 1000;
      const todayTotal = mine
        .filter(r => Number(r.createdAt) >= since && ['pending', 'processing', 'credited'].includes(r.status))
        .reduce((t, r) => t + Number(r.amount || 0), 0);
      if (todayTotal + amount > s.dailyLimit) {
        throw fail(400, `This would pass your daily limit of ${naira(s.dailyLimit)}.`);
      }

      const id = `acr_${crypto.randomBytes(16).toString('hex')}`;
      const expectedPayout = Math.floor(amount * s.payoutPercent / 100);
      const t = now();
      const request = {
        id, uid, network, senderPhone, amount,
        payoutPercent: s.payoutPercent,
        expectedPayout,
        fee: amount - expectedPayout,
        receivingNumber: net.number,
        reference: reference || null,
        status: 'pending',
        createdAt: t, updatedAt: t
      };
      await db.ref(`airtimeCashRequests/${id}`).set(request);
      await idemRef.update({ state: 'submitted', requestId: id, updatedAt: now() });
      ownsClaim = false;

      // Confirmation notification (drives the on-screen popup).
      await db.ref(`notifications/${uid}/airtimecash_submitted_${id}`).set({
        type: 'airtime_to_cash', read: false, createdAt: now(),
        message: `Your Airtime to Cash request for ${naira(amount)} ${network} was submitted. You will be paid after the airtime is verified.`
      }).catch(() => {});

      sendPush(uid, 'Request submitted', `Your Airtime to Cash request for ${naira(amount)} ${network} is awaiting verification.`, '/airtime');

      return res.status(201).json({
        ok: true, request: publicRequest(request),
        message: 'Your request was submitted. Your wallet will be credited after the airtime is verified.'
      });
    } catch (e) {
      if (ownsClaim && idemRef) { try { await idemRef.remove(); } catch (_) {} }
      return sendError(res, e, 'Could not submit your Airtime to Cash request.');
    }
  });

  // ---- My requests ----
  app.get('/api/airtime-cash/requests', async (req, res) => {
    try {
      const uid = await authenticatedUid(req);
      const list = (await userRequests(db, uid))
        .sort((a, c) => Number(c.createdAt) - Number(a.createdAt))
        .slice(0, 50)
        .map(publicRequest);
      return res.json({ ok: true, requests: list });
    } catch (e) { return sendError(res, e, 'Could not load your Airtime to Cash requests.'); }
  });

  // ---- Cancel (only while still pending) ----
  app.post('/api/airtime-cash/cancel', async (req, res) => {
    try {
      const uid = await authenticatedUid(req);
      const id = clean(req.body?.requestId || req.body?.id, 80);
      if (!/^acr_[a-f0-9]{32}$/.test(id)) throw fail(400, 'Invalid request ID.');
      const result = await db.ref(`airtimeCashRequests/${id}`).transaction(cur => {
        if (cur === null) return cur; // first pass has no data yet: Firebase retries with the real value
        if (cur.uid !== uid || cur.status !== 'pending') return;
        return { ...cur, status: 'cancelled', updatedAt: now() };
      });
      if (!result.committed) throw fail(409, 'This request cannot be cancelled. It may already be under review.');
      return res.json({ ok: true, request: publicRequest(result.snapshot.val()), message: 'Your request has been cancelled.' });
    } catch (e) { return sendError(res, e, 'Could not cancel this request.'); }
  });
}

export default registerAirtimeCash;
