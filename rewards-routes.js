// MudyHub V1 — server-authoritative daily and referral rewards.
// Register with: registerRewards({ app, admin, db, authenticatedUid });
// Server-authoritative rewards. Browsers can no longer write wallet balances or claim records.
// Note: daily and referral bonuses are credited to wallet balances without a funding source. Keep DAILY_BONUS
// and REFERRAL_BONUS small and cap the total per day before you rely on them.
//
// REFERRALS (v3): the server finds the referrer's friends itself (users whose referredBy is the referrer),
// counts only friends whose email is verified, and creates the pendingReferrals records. A claim only ever pays
// friends the server has just re-checked, so a record written by a browser can never be paid on its own.
// The bonus is read from platformSettings/referralBonus (the admin panel setting), never from a record.
// Needs a database index:  "users": { ".indexOn": ["referredBy"] }
export default function registerRewards({ app, admin, db, authenticatedUid }) {
  const DAILY_BONUS = 2;
  const DEFAULT_REFERRAL_BONUS = 50;
  const MAX_REFERRAL_BONUS = 1000;    // safety ceiling in case the admin setting is mistyped
  const COOLDOWN = 24 * 60 * 60 * 1000;
  const MAX_FRIENDS = 300;            // most friends looked at in one sync
  const SYNC_GAP_MS = 15 * 1000;      // the Rewards page may call sync often; do the work at most this often per user
  const ID_RE = /^[A-Za-z0-9_-]{1,120}$/;
  const lastSync = new Map();         // uid -> { at, result }
  const fail = (status, message) => Object.assign(new Error(message), { status });
  const sendError = (res, e) => {
    const status = e.status || (e.message === 'Unauthorized' ? 401 : 500);
    if (status === 500) console.error('Rewards route error:', e);
    return res.status(status).json({ error: status === 500 ? 'Something went wrong. Please try again.' : e.message });
  };
  async function referralBonus() {
    const raw = (await db.ref('platformSettings/referralBonus').once('value')).val();
    if (raw === null || raw === undefined || raw === '') return DEFAULT_REFERRAL_BONUS;   // no setting saved yet
    const v = Number(raw);
    if (!Number.isFinite(v) || v < 0 || v > MAX_REFERRAL_BONUS) return DEFAULT_REFERRAL_BONUS;
    return Math.round(v * 100) / 100;
  }
  async function verifiedUser(req) {
    const uid = await authenticatedUid(req);
    const authUser = await admin.auth().getUser(uid);
    if (!authUser.emailVerified) throw fail(403, 'Verify your email address before claiming rewards.');
    const snap = await db.ref(`users/${uid}`).once('value');
    if (!snap.exists()) throw fail(404, 'User account not found.');
    const user = snap.val();
    if (user.banned === true || user.status === 'banned' || user.walletFrozen === true) throw fail(403, 'Your account or wallet is restricted.');
    return { uid, user };
  }

  // Finds everyone who signed up with this user's referral and makes sure each real, email-verified friend has
  // exactly one pending record. Safe to run any number of times: existing and already-paid referrals are skipped.
  // Returns the set of friends that are valid right now; the claim route pays only those.
  async function syncReferrals(uid, { force = false } = {}) {
    const cached = lastSync.get(uid);
    if (!force && cached && Date.now() - cached.at < SYNC_GAP_MS) return cached.result;

    const friendsSnap = await db.ref('users').orderByChild('referredBy').equalTo(uid).once('value');
    const friends = [];
    friendsSnap.forEach(child => {
      const u = child.val();
      if (u && child.key !== uid && ID_RE.test(child.key) && friends.length < MAX_FRIENDS) friends.push({ uid: child.key, user: u });
    });

    const result = { total: friends.length, created: 0, unverified: 0, valid: new Set() };
    const bonus = await referralBonus();
    if (friends.length) {
      const paid = (await db.ref(`users/${uid}/serverRewardClaims/referrals`).once('value')).val() || {};
      const verified = new Set();
      for (let i = 0; i < friends.length; i += 100) {
        const batch = friends.slice(i, i + 100).map(f => ({ uid: f.uid }));
        const found = await admin.auth().getUsers(batch);
        for (const a of found.users) if (a.emailVerified) verified.add(a.uid);
      }
      const now = Date.now();
      for (const f of friends) {
        if (f.user.banned === true || f.user.status === 'banned') continue;
        if (!verified.has(f.uid)) { if (!paid[f.uid]) result.unverified++; continue; }  // counts once they verify their email
        result.valid.add(f.uid);
        if (paid[f.uid]) continue;                                   // already paid out
        // A friend belongs to the first referrer who queued them, so changing referredBy later cannot earn twice.
        const owner = await db.ref(`referralOwners/${f.uid}`).transaction(cur => cur ? undefined : uid);
        if (!owner.committed && owner.snapshot.val() !== uid) { result.valid.delete(f.uid); continue; }
        const joined = Date.parse(f.user.joinedAt || '') || now;
        const tx = await db.ref(`pendingReferrals/${uid}/${f.uid}`).transaction(cur => cur ? undefined : {
          newUserId: f.uid,
          newUsername: String(f.user.username || '').slice(0, 30),
          bonus,
          createdAt: joined,
          claimed: false,
          source: 'server'
        });
        if (tx.committed) {
          result.created++;
          try {
            await db.ref(`notifications/${uid}/refjoin_${f.uid}`).set({ type: 'referral_pending', amount: bonus, message: `${f.user.username ? '@' + f.user.username : 'A friend'} joined with your link. Your ₦${bonus} reward is ready to claim.`, createdAt: now, read: false });
          } catch (_) { /* the notification is a courtesy */ }
        }
      }
      // Remove unclaimed records that do not belong to a real, verified friend (for example, ones a browser wrote itself).
      const existing = (await db.ref(`pendingReferrals/${uid}`).once('value')).val() || {};
      for (const [id, rec] of Object.entries(existing)) {
        if (rec && rec.claimed !== true && !result.valid.has(id)) await db.ref(`pendingReferrals/${uid}/${id}`).remove();
      }
    } else {
      const existing = (await db.ref(`pendingReferrals/${uid}`).once('value')).val() || {};
      for (const [id, rec] of Object.entries(existing)) {
        if (rec && rec.claimed !== true) await db.ref(`pendingReferrals/${uid}/${id}`).remove();
      }
    }
    lastSync.set(uid, { at: Date.now(), result });
    return result;
  }

  app.post('/api/rewards/daily/claim', async (req, res) => {
    try {
      const { uid } = await verifiedUser(req);
      const now = Date.now();
      let already = false, nextClaimAt = 0;
      const result = await db.ref(`users/${uid}`).transaction(user => {
        if (!user) return user;
        const claims = user.serverRewardClaims || {};
        const previous = Number(claims.daily?.claimedAt || 0);
        if (previous && now - previous < COOLDOWN) {
          already = true; nextClaimAt = previous + COOLDOWN; return;
        }
        user.walletBalance = Number(user.walletBalance || 0) + DAILY_BONUS;
        user.lifetimeEarned = Number(user.lifetimeEarned || 0) + DAILY_BONUS;
        claims.daily = { claimedAt: now, amount: DAILY_BONUS };
        user.serverRewardClaims = claims;
        return user;
      });
      if (!result.committed) {
        if (already) return res.status(409).json({ error: 'Daily reward already claimed.', nextClaimAt });
        return res.status(409).json({ error: 'Daily reward could not be claimed. Refresh and try again.' });
      }
      await db.ref(`dailyClaims/${uid}`).set({ lastClaimedTimestamp: now });
      await db.ref(`walletLedger/${uid}/daily_${now}`).set({ type: 'daily_reward', direction: 'credit', amount: DAILY_BONUS, description: 'Daily loyalty reward', status: 'completed', createdAt: now });
      await db.ref(`notifications/${uid}/daily_${now}`).set({ type: 'daily_bonus', amount: DAILY_BONUS, message: `Daily bonus: ₦${DAILY_BONUS.toFixed(2)} credited to your wallet.`, createdAt: now, read: false });
      return res.json({ ok: true, amount: DAILY_BONUS, claimedAt: now, nextClaimAt: now + COOLDOWN, balance: Number(result.snapshot.val()?.walletBalance || 0) });
    } catch (e) { return sendError(res, e); }
  });

  // Called when the Rewards page opens: finds friends who joined with this user's link and queues their bonuses.
  app.post('/api/rewards/referrals/sync', async (req, res) => {
    try {
      const { uid } = await verifiedUser(req);
      const r = await syncReferrals(uid);
      return res.json({ ok: true, friends: r.total, queued: r.created, waitingForEmail: r.unverified, bonus: await referralBonus() });
    } catch (e) { return sendError(res, e); }
  });

  app.post('/api/rewards/referrals/claim', async (req, res) => {
    try {
      const { uid } = await verifiedUser(req);
      const sync = await syncReferrals(uid, { force: true });
      const bonus = await referralBonus();
      if (!(bonus > 0)) throw fail(409, 'Referral rewards are switched off right now.');
      const pendingRef = db.ref(`pendingReferrals/${uid}`);
      const snap = await pendingRef.once('value');
      if (!snap.exists()) throw fail(400, 'There are no pending referral rewards.');
      const pending = snap.val();
      const ids = Object.keys(pending).filter(id => pending[id] && pending[id].claimed !== true && ID_RE.test(id) && sync.valid.has(id));
      if (!ids.length) throw fail(400, 'There are no pending referral rewards.');
      let creditedIds = [];
      const now = Date.now();
      const result = await db.ref(`users/${uid}`).transaction(user => {
        if (!user) return user;
        const claims = user.serverRewardClaims || {};
        const referralClaims = claims.referrals || {};
        const fresh = [];
        for (const id of ids) {
          if (!referralClaims[id]) { referralClaims[id] = now; fresh.push(id); }
        }
        creditedIds = fresh;                  // the updater can re-run; the last run is the one that commits
        if (!fresh.length) return user;       // nothing new: commit without changing the wallet
        const amount = Math.round(fresh.length * bonus * 100) / 100;
        user.walletBalance = Number(user.walletBalance || 0) + amount;
        user.lifetimeEarned = Number(user.lifetimeEarned || 0) + amount;
        claims.referrals = referralClaims;
        user.serverRewardClaims = claims;
        return user;
      });
      if (!result.committed) throw fail(409, 'These referral rewards could not be claimed. Refresh and try again.');
      const creditedCount = creditedIds.length;
      const amount = Math.round(creditedCount * bonus * 100) / 100;
      const updates = {};
      for (const id of ids) {
        updates[`${id}/claimed`] = true; updates[`${id}/claimedAt`] = now;
        if (creditedIds.includes(id)) updates[`${id}/bonus`] = bonus;   // the wallet history shows what was really paid
      }
      await pendingRef.update(updates);   // mark every listed referral as handled, even if it paid nothing this time
      if (creditedCount > 0) {
        // The "Referred" tiles on Rewards and Profile read referrals/{uid}.
        const list = {};
        for (const id of creditedIds) list[id] = { username: String(pending[id].newUsername || ''), joinedAt: Number(pending[id].createdAt || now), claimedAt: now, amount: bonus };
        await db.ref(`referrals/${uid}/list`).update(list);
        await db.ref(`referrals/${uid}/totalCount`).transaction(c => (Number(c) || 0) + creditedCount);
        await db.ref(`walletLedger/${uid}/referrals_${now}`).set({ type: 'referral_reward', direction: 'credit', amount, count: creditedCount, description: `${creditedCount} referral reward(s)`, status: 'completed', createdAt: now });
        await db.ref(`notifications/${uid}/referrals_${now}`).set({ type: 'referral_claimed', amount, message: `You claimed ₦${amount.toFixed(2)} from ${creditedCount} referral(s).`, createdAt: now, read: false });
      }
      return res.json({ ok: true, count: creditedCount, amount, bonus, alreadyClaimed: creditedCount === 0, balance: Number(result.snapshot.val()?.walletBalance || 0) });
    } catch (e) { return sendError(res, e); }
  });
}
