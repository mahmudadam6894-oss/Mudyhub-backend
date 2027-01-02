import { sendPush } from './push.js';
// MudyHub V1 — extra admin routes (ES module).
// Registered from server.js:
// registerAdminV1({ app, admin, db, requireAdmin, writeAudit, adminResponseError });
//
// All privileged actions are authorised by the backend.
// The browser is never trusted to grant admin permissions.
//
// Permission groups:
// super, support, verification, moderation, withdrawals,
// business, tc:moderate

export default function registerAdminV1({
  app,
  admin,
  db,
  requireAdmin,
  writeAudit,
  adminResponseError
}) {
  const val = async path =>
    (await db.ref(path).once('value')).val();

  const clean = (v, max) =>
    String(v == null ? '' : v)
      .replace(/[\u0000-\u001f]/g, ' ')
      .trim()
      .slice(0, max);

  const SAFE_ID = /^[A-Za-z0-9_-]{1,160}$/;

  const route = (path, handler) =>
    app.post(path, async (req, res) => {
      try {
        return res.json({
          ok: true,
          ...(await handler(req, req.body || {}))
        });
      } catch (e) {
        return adminResponseError(res, e);
      }
    });

  const anyOf = async (req, perms) => {
    let lastErr;

    for (const p of perms) {
      try {
        return await requireAdmin(req, p);
      } catch (e) {
        lastErr = e;

        if (e.message === 'Unauthorized') {
          throw e;
        }
      }
    }

    throw lastErr || new Error('Forbidden');
  };

  const requireReason = (reason, min = 8) => {
    const value = clean(reason, 500);

    if (value.length < min) {
      throw new Error(
        `Write a clear reason (at least ${min} characters).`
      );
    }

    return value;
  };

  const safeId = (v, what = 'ID') => {
    const s = clean(v, 160);

    if (!SAFE_ID.test(s)) {
      throw new Error(`Invalid ${what}.`);
    }

    return s;
  };

  // ------------------------------------------------------------
  // SAFE, ONE-TIME WALLET CREDIT
  // Used for rejected KYC application refunds.
  // ------------------------------------------------------------

  async function creditOnce(uid, claimKey, amount) {
    let already = false;

    const r = await db.ref(`users/${uid}`).transaction(user => {
      if (user === null) return user;

      const claims = user.adminRefundClaims || {};

      if (claims[claimKey]) {
        already = true;
        return user;
      }

      user.walletBalance =
        Math.round(
          (Number(user.walletBalance || 0) + amount) * 100
        ) / 100;

      claims[claimKey] = {
        amount,
        at: Date.now()
      };

      user.adminRefundClaims = claims;

      return user;
    });

    if (!r.committed || !r.snapshot.exists()) {
      throw new Error(
        'Refund could not be completed. Check the account and try again.'
      );
    }

    return { already };
  }

  // ------------------------------------------------------------
  // ANNOUNCEMENTS, ACTIVITY, PROFILE, HOME NOTICE, ERRORS — SUPER ADMIN ONLY
  // ------------------------------------------------------------

  route('/api/admin/extra/announce', async (req, b) => {
    const actor = await requireAdmin(req, 'super');
    const title = clean(b.title, 80) || 'MudyHub', message = clean(b.message, 500);
    if (message.length < 5) throw new Error('Write a message of at least 5 characters.');
    const ids = Object.entries((await val('users')) || {})
      .filter(([, u]) => !b.verifiedOnly || u.verified === true || u.kycStatus === 'approved')
      .map(([uid]) => uid);
    for (let i = 0; i < ids.length; i += 100) {
      const group = ids.slice(i, i + 100), patch = {};
      for (const uid of group) patch[`${uid}/${db.ref('notifications').push().key}`] = { type: 'admin_notice', title, message, createdAt: Date.now(), read: false, sentBy: actor.uid };
      await db.ref('notifications').update(patch);
      await Promise.allSettled(group.map(uid => sendPush(uid, title, message, '/notifications.html')));
    }
    await writeAudit(actor, 'announcement', 'users', b.verifiedOnly ? 'verified' : 'all', message, null, { count: ids.length });
    return { count: ids.length };
  });

  route('/api/admin/extra/activity', async req => {
    await requireAdmin(req, 'super');
    const [users, presence] = await Promise.all([val('users'), val('presence')]);

    // Sign-up and last-use times come from Firebase Auth, which records them for every account.
    const accounts = [];
    let token;
    do {
      const page = await admin.auth().listUsers(1000, token);
      accounts.push(...page.users);
      token = page.pageToken;
    } while (token);

    const day = Date.now() - 864e5, week = Date.now() - 7 * 864e5;
    const people = accounts.map(a => {
      const u = users?.[a.uid] || {};
      const m = a.metadata;
      return {
        uid: a.uid,
        name: clean(u.fullName || u.fullname || u.username || a.displayName || 'User', 100),
        username: clean(u.username, 40),
        email: clean(a.email || u.email, 120),
        joined: Date.parse(m.creationTime) || 0,
        seen: Math.max(Number(presence?.[a.uid]?.lastSeen || 0), Date.parse(m.lastRefreshTime) || 0, Date.parse(m.lastSignInTime) || 0)
      };
    });
    const pick = (field, since) => people.filter(p => p[field] >= since).sort((a, b) => b[field] - a[field]);
    return { activeDay: pick('seen', day), activeWeek: pick('seen', week), newDay: pick('joined', day), newWeek: pick('joined', week) };
  });

  route('/api/admin/extra/user', async (req, b) => {
    await requireAdmin(req, 'super');
    const uid = clean(b.uid, 128);
    if (!/^[\w-]+$/.test(uid)) throw new Error('Invalid user ID.');
    const [tickets, warnings, withdrawals] = await Promise.all([val('supportTickets').then(x => x || {}), val(`userWarnings/${uid}`).then(x => x || {}), val('withdrawalRequests').then(x => x || {})]);
    const mine = all => Object.values(all).filter(x => x && (x.uid === uid || x.userId === uid));
    return { tickets: mine(tickets), warnings: Object.values(warnings), withdrawals: mine(withdrawals) };
  });

  route('/api/admin/extra/notice', async (req, b) => {
    const actor = await requireAdmin(req, 'super');
    const message = clean(b.message, 200);
    await db.ref('platformSettings/homeNotice').set(message ? { message, at: Date.now() } : null);
    await writeAudit(actor, 'home_notice', 'platform', 'homeNotice', message, null, {});
    return {};
  });

  route('/api/admin/extra/errors', async req => {
    await requireAdmin(req, 'super');
    return {
    items: Object.values((await db.ref('errorLog').limitToLast(50).once('value')).val() || {}).reverse()
    };
  });

  // ------------------------------------------------------------
  // PERMANENT ACCOUNT DELETION — SUPER ADMIN ONLY
  // /api/admin/user/delete-preview changes nothing; /api/admin/user/delete needs confirm "DELETE".
  // Permanent: only a small audit entry stays. Its own block keeps its helpers separate.
  // ------------------------------------------------------------
  {
  const SAFE_ID = /^[A-Za-z0-9_-]{6,160}$/;

  // Areas stored as <area>/<uid>.
  const KEYED = [
    'users', 'publicProfiles', 'notifications', 'walletLedger', 'walletTopups', 'topupIntents', 'pendingPayouts',
    'dailyClaims', 'referrals', 'pendingReferrals', 'payoutAccounts', 'payoutAccountHistory',
    'dataAirtimeOrders', 'dataAirtimeIdempotency', 'walletPinAttempts', 'pinAttempts', 'withdrawalIdem',
    'airtimeCashIdempotency', 'blocks', 'userApplications', 'userWarnings', 'userChats', 'presence',
    'trueConnectionProfiles', 'trueConnectionEligibility', 'trueConnectionRecommendations', 'trueConnectionLive',
    'trueConnectionPasses', 'trueConnectionMoods', 'trueConnectionMatchRateLimit', 'trueConnectionImageRate',
    'tcDiscoverViews', 'tcDiscoverShown', 'companies', 'verificationApplications', 'campusVerifications',
    'aiUsage', 'quizAttempts', 'dailyQuizAttempts', 'siwesReports', 'siwesOrders', 'siwesPayments',
    'jobApplications'
  ];

  // Records stored in a shared list, with a field that holds the owner's ID.
  const BY_FIELD = [
    ['withdrawalRequests', 'uid'], ['airtimeCashRequests', 'uid'], ['supportTickets', 'uid'],
    ['taskSubmissions', 'uid'], ['submissions', 'userId'], ['orders', 'buyerId'], ['jobs', 'posterId'],
    ['posts', 'userId'], ['statuses', 'userId'], ['reviews', 'reviewerId'], ['reviews', 'revieweeId'],
    ['trueConnectionRequests', 'fromUid'], ['trueConnectionRequests', 'toUid'],
    ['trueConnections', 'userA'], ['trueConnections', 'userB']
  ];

  const val = async path => (await db.ref(path).once('value')).val();
  const countOf = v => (v && typeof v === 'object') ? Object.keys(v).length : (v === null || v === undefined ? 0 : 1);

  // A multi-path update fails if one path is inside another, so keep only the outer paths.
  const prune = paths => {
    const sorted = [...new Set(paths)].sort((a, b) => a.length - b.length);
    const kept = [];
    for (const p of sorted) if (!kept.some(k => p === k || p.startsWith(k + '/'))) kept.push(p);
    return kept;
  };

  async function collect(uid) {
    const paths = [];
    const counts = {};
    const add = (area, path, n = 1) => { paths.push(path); counts[area] = (counts[area] || 0) + n; };

    const user = await val(`users/${uid}`);

    for (const node of KEYED) {
      const snap = await db.ref(`${node}/${uid}`).once('value');
      if (snap.exists()) add(node, `${node}/${uid}`, countOf(snap.val()));
    }

    for (const [node, field] of BY_FIELD) {
      const snap = await db.ref(node).orderByChild(field).equalTo(uid).once('value');
      snap.forEach(child => {
        const v = child.val() || {};
        add(node, `${node}/${child.key}`);
        if (node === 'posts') {
          add('post comments', `comments/${child.key}`, 0);
          for (const key of Array.isArray(v.mediaKeys) ? v.mediaKeys : []) add('post media', `postMedia/${key}`);
        }
        if (node === 'statuses') add('status media', `statusMedia/${child.key}`, 0);
      });
    }

    // Comments, likes and status views this person left on other people's content.
    const comments = await db.ref('comments').once('value');
    comments.forEach(post => {
      post.forEach(c => { if ((c.val() || {}).userId === uid) add('comments written', `comments/${post.key}/${c.key}`); });
    });
    const posts = await db.ref('posts').once('value');
    posts.forEach(p => { if (p.child(`likes/${uid}`).exists()) add('likes given', `posts/${p.key}/likes/${uid}`); });
    const statuses = await db.ref('statuses').once('value');
    statuses.forEach(s => {
      if (s.child(`likes/${uid}`).exists()) add('likes given', `statuses/${s.key}/likes/${uid}`);
      if (s.child(`views/${uid}`).exists()) add('status views', `statuses/${s.key}/views/${uid}`);
    });

    // Other people's block lists that mention this account.
    const blocks = await db.ref('blocks').once('value');
    blocks.forEach(b => { if (b.key !== uid && b.child(uid).exists()) add('blocks', `blocks/${b.key}/${uid}`); });

    // Follow links on the other side.
    for (const other of Object.keys(user?.following || {})) add('follows', `users/${other}/followers/${uid}`);
    for (const other of Object.keys(user?.followers || {})) add('follows', `users/${other}/following/${uid}`);

    // Chats. A one-to-one chat is removed completely; in group chats only this person's own messages go.
    const chats = Object.keys((await val(`userChats/${uid}`)) || {});
    for (const chatId of chats) {
      const parts = chatId.split('_');
      const isDirect = parts.length === 2 && parts.includes(uid);
      if (isDirect) {
        add('direct chats', `messages/${chatId}`);
        add('direct chats', `chatMeta/${chatId}`, 0);
        add('direct chats', `typing/${chatId}`, 0);
        const other = parts.find(x => x !== uid);
        if (other) add('direct chats', `userChats/${other}/${chatId}`, 0);
      } else {
        const msgs = await db.ref(`messages/${chatId}`).orderByChild('senderId').equalTo(uid).once('value');
        msgs.forEach(m => { add('group messages', `messages/${chatId}/${m.key}`); });
        add('group chats', `typing/${chatId}/${uid}`, 0);
        if ((await db.ref(`groups/${chatId}/members/${uid}`).once('value')).exists()) add('group chats', `groups/${chatId}/members/${uid}`);
      }
    }

    // Public username entry.
    for (const name of new Set([user?.username, String(user?.username || '').toLowerCase()].filter(Boolean))) {
      const entry = await val(`usernameIndex/${name}`);
      if (entry === uid || (entry && entry.uid === uid)) add('username', `usernameIndex/${name}`);
    }

    return { user, paths: prune(paths), counts };
  }

  async function check(actor, uid) {
    if (!SAFE_ID.test(uid)) throw new Error('Invalid user ID.');
    if (uid === actor.uid) throw new Error('You cannot delete your own account.');

    const [isAdmin, isRole] = await Promise.all([val(`admins/${uid}`), val(`adminRoles/${uid}`)]);
    if (isAdmin || isRole) throw new Error('This account is an admin. Remove its admin access first.');

    const user = await val(`users/${uid}`);
    if (!user) throw new Error('User not found.');
    return user;
  }

  // Money or orders that are not finished must be settled first.
  async function blockers(uid) {
    const found = [];
    const orders = (await val(`dataAirtimeOrders/${uid}`)) || {};
    const open = Object.values(orders).filter(o => ['pending', 'creating', 'processing'].includes(o?.status)).length;
    if (open) found.push(`${open} data or airtime order(s) are still pending. Settle them first.`);

    const wd = await db.ref('withdrawalRequests').orderByChild('uid').equalTo(uid).once('value');
    let pendingWd = 0;
    wd.forEach(w => { if (['pending', 'processing', 'approved'].includes(String((w.val() || {}).status || '').toLowerCase())) pendingWd++; });
    if (pendingWd) found.push(`${pendingWd} withdrawal request(s) are not finished. Finish or reject them first.`);
    return found;
  }

  app.post('/api/admin/user/delete-preview', async (req, res) => {
    try {
      const actor = await requireAdmin(req, 'super');
      const uid = String(req.body?.uid || '').trim();
      const user = await check(actor, uid);
      const { counts, paths } = await collect(uid);
      return res.json({
        ok: true,
        uid,
        name: user.fullName || user.fullname || user.username || '',
        balance: Number(user.walletBalance || 0),
        counts,
        totalPaths: paths.length,
        blockers: await blockers(uid)
      });
    } catch (e) {
      return adminResponseError(res, e);
    }
  });

  app.post('/api/admin/user/delete', async (req, res) => {
    try {
      const actor = await requireAdmin(req, 'super');
      const uid = String(req.body?.uid || '').trim();
      const reason = String(req.body?.reason || '').trim().slice(0, 500);
      if (reason.length < 8) throw new Error('Write a clear reason (at least 8 characters).');
      if (req.body?.confirm !== 'DELETE') throw new Error('Type DELETE to confirm.');

      const user = await check(actor, uid);
      const stop = await blockers(uid);
      if (stop.length) throw new Error(stop.join(' '));

      const balance = Number(user.walletBalance || 0);
      if (balance > 0 && req.body?.acknowledgeBalance !== true) {
        throw new Error(`This user still has ₦${balance.toLocaleString()} in the wallet. Confirm that the money will be lost.`);
      }

      // Stop the account first, so the app cannot write new records while we delete.
      try {
        await admin.auth().updateUser(uid, { disabled: true });
        await admin.auth().revokeRefreshTokens(uid);
      } catch (e) {
        if (e.code !== 'auth/user-not-found') throw e;
      }

      const { paths, counts } = await collect(uid);

      // Delete in groups of 400 paths.
      for (let i = 0; i < paths.length; i += 400) {
        const patch = {};
        for (const p of paths.slice(i, i + 400)) patch[p] = null;
        await db.ref().update(patch);
      }

      let authDeleted = true;
      try { await admin.auth().deleteUser(uid); }
      catch (e) { if (e.code !== 'auth/user-not-found') authDeleted = false; }

      await writeAudit(actor, 'user_deleted', 'user', uid, reason, { balance }, { deleted: true, authDeleted, counts, paths: paths.length });
      return res.json({ ok: true, uid, deletedPaths: paths.length, authDeleted, counts });
    } catch (e) {
      return adminResponseError(res, e);
    }
  });
  }

  // ------------------------------------------------------------
  // USER STATISTICS — SUPER ADMIN ONLY
  // ------------------------------------------------------------

  route('/api/admin/users/stats', async req => {
    await requireAdmin(req, 'super');

    const users = (await val('users')) || {};

    const records = Object.values(users).filter(
      u => u && typeof u === 'object'
    );

    let active = 0;
    let restricted = 0;
    let verified = 0;

    for (const u of records) {
      if (
        u.banned === true ||
        u.status === 'banned' ||
        u.status === 'restricted'
      ) {
        restricted++;
      } else {
        active++;
      }

      if (
        u.verified === true ||
        u.kycStatus === 'approved'
      ) {
        verified++;
      }
    }

    // Money users still hold in their wallets, counted in kobo to avoid rounding drift.
    let kobo = 0;
    let holders = 0;
    for (const u of records) {
      const amount = Math.round(Number(u.walletBalance || 0) * 100);
      if (amount > 0) {
        kobo += amount;
        holders++;
      }
    }

    return {
      totalBalance: kobo / 100,
      balanceHolders: holders,
      totalUsers: records.length,
      activeUsers: active,
      restrictedUsers: restricted,
      verifiedUsers: verified
    };
  });
  
  // ------------------------------------------------------------
  // REGISTERED USER DIRECTORY — SUPER ADMIN ONLY
  // Paginated, safe user information only.
  // ------------------------------------------------------------

  route('/api/admin/users/list', async (req, b) => {
    await requireAdmin(req, 'super');

    const limit = Math.min(
      100,
      Math.max(1, Math.floor(Number(b.limit) || 50))
    );

    const cursor = b.cursor
      ? safeId(b.cursor, 'pagination cursor')
      : null;

    let q = db.ref('users').orderByKey();

    if (cursor) {
      q = q.startAfter(cursor);
    }

    const snap = await q
      .limitToFirst(limit + 1)
      .once('value');

    const entries = Object.entries(snap.val() || {});
    const hasMore = entries.length > limit;
    const page = entries.slice(0, limit);

    const users = page.map(([uid, u]) => ({
      uid,
      fullName: clean(u.fullName || u.fullname || u.name, 100),
      username: clean(u.username, 40),
      email: clean(u.email, 120),
      createdAt: Number(u.createdAt || u.created_at || 0),
      verified:
        u.verified === true ||
        u.kycStatus === 'approved',
      banned:
        u.banned === true ||
        u.status === 'banned',
      walletFrozen: u.walletFrozen === true,
      walletBalance: Number(u.walletBalance || 0)
    }));

    return {
      users,
      nextCursor: hasMore ? page[page.length - 1][0] : null
    };
  });

  // ------------------------------------------------------------
  // USER WALLET HISTORY — SUPER ADMIN ONLY
  // ------------------------------------------------------------

  route('/api/admin/user/wallet-history', async (req, b) => {
    await requireAdmin(req, 'super');

    const uid = safeId(b.uid, 'user ID');

    const snap = await db
      .ref(`walletLedger/${uid}`)
      .orderByChild('createdAt')
      .limitToLast(100)
      .once('value');

    const items = Object.entries(snap.val() || {})
      .map(([id, x]) => ({
        id,
        type: clean(x.type, 60),
        direction: clean(x.direction, 20),
        amount: Number(x.amount || 0),
        description: clean(x.description, 200),
        status: clean(x.status, 40),
        createdAt: Number(x.createdAt || 0)
      }))
      ;

    // Top-ups, shop purchases and referral bonuses are not all written to the ledger.
    const [topups, orders, referrals] = await Promise.all([
      val(`walletTopups/${uid}`),
      db.ref('orders').orderByChild('buyerId').equalTo(uid).once('value').then(s => s.val()),
      val(`pendingReferrals/${uid}`)
    ]);
    const add = (id, type, direction, amount, description, status, createdAt) => items.push({
      id, type, direction, amount: Number(amount || 0), description: clean(description, 200), status: clean(status, 40), createdAt: Number(createdAt || 0)
    });
    const inLedger = new Set(Object.values(snap.val() || {}).filter(x => x.type === 'topup').map(x => x.reference));
    for (const [id, t] of Object.entries(topups || {})) {
      if (t.status === 'completed' && !inLedger.has(id)) add(id, 'topup', 'credit', t.amount, 'Wallet top-up (Paystack)', t.status, t.verifiedAt || t.createdAt);
    }
    for (const [id, o] of Object.entries(orders || {})) add(id, 'purchase', 'debit', o.totalPaid, o.itemTitle || 'Shop purchase', o.status, o.createdAt);
    for (const [id, r] of Object.entries(referrals || {})) {
      if (r && r.claimed === true) add(id, 'referral', 'credit', r.bonus || 50, 'Referral reward', 'completed', r.claimedAt || r.createdAt);
    }

    items.sort((a, b) => b.createdAt - a.createdAt);

    return { items: items.slice(0, 100) };
  });

  // ------------------------------------------------------------
  // ADMIN WALLET ADJUSTMENT — SUPER ADMIN ONLY
  // Positive amount credits; negative amount debits.
  // The user balance is changed transactionally and every change is logged.
  // ------------------------------------------------------------

  route('/api/admin/wallet/adjust', async (req, b) => {
    const actor = await requireAdmin(req, 'super');
    const uid = safeId(b.uid, 'user ID');
    const rawAmount = Number(b.amount);
    const reason = requireReason(b.reason, 10);

    if (uid === actor.uid) {
      throw new Error('You cannot adjust your own wallet.');
    }

    if (
      !Number.isFinite(rawAmount) ||
      rawAmount === 0 ||
      Math.abs(rawAmount) > 1000000
    ) {
      throw new Error(
        'Enter a valid non-zero amount. Maximum adjustment is ₦1,000,000.'
      );
    }

    const amount = Math.round(rawAmount * 100) / 100;

    if (Math.abs(amount - rawAmount) > 0.000001) {
      throw new Error(
        'Wallet adjustments can have no more than 2 decimal places.'
      );
    }

    const userRef = db.ref(`users/${uid}`);
    const beforeSnap = await userRef.once('value');

    if (!beforeSnap.exists()) {
      throw new Error('User not found.');
    }

    const beforeBalance = Number(
      beforeSnap.val()?.walletBalance || 0
    );

    if (
      !Number.isFinite(beforeBalance) ||
      beforeBalance < 0
    ) {
      throw new Error(
        'The user wallet balance is invalid. Review the account before adjusting it.'
      );
    }

    const adjustmentId = db.ref(`walletLedger/${uid}`).push().key;

    if (!adjustmentId) {
      throw new Error(
        'Could not create a wallet adjustment reference.'
      );
    }

    const now = Date.now();

    const ledgerRef = db.ref(
      `walletLedger/${uid}/${adjustmentId}`
    );

    // Create a processing ledger record first.
    await ledgerRef.set({
      type: 'admin_adjustment',
      direction: amount > 0 ? 'credit' : 'debit',
      amount: Math.abs(amount),
      signedAmount: amount,
      reference: adjustmentId,
      description: reason,
      status: 'processing',
      createdAt: now,
      adminUid: actor.uid,
      adminName: clean(actor.name || 'Admin', 100)
    });

    let insufficientBalance = false;

    // Update the user's wallet transactionally.
    const result = await userRef.transaction(user => {
      if (user === null) return user;

      const claims = user.adminWalletAdjustments || {};

      // Prevent the same adjustment reference being applied twice.
      if (claims[adjustmentId]) return user;

      const current = Number(user.walletBalance || 0);

      if (!Number.isFinite(current) || current < 0) {
        return;
      }

      const next = Math.round(
        (current + amount) * 100
      ) / 100;

      if (!Number.isFinite(next) || next < 0) {
        insufficientBalance = true;
        return;
      }

      user.walletBalance = next;

      claims[adjustmentId] = {
        amount,
        reason,
        by: actor.uid,
        at: now
      };

      user.adminWalletAdjustments = claims;

      return user;
    });

    if (!result.committed || !result.snapshot.exists()) {
      await ledgerRef.update({
        status: 'failed',
        failedAt: Date.now(),
        failureReason: insufficientBalance
          ? 'Insufficient wallet balance.'
          : 'Wallet transaction was not committed.'
      });

      throw new Error(
        insufficientBalance
          ? 'Insufficient wallet balance. The debit was not applied.'
          : 'Wallet adjustment was not committed. No balance change was confirmed.'
      );
    }

    const balanceAfter = Number(
      result.snapshot.val()?.walletBalance || 0
    );

    // Mark the ledger record completed.
    await ledgerRef.update({
      status: 'completed',
      completedAt: Date.now(),
      balanceBefore: beforeBalance,
      balanceAfter
    });

    // Record the action in the admin audit log.
    await writeAudit(
      actor,
      'admin_wallet_adjustment',
      'userWallet',
      uid,
      reason,
      {
        balanceBefore: beforeBalance
      },
      {
        amount,
        adjustmentId,
        balanceAfter
      }
    );

    // Notify the affected user.
    await db.ref(
      `notifications/${uid}/wallet_adjust_${adjustmentId}`
    ).set({
      type: 'wallet_adjustment',
      amount,
      message: amount > 0
        ? `An admin adjustment of ₦${amount.toLocaleString()} was credited to your wallet.`
        : `An admin adjustment of ₦${Math.abs(amount).toLocaleString()} was debited from your wallet.`,
      createdAt: Date.now(),
      read: false
    });

    return {
      adjustmentId,
      balance: balanceAfter
    };
  });
        

  // ------------------------------------------------------------
  // ADMIN NOTIFICATION — SUPER ADMIN ONLY
  // ------------------------------------------------------------

  route('/api/admin/user/notify', async (req, b) => {
    const actor = await requireAdmin(req, 'super');

    const uid = safeId(b.uid, 'User ID');
    const message = clean(b.message, 500);

    if (message.length < 5) {
      throw new Error(
        'Write a notification of at least 5 characters.'
      );
    }

    const user = await val(`users/${uid}`);

    if (!user) {
      throw new Error('User not found.');
    }

    const now = Date.now();

    const notification = {
      type: 'admin_notice',
      title: clean(b.title || 'MudyHub Notice', 80),
      message,
      createdAt: now,
      read: false,
      sentBy: actor.uid
    };

    const pushed = await db
      .ref(`notifications/${uid}`)
      .push(notification);

    await writeAudit(
      actor,
      'notify_user',
      'user',
      uid,
      message,
      null,
      { notificationId: pushed.key }
    );

    return {
      notificationId: pushed.key
    };
  });

  // ------------------------------------------------------------
  // OFFICIAL USER WARNING — SUPER ADMIN ONLY
  // ------------------------------------------------------------

  route('/api/admin/user/warn', async (req, b) => {
    const actor = await requireAdmin(req, 'super');

    const uid = safeId(b.uid, 'User ID');
    const reason = requireReason(b.reason, 8);

    const user = await val(`users/${uid}`);

    if (!user) {
      throw new Error('User not found.');
    }

    const now = Date.now();

    const warningRef = db
      .ref(`userWarnings/${uid}`)
      .push();

    const warning = {
      uid,
      reason,
      status: 'active',
      issuedAt: now,
      issuedBy: actor.uid,
      adminName: clean(
        actor.name || 'MudyHub Admin',
        80
      )
    };

    await warningRef.set(warning);

    await db.ref(`notifications/${uid}`).push({
      type: 'admin_warning',
      title: 'Official MudyHub Warning',
      message:
        `MudyHub has issued an official warning to your account. Reason: ${reason}`,
      createdAt: now,
      read: false
    });

    await writeAudit(
      actor,
      'warn_user',
      'user',
      uid,
      reason,
      null,
      { warningId: warningRef.key }
    );

    return {
      warningId: warningRef.key
    };
  });

  // ------------------------------------------------------------
  // USER LOOKUP
  // ------------------------------------------------------------

  route('/api/admin/user/lookup', async (req, b) => {
    const actor = await anyOf(req, [
      'support',
      'verification',
      'withdrawals',
      'trueConnection'
    ]);

    const q = clean(b.query, 120);

    if (q.length < 3) {
      throw new Error(
        'Type at least 3 characters (email, username or user ID).'
      );
    }

    let found = {};

    if (/^[A-Za-z0-9_-]{20,128}$/.test(q)) {
      const u = await val(`users/${q}`);

      if (u) {
        found[q] = u;
      }
    }

    if (!Object.keys(found).length && q.includes('@')) {
      for (const email of new Set([
        q,
        q.toLowerCase()
      ])) {
        const s = await db
          .ref('users')
          .orderByChild('email')
          .equalTo(email)
          .limitToFirst(5)
          .once('value');

        found = {
          ...found,
          ...(s.val() || {})
        };
      }
    }

    if (!Object.keys(found).length) {
      const uname = q.replace(/^@/, '');

      for (const name of new Set([
        uname,
        uname.toLowerCase()
      ])) {
        const s = await db
          .ref('users')
          .orderByChild('username')
          .equalTo(name)
          .limitToFirst(5)
          .once('value');

        found = {
          ...found,
          ...(s.val() || {})
        };
      }
    }

    const seeBalance =
      actor.role === 'super_admin' ||
      actor.permissions?.withdrawals === true;

    const users = Object.entries(found)
      .slice(0, 5)
      .map(([uid, u]) => ({
        uid,
        fullName: u.fullName || u.fullname || '',
        username: u.username || '',
        email: u.email || '',
        phone: u.phone || '',

        avatarUrl:
          typeof u.avatarUrl === 'string' &&
          u.avatarUrl.length < 2000
            ? u.avatarUrl
            : '',

        banned: u.banned === true,
        status: u.status || 'active',

        verified:
          u.verified === true ||
          u.kycStatus === 'approved',

        kycStatus: u.kycStatus || '',
        walletFrozen: u.walletFrozen === true,
        createdAt: u.createdAt || null,

        ...(seeBalance
          ? {
              walletBalance: Number(
                u.walletBalance || 0
              ),
              lifetimeEarned: Number(
                u.lifetimeEarned || 0
              )
            }
          : {})
      }));

    return { users };
  });

  // ------------------------------------------------------------
  // MANUAL USER VERIFICATION
  // ------------------------------------------------------------

  // Returns one account to a brand-new state: removes money, earnings, PIN, verification and activity.
  // Keeps name, username, email, email-verified and join date. Super admin only, logged in the audit log.
  route('/api/admin/user/reset-fresh', async (req, b) => {
    const actor = await requireAdmin(req, 'super');
    const uid = safeId(b.uid, 'user ID');
    const reason = requireReason(b.reason);
    if (b.confirm !== 'RESET') throw new Error('Type RESET to confirm.');

    const u = await val(`users/${uid}`);
    if (!u) throw new Error('User not found.');

    const KEEP = ['fullName', 'fullname', 'username', 'email', 'emailVerified', 'joinedAt', 'createdAt'];
    const patch = {};
    const removed = [];
    for (const k of Object.keys(u)) {
      if (!KEEP.includes(k)) { patch[k] = null; removed.push(k); }
    }
    const removedValues = {};
    for (const k of removed) removedValues[k] = u[k];
    if (removed.length) await trashPut(actor, `users/${uid}`, 'merge', removedValues, 'Reset to new account: ' + reason);
    await db.ref(`users/${uid}`).update(patch);

    // Money and activity records that belong to this account (each one is kept in the trash first)
    for (const node of ['walletLedger', 'walletTopups', 'pendingPayouts', 'dailyClaims', 'referrals', 'pendingReferrals']) {
      const v = await val(`${node}/${uid}`);
      if (v !== null && v !== undefined) {
        await trashPut(actor, `${node}/${uid}`, 'set', v, 'Reset to new account: ' + reason);
        await db.ref(`${node}/${uid}`).remove();
      }
    }
    const wd = await db.ref('withdrawalRequests').orderByChild('uid').equalTo(uid).once('value');
    for (const [id, w] of Object.entries(wd.val() || {})) {
      await trashPut(actor, `withdrawalRequests/${id}`, 'set', w, 'Reset to new account: ' + reason);
      await db.ref(`withdrawalRequests/${id}`).remove();
    }

    await writeAudit(actor, 'user_reset_fresh', 'user', uid, reason, { removedFields: removed.length }, { fresh: true });
    return { uid, removedFields: removed.length };
  });

  // ---------- Data manager (super admin only). Every action is logged.
  const DATA_PATH = /^[A-Za-z0-9_-]+(\/[A-Za-z0-9_-]+)*$/;
  const PROTECTED_NODES = ['admins', 'adminRoles', 'adminAuditLog', 'platformSettings', 'users', 'walletLedger',
    'walletTopups', 'withdrawalRequests', 'pendingPayouts', 'platformRevenue', 'verificationApplications', 'companies', 'campusVerifications', 'airtimeCashRequests', 'dataAirtimeOrders'];
  const checkDataPath = p => {
    const s = String(p || '').trim().replace(/^\/+|\/+$/g, '');
    if (!s || s.length > 300 || !DATA_PATH.test(s)) throw new Error('Enter a valid path, for example statuses or users/abc123.');
    return s;
  };
  const isProtectedPath = p => PROTECTED_NODES.includes(p.split('/')[0]);
  const countOf = v => (v && typeof v === 'object') ? Object.keys(v).length : (v === null || v === undefined ? 0 : 1);

  // Keeps a copy of data before it is removed, so it can be restored. mode 'set' = put back the whole value,
  // 'merge' = put back only the fields that were removed.
  const trashPut = async (actor, path, mode, value, reason) => {
    const id = db.ref('dataTrash').push().key;
    await db.ref(`dataTrash/${id}`).set({
      path, mode, value, deletedAt: Date.now(), deletedBy: actor.uid, deletedByName: actor.name || '',
      reason: String(reason || ''), restoredAt: null, purgedAt: null
    });
    return id;
  };

  route('/api/admin/data/inspect', async (req, b) => {
    await requireAdmin(req, 'super');
    const p = checkDataPath(b.path);
    const v = await val(p);
    return {
      path: p, exists: v !== null && v !== undefined, protected: isProtectedPath(p),
      kind: v === null || v === undefined ? 'empty' : (typeof v === 'object' ? 'folder' : 'value'),
      children: countOf(v), deleteWord: isProtectedPath(p) ? `DELETE PROTECTED ${p}` : `DELETE ${p}`
    };
  });

  route('/api/admin/data/delete', async (req, b) => {
    const actor = await requireAdmin(req, 'super');
    const p = checkDataPath(b.path);
    const reason = requireReason(b.reason);
    const need = isProtectedPath(p) ? `DELETE PROTECTED ${p}` : `DELETE ${p}`;
    if (String(b.confirm || '') !== need) throw new Error(`To confirm, type exactly: ${need}`);
    const before = await val(p);
    if (before === null || before === undefined) throw new Error('Nothing is stored at that path.');
    await trashPut(actor, p, 'set', before, reason);
    await db.ref(p).remove();
    await writeAudit(actor, 'data_delete', 'data', p, reason, { children: countOf(before) }, null);
    return { path: p, deleted: true };
  });

  route('/api/admin/data/create', async (req, b) => {
    const actor = await requireAdmin(req, 'super');
    const p = checkDataPath(b.path);
    const reason = requireReason(b.reason);
    let value;
    try { value = JSON.parse(String(b.value ?? '')); }
    catch (e) { throw new Error('The value must be valid JSON, for example {"name":"test"}, "hello" or 1.'); }
    if (value === null) throw new Error('Use Delete to remove data. The value cannot be null.');
    const existing = await val(p);
    if (existing !== null && existing !== undefined && String(b.confirm || '') !== 'OVERWRITE') {
      throw new Error('Something is already stored there. To replace it, type OVERWRITE.');
    }
    await db.ref(p).set(value);
    await writeAudit(actor, existing !== null && existing !== undefined ? 'data_replace' : 'data_create', 'data', p, reason,
      existing !== null && existing !== undefined ? { children: countOf(existing) } : null, { children: countOf(value) });
    return { path: p, saved: true };
  });

  // ---------- Browser: open any node and see its children (super admin only)
  const ROOT_NODES = ['adminAuditLog', 'adminCreatedTasks', 'airtimeCashRequests', 'dataAirtimeOrders', 'serviceCatalog', 'adminItemSubmissions', 'admin_logs', 'admins', 'adminRoles',
    'aiLogs', 'aiUsage', 'blocks', 'calls', 'campaigns', 'campusFeed', 'campusVerifications', 'chatMembers', 'comments',
    'companies', 'dailyClaims', 'dataTrash', 'followers', 'following', 'graduateJobs', 'groups', 'guides', 'jobApplicants',
    'jobs', 'messages', 'moderatedContent', 'notifications', 'pendingPayouts', 'pendingReferrals', 'platformRevenue',
    'platformSettings', 'postMedia', 'posts', 'presence', 'promoteRequests', 'publicProfiles', 'quizAttempts', 'referrals',
    'showroom', 'siwesOrders', 'siwesPayments', 'siwesReports', 'slotClaims', 'slotReleases', 'statusMedia', 'statuses',
    'submissions', 'super_admin_kyc', 'taskClaims', 'taskSubmissions', 'tcDiscoverShown', 'tcDiscoverViews', 'topupIntents',
    'trueConnectionDeclines', 'trueConnectionDecisions', 'trueConnectionEligibility', 'trueConnectionLive',
    'trueConnectionMatchRateLimit', 'trueConnectionMoods', 'trueConnectionProfiles', 'trueConnectionRecommendations',
    'trueConnectionRequests', 'trueConnectionSafetyReports', 'trueConnections', 'userApplications', 'userChats',
    'userWarnings', 'usernameIndex', 'users', 'verificationApplications', 'walletLedger', 'walletTopups', 'withdrawalRequests'];

  route('/api/admin/data/browse', async (req, b) => {
    await requireAdmin(req, 'super');
    const p = b.path ? checkDataPath(b.path) : '';
    if (!p) {
      return { path: '', folder: true, total: ROOT_NODES.length, protected: false,
        children: ROOT_NODES.map(k => ({ key: k, type: 'folder', count: null, preview: null })) };
    }
    const snap = await db.ref(p).limitToFirst(200).once('value');
    const v = snap.val();
    if (v === null || v === undefined) return { path: p, empty: true, protected: isProtectedPath(p) };
    if (typeof v !== 'object') return { path: p, value: v, protected: isProtectedPath(p) };
    const keys = Object.keys(v);
    return {
      path: p, folder: true, total: keys.length, truncated: keys.length >= 200, protected: isProtectedPath(p),
      children: keys.map(k => {
        const x = v[k];
        const isFolder = x !== null && typeof x === 'object';
        return { key: k, type: isFolder ? 'folder' : typeof x, count: isFolder ? Object.keys(x).length : null,
          preview: isFolder ? null : String(x).slice(0, 120) };
      })
    };
  });

  // ---------- Trash: list, restore, purge (super admin only, logged)
  route('/api/admin/data/trash', async (req, b) => {
    await requireAdmin(req, 'super');
    const snap = await db.ref('dataTrash').orderByChild('deletedAt').limitToLast(80).once('value');
    const items = Object.entries(snap.val() || {}).map(([id, x]) => ({
      id, path: x.path, mode: x.mode, deletedAt: x.deletedAt || 0, deletedByName: x.deletedByName || '',
      reason: x.reason || '', children: countOf(x.value), restoredAt: x.restoredAt || null, purgedAt: x.purgedAt || null
    })).sort((a, b2) => b2.deletedAt - a.deletedAt);
    return { items };
  });

  route('/api/admin/data/restore', async (req, b) => {
    const actor = await requireAdmin(req, 'super');
    const id = safeId(b.id, 'trash item');
    const reason = requireReason(b.reason);
    if (String(b.confirm || '') !== 'RESTORE') throw new Error('To confirm, type RESTORE.');
    const item = await val(`dataTrash/${id}`);
    if (!item) throw new Error('This item is not in the trash.');
    if (item.restoredAt || item.purgedAt) throw new Error('This item was already restored or removed.');

    if (item.mode === 'merge') {
      await db.ref(item.path).update(item.value || {});
    } else {
      const current = await val(item.path);
      if (current !== null && current !== undefined && String(b.overwrite || '') !== 'OVERWRITE') {
        throw new Error('Something is already stored there now. To replace it with the deleted data, type OVERWRITE.');
      }
      await db.ref(item.path).set(item.value);
    }
    await db.ref(`dataTrash/${id}`).update({ restoredAt: Date.now(), restoredBy: actor.uid });
    await writeAudit(actor, 'data_restore', 'data', item.path, reason, null, { trashId: id });
    return { path: item.path, restored: true };
  });

  route('/api/admin/data/purge', async (req, b) => {
    const actor = await requireAdmin(req, 'super');
    const id = safeId(b.id, 'trash item');
    const reason = requireReason(b.reason);
    if (String(b.confirm || '') !== 'PURGE') throw new Error('To confirm, type PURGE.');
    const item = await val(`dataTrash/${id}`);
    if (!item) throw new Error('This item is not in the trash.');
    await db.ref(`dataTrash/${id}`).remove();
    await writeAudit(actor, 'data_purge', 'data', item.path, reason, { trashId: id }, null);
    return { purged: true };
  });

  route('/api/admin/user/verify', async (req, b) => {
    const actor = await requireAdmin(req, 'verification');

    const uid = safeId(b.uid, 'user ID');
    const verified = b.verified === true;
    const reason = requireReason(b.reason);

    const u = await val(`users/${uid}`);

    if (!u) {
      throw new Error('User not found.');
    }

    const before = {
      verified: u.verified === true,
      kycStatus: u.kycStatus || ''
    };

    const now = Date.now();

    const patch = verified
      ? {
          verified: true,
          kycStatus: 'approved',
          sellerVerified: true,
          verifiedAt: now,
          verifiedBy: actor.uid,
          kycRevokedAt: null,
          kycRevokedBy: null,
          kycRevocationReason: null
        }
      : {
          verified: false,
          kycStatus: 'revoked',
          sellerVerified: false,
          kycRevokedAt: now,
          kycRevokedBy: actor.uid,
          kycRevocationReason: reason
        };

    await db.ref(`users/${uid}`).update(patch);

    await db.ref(`notifications/${uid}`).push({
      type: 'verification',
      message: verified
        ? 'Your MudyHub account is now verified.'
        : 'Your account verification was removed. Contact support if you think this is a mistake.',
      createdAt: now,
      read: false
    });

    await writeAudit(
      actor,
      verified ? 'verify_user' : 'unverify_user',
      'user',
      uid,
      reason,
      before,
      { verified }
    );

    return { verified };
  });

  // ------------------------------------------------------------
  // UNFREEZE USER WALLET
  // ------------------------------------------------------------

  route('/api/admin/user/unfreeze', async (req, b) => {
    const actor = await requireAdmin(req, 'withdrawals');

    const uid = safeId(b.uid, 'user ID');
    const reason = requireReason(b.reason);

    const u = await val(`users/${uid}`);

    if (!u) {
      throw new Error('User not found.');
    }

    if (u.walletFrozen !== true) {
      throw new Error('This wallet is not frozen.');
    }

    const now = Date.now();

    await db.ref(`users/${uid}`).update({
      walletFrozen: false,
      walletUnfrozenAt: now,
      walletUnfrozenBy: actor.uid,
      walletFreezeReason: null
    });

    await db.ref(`notifications/${uid}`).push({
      type: 'wallet',
      message: 'The security hold on your wallet has been lifted.',
      createdAt: now,
      read: false
    });

    await writeAudit(
      actor,
      'unfreeze_wallet',
      'user',
      uid,
      reason,
      { walletFrozen: true },
      { walletFrozen: false }
    );

    return {};
  });

  // ------------------------------------------------------------
  // KYC APPLICATION LIST
  // IMPORTANT: Never return NIN in the list response.
  // ------------------------------------------------------------

  route('/api/admin/kyc/list', async req => {
    await requireAdmin(req, 'verification');

    const s = await db
      .ref('super_admin_kyc')
      .orderByChild('status')
      .equalTo('pending')
      .limitToFirst(60)
      .once('value');

    const items = Object.entries(s.val() || {})
      .map(([id, k]) => ({
        id,
        uid: k.uid,
        fullName: clean(k.fullName, 100),
        phone: clean(k.phone, 30),
        feePaid: Number(k.feePaid || 0),
        submittedAt: k.submittedAt || 0,
        hasId: !!k.idImage,
        hasSelfie: !!k.selfieImage
      }))
      .sort((a, b) => a.submittedAt - b.submittedAt);

    return { items };
  });

  // ------------------------------------------------------------
  // GET ONE KYC APPLICATION
  // Restricted individual review endpoint.
  // Access is recorded in the audit log.
  // ------------------------------------------------------------

  route('/api/admin/kyc/get', async (req, b) => {
    const actor = await requireAdmin(req, 'verification');

    const id = safeId(b.id, 'application ID');
    const k = await val(`super_admin_kyc/${id}`);

    if (!k) {
      throw new Error('Application not found.');
    }

    await writeAudit(
      actor,
      'view_kyc_application',
      'kyc',
      id,
      'Restricted identity application accessed for manual review.',
      null,
      { viewed: true }
    );

    return {
      item: {
        id,
        uid: k.uid,
        fullName: k.fullName || '',
        phone: k.phone || '',
        address: k.address || '',
        nin: k.nin || '',
        feePaid: Number(k.feePaid || 0),
        status: k.status,
        submittedAt: k.submittedAt,
        idImage: k.idImage || '',
        selfieImage: k.selfieImage || '',
        guarantor: k.guarantor || null
      }
    };
  });

  // ------------------------------------------------------------
  // CAMPUS VERIFICATION — APPROVE OR REJECT
  // ------------------------------------------------------------

  // Campus verification review (Approve / Reject from the admin panel).
  route('/api/admin/campus/review', async (req, b) => {
    const actor = await requireAdmin(req, 'campus');

    const uid = safeId(b.uid, 'student');
    const decision = b.decision;

    if (!['approve', 'reject'].includes(decision)) {
      throw new Error('Invalid decision.');
    }

    const reason = clean(b.reason, 500);

    if (decision === 'reject' && reason.length < 5) {
      throw new Error(
        'A rejection reason is required (the student sees it).'
      );
    }

    const vRef = db.ref(`campusVerifications/${uid}`);
    const v = await val(`campusVerifications/${uid}`);

    if (!v) {
      throw new Error('Verification not found.');
    }

    // Claim it first so two admins cannot review the same application.
    const claim = await vRef
      .child('status')
      .transaction(cur => (cur === 'pending' ? 'reviewing' : undefined));

    if (!claim.committed) {
      throw new Error('This verification was already reviewed.');
    }

    const now = Date.now();
    const status = decision === 'approve' ? 'approved' : 'rejected';

    try {
      const patch = {
        status,
        reviewedAt: now,
        reviewedBy: actor.uid,
        rejectionReason: decision === 'reject' ? reason : null
      };

      await vRef.update(patch);
      // The student's own page reads this copy.
      await db.ref(`users/${uid}/campusVerification`).update(patch);

      await db.ref(`notifications/${uid}`).push({
        type: 'verification',
        title: decision === 'approve' ? 'Campus verified' : 'Campus verification declined',
        message:
          decision === 'approve'
            ? 'Your campus verification was approved. Campus Hub is now open.'
            : `Your campus verification was declined. ${reason}`.slice(0, 300),
        link: '/campus.html',
        createdAt: now,
        read: false
      });

      await writeAudit(
        actor,
        decision === 'approve' ? 'approve_campus' : 'reject_campus',
        'campus',
        uid,
        reason,
        { status: 'pending' },
        { status, uid }
      );

      return { status };
    } catch (e) {
      // Put it back so it can be reviewed again.
      await vRef.child('status').set('pending').catch(() => {});
      throw e;
    }
  });

  // ------------------------------------------------------------
  // REVIEW KYC APPLICATION
  // Rejection refunds are protected against duplicate credit.
  // ------------------------------------------------------------

  route('/api/admin/kyc/review', async (req, b) => {
    const actor = await requireAdmin(req, 'verification');

    const id = safeId(b.id, 'application ID');
    const decision = b.decision;

    if (!['approve', 'reject'].includes(decision)) {
      throw new Error('Invalid decision.');
    }

    const reason = clean(b.reason, 500);

    if (decision === 'reject' && reason.length < 5) {
      throw new Error(
        'A rejection reason is required (it is shown to the user).'
      );
    }

    const kycRef = db.ref(`super_admin_kyc/${id}`);
    const k = await val(`super_admin_kyc/${id}`);

    if (!k) {
      throw new Error('Application not found.');
    }

    const uid = String(k.uid || '');

    if (!uid) {
      throw new Error('Application has no user.');
    }

    const claim = await kycRef
      .child('status')
      .transaction(cur =>
        cur === 'pending' ? 'reviewing' : undefined
      );

    if (!claim.committed) {
      throw new Error(
        'This application was already reviewed.'
      );
    }

    const now = Date.now();

    try {
      if (decision === 'approve') {
        await db.ref(`users/${uid}`).update({
          verified: true,
          kycStatus: 'approved',
          sellerVerified: true,
          verifiedAt: now,
          verifiedBy: actor.uid
        });

        await kycRef.update({
          status: 'approved',
          reviewedAt: now,
          reviewedBy: actor.uid
        });

        await db.ref(`notifications/${uid}`).push({
          type: 'verification',
          message: 'Your MudyHub verification was approved.',
          createdAt: now,
          read: false
        });

        await writeAudit(
          actor,
          'approve_verification',
          'kyc',
          id,
          reason,
          { status: 'pending' },
          { status: 'approved', uid }
        );

        return { status: 'approved' };
      }

      const fee = Math.max(
        0,
        Number(k.feePaid || 0)
      );

      let refunded = 0;

      if (fee > 0) {
        await creditOnce(
          uid,
          `kyc_${id}`,
          fee
        );

        refunded = fee;

        await db
          .ref(`walletLedger/${uid}/kyc_refund_${id}`)
          .set({
            type: 'verification_refund',
            direction: 'credit',
            amount: fee,
            reference: id,
            description:
              'Refund for rejected verification',
            status: 'completed',
            createdAt: now,
            adminUid: actor.uid
          });
      }

      await db.ref(`users/${uid}`).update({
        kycStatus: 'rejected'
      });

      await kycRef.update({
        status: 'rejected',
        rejectionReason: reason,
        reviewedAt: now,
        reviewedBy: actor.uid,
        refundedAmount: refunded
      });

      await db.ref(`notifications/${uid}`).push({
        type: 'verification',
        message:
          `Your verification was rejected. Reason: ${reason}.${refunded ? ' The fee was refunded to your wallet.' : ''}`,
        createdAt: now,
        read: false
      });

      await writeAudit(
        actor,
        'reject_verification',
        'kyc',
        id,
        reason,
        { status: 'pending' },
        { status: 'rejected', refunded }
      );

      return {
        status: 'rejected',
        refunded
      };
    } catch (e) {
      await kycRef
        .child('status')
        .transaction(cur =>
          cur === 'reviewing' ? 'pending' : undefined
        )
        .catch(() => {});

      throw e;
    }
  });

  // ------------------------------------------------------------
  // CONTENT MODERATION — POSTS, STATUSES AND JOBS
  // ------------------------------------------------------------

  route('/api/admin/moderation/remove', async (req, b) => {
    const actor = await requireAdmin(req, 'moderation');

    const kind = b.kind;
    const id = safeId(b.id);
    const reason = requireReason(b.reason);

    if (!['post', 'status', 'job'].includes(kind)) {
      throw new Error('Unsupported content type.');
    }

    const now = Date.now();

    if (kind === 'job') {
      const job = await val(`jobs/${id}`);

      if (!job) {
        throw new Error('Job not found.');
      }

      if (
        ['in_progress', 'completed_by_worker']
          .includes(job.status)
      ) {
        throw new Error(
          'This job has an active worker. Resolve it through Support first.'
        );
      }

      await db.ref(`jobs/${id}`).update({
        status: 'removed_by_admin',
        moderationReason: reason,
        moderatedBy: actor.uid,
        moderatedAt: now
      });

      if (job.posterId) {
        await db.ref(`notifications/${job.posterId}`).push({
          type: 'moderation',
          message:
            `Your job "${clean(job.title, 60)}" was removed by MudyHub moderation. Reason: ${reason}`,
          createdAt: now,
          read: false
        });
      }

      await writeAudit(
        actor,
        'remove_job',
        'job',
        id,
        reason,
        { status: job.status },
        { status: 'removed_by_admin' }
      );

      return {};
    }

    const node =
      kind === 'post' ? 'posts' : 'statuses';

    const item = await val(`${node}/${id}`);

    if (!item) {
      throw new Error(
        'Content not found (it may already be removed).'
      );
    }

    await db
      .ref(`moderatedContent/${kind}/${id}`)
      .set({
        content: item,
        reason,
        removedBy: actor.uid,
        removedAt: now
      });

    await db.ref(`${node}/${id}`).remove();

    const authorId =
      item.userId || item.uid || '';

    if (authorId) {
      await db.ref(`notifications/${authorId}`).push({
        type: 'moderation',
        message:
          `One of your ${kind === 'post' ? 'posts' : 'status updates'} was removed for breaking community rules. Reason: ${reason}`,
        createdAt: now,
        read: false
      });
    }

    await writeAudit(
      actor,
      `remove_${kind}`,
      kind,
      id,
      reason,
      { author: authorId },
      { removed: true }
    );

    return {};
  });

  // ------------------------------------------------------------
  // FINANCE — CONFIRM MANUAL BANK PAYOUT
  // Only call after the actual bank transfer is completed.
  // ------------------------------------------------------------

  route('/api/admin/withdrawal/mark-paid', async (req, b) => {
    const actor = await requireAdmin(req, 'withdrawals');

    const id = safeId(b.id, 'withdrawal ID');
    const reference = clean(b.reference, 80);

    if (!/^[A-Za-z0-9][A-Za-z0-9\-_\/]{4,79}$/.test(reference)) {
      throw new Error(
        'Enter the bank transfer reference from your receipt (at least 5 letters or numbers) before marking this as paid.'
      );
    }

    const wRef = db.ref(`withdrawalRequests/${id}`);
    const initial = await val(`withdrawalRequests/${id}`);

    if (!initial) {
      throw new Error('Withdrawal not found.');
    }

    const uid = String(
      initial.uid || initial.userId || ''
    );

    const amount = Number(initial.amount || 0);

    if (
      !uid ||
      !Number.isSafeInteger(amount) ||
      amount <= 0
    ) {
      throw new Error(
        'Withdrawal record is incomplete.'
      );
    }

    if (initial.status === 'paid') {
      if (initial.payoutReference !== reference) {
        throw new Error(
          'This withdrawal has already been paid with a different reference.'
        );
      }

      return {
        status: 'paid',
        alreadyPaid: true
      };
    }

    const now0 = Date.now();
    const claim = await wRef.transaction(current => {
      // Firebase can call this with null before it has the stored value. Use the record we already read.
      const base = current === null ? initial : current;
      if (!base) return;

      if (base.status === 'approved') {
        return {
          ...base,
          status: 'paying',
          payoutStatus: 'confirming',
          payoutReference: reference,
          payingAt: now0,
          payingBy: actor.uid
        };
      }

      if (base.status === 'paying' && actor.role === 'super_admin' &&
          (base.payoutReference === reference || b.resumeStuck === true)) {
        return {
          ...base,
          payoutReference: reference,
          payingBy: actor.uid,
          payingAt: now0,
          resumedFrom: base.payoutReference || null,
          lastPaymentRetryAt: now0
        };
      }

      if (base.status === 'paying' && base.payoutReference === reference &&
          (base.payingBy === actor.uid || actor.role === 'super_admin')) {
        return { ...base, payingBy: actor.uid, lastPaymentRetryAt: now0 };
      }

      return;   // not in a payable state: the transaction is refused and we explain why below
    });

    if (!claim.committed) {
      const now1 = await val(`withdrawalRequests/${id}`);
      if (now1 && now1.status === 'paid') {
        throw new Error('This withdrawal is already marked as paid.');
      }
      if (now1 && now1.status === 'paying' && now1.payoutReference !== reference) {
        throw new Error(
          `A previous payout attempt is recorded with reference "${now1.payoutReference}". If that transfer was made, enter that same reference. To replace it, confirm "Resume stuck payout".`
        );
      }
      if (now1 && now1.status && now1.status !== 'approved' && now1.status !== 'paying') {
        throw new Error(`This withdrawal is "${now1.status}", so it cannot be marked as paid.`);
      }
      throw new Error('This withdrawal could not be updated. Refresh the page and try again.');
    }

    const w = claim.snapshot.val();
    const now = Date.now();

    if (w.ledgerId) {
      await db
        .ref(`walletLedger/${uid}/${w.ledgerId}`)
        .update({
          status: 'paid',
          paidAt: now,
          payoutReference: reference
        });
    }

    await db.ref(`withdrawalPayouts/${id}`).set({
      withdrawalId: id,
      uid,
      amount,
      status: 'paid',
      bankReference: reference,
      confirmedBy: actor.uid,
      confirmedAt: now,
      ledgerId: w.ledgerId || null
    });

    await db
      .ref(`notifications/${uid}/withdrawal_paid_${id}`)
      .set({
        type: 'withdrawal_paid',
        amount,
        message:
          `Your withdrawal of ₦${amount.toLocaleString()} has been paid to your bank account.`,
        reference,
        createdAt: now,
        read: false
      });

    await writeAudit(
      actor,
      'mark_withdrawal_paid',
      'withdrawal',
      id,
      w.resumedFrom
        ? `Stuck payout resumed by super admin. Earlier attempt reference: ${w.resumedFrom}. Confirmed reference: ${reference}`
        : `Manual bank payout confirmed. Reference: ${reference}`,
      { status: 'approved' },
      {
        status: 'paid',
        payoutReference: reference,
        amount
      }
    );

    await wRef.update({
      status: 'paid',
      payoutStatus: 'paid',
      paidAt: now,
      paidBy: actor.uid,
      payoutReference: reference,
      payoutNotice:
        'Manual bank payout completed and confirmed.'
    });

    return {
      status: 'paid',
      amount,
      reference,
      message:
        'Withdrawal payment confirmed successfully.'
    };
  });

  // ------------------------------------------------------------
  // TRUE CONNECTION — LIST SUSPENDED MEMBERS
  // ------------------------------------------------------------

  route('/api/admin/tc/suspended', async req => {
    await requireAdmin(req, 'tc:moderate');

    const snap = await db
      .ref('trueConnectionEligibility')
      .orderByChild('suspended')
      .equalTo(true)
      .limitToFirst(100)
      .once('value');

    const out = [];

    for (const uid of Object.keys(snap.val() || {})) {
      const u = await val(`users/${uid}`) || {};

      out.push({
        uid,
        fullName: clean(
          u.fullName || u.name,
          80
        ),
        username: clean(u.username, 40),
        verified: u.verified === true
      });
    }

    return { members: out };
  });

  // ------------------------------------------------------------
  // TRUE CONNECTION — RESTORE MEMBER
  // Restore the profile's previous active state.
  // Do not automatically activate a profile that was inactive.
  // ------------------------------------------------------------

  route('/api/admin/tc/restore', async (req, b) => {
    const actor = await requireAdmin(req, 'tc:moderate');

    const uid = safeId(b.uid, 'user ID');
    const reason = requireReason(b.reason);

    const el = await val(
      `trueConnectionEligibility/${uid}`
    );

    if (!el || el.suspended !== true) {
      throw new Error(
        'This member is not suspended.'
      );
    }

    const previousActive =
      el.suspendedPreviousActive === true;

    const now = Date.now();

    await db.ref().update({
      [`trueConnectionEligibility/${uid}/suspended`]: false,
      [`trueConnectionEligibility/${uid}/suspendedPreviousActive`]: null,
      [`trueConnectionEligibility/${uid}/restoredAt`]: now,
      [`trueConnectionEligibility/${uid}/restoredBy`]: actor.uid,
      [`trueConnectionProfiles/${uid}/active`]: previousActive
    });

    await db.ref(`notifications/${uid}`).push({
      type: 'true_connection',
      message:
        'Your True Connection access has been restored.',
      createdAt: now,
      read: false
    });

    await writeAudit(
      actor,
      'tc_restore_member',
      'user',
      uid,
      reason,
      { suspended: true },
      {
        suspended: false,
        profileActive: previousActive
      }
    );

    return {
      restored: true,
      profileActive: previousActive
    };
  });

  // ------------------------------------------------------------
  // WITHDRAWAL — EARNINGS AUDIT
  // ------------------------------------------------------------

  route('/api/admin/withdrawal/audit', async (req, b) => {
    await requireAdmin(req, 'withdrawals');

    const id = safeId(b.id, 'withdrawal ID');

    const w = await val(`withdrawalRequests/${id}`);

    if (!w) {
      throw new Error('Withdrawal not found.');
    }

    const uid = String(
      w.uid || w.userId || ''
    );

    if (!uid) {
      throw new Error(
        'Withdrawal record is incomplete.'
      );
    }

    const [tops, subs, legacy, wds] =
      await Promise.all([
        val(`walletTopups/${uid}`),

        db.ref('submissions')
          .orderByChild('userId')
          .equalTo(uid)
          .once('value')
          .then(s => s.val()),

        db.ref('taskSubmissions')
          .orderByChild('uid')
          .equalTo(uid)
          .once('value')
          .then(s => s.val())
          .catch(() => null),

        db.ref('withdrawalRequests')
          .orderByChild('uid')
          .equalTo(uid)
          .once('value')
          .then(s => s.val())
      ]);

    let totalToppedUp = 0;
    let totalEarned = 0;
    let totalWithdrawn = 0;
    let pendingOther = 0;

    Object.values(tops || {}).forEach(t => {
      if (t && t.status === 'completed') {
        totalToppedUp += Number(t.amount || 0);
      }
    });

    Object.values(subs || {}).forEach(x => {
      if (x && x.status === 'approved') {
        totalEarned += Number(
          x.netCredited != null
            ? x.netCredited
            : Number(x.rewardAmount || 0) * 0.8
        );
      }
    });

    Object.values(legacy || {}).forEach(x => {
      if (x && x.status === 'approved') {
        totalEarned += Number(
          x.rewardAmount || x.amount || 0
        );
      }
    });

    Object.values(wds || {}).forEach(x => {
      const amt = Number(
        x && x.amount || 0
      );

      if (
        x &&
        (
          x.status === 'approved' ||
          x.status === 'paid'
        )
      ) {
        totalWithdrawn += amt;
      } else if (
        x &&
        (
          x.status === 'pending' ||
          x.status === 'processing'
        )
      ) {
        pendingOther += amt;
      }
    });

    pendingOther = Math.max(
      0,
      pendingOther - Number(w.amount || 0)
    );

    const expected =
      totalToppedUp +
      totalEarned -
      totalWithdrawn -
      pendingOther;

    const actual = Number(
      w.balanceBefore || 0
    );

    const mismatch = actual - expected;

    const r2 = n =>
      Math.round(n * 100) / 100;

    return {
      audit: {
        totalToppedUp: r2(totalToppedUp),
        totalEarned: r2(totalEarned),
        totalWithdrawn: r2(totalWithdrawn),
        totalPendingOther: r2(pendingOther),
        expectedBalanceBefore: r2(expected),
        actualBalanceBefore: r2(actual),
        mismatch: r2(mismatch),
        isFraud: Math.abs(mismatch) > 5
      }
    };
  });

  // ------------------------------------------------------------
  // BUSINESS / COMPANY APPLICATION LIST
  // Return only approved display fields.
  // Never return arbitrary database fields or base64 images.
  // ------------------------------------------------------------

  route('/api/admin/company/list', async req => {
    await requireAdmin(req, 'business');

    const all = (await val('companies')) || {};

    const allowedFields = [
      'businessName',
      'companyName',
      'name',
      'ownerName',
      'fullName',
      'email',
      'phone',
      'address',
      'businessAddress',
      'category',
      'businessType',
      'description',
      'cacNumber',
      'registrationNumber',
      'cacStatus',
      'cacDocumentUrl',
      'certificateUrl',
      'documentUrl',
      'logoUrl',
      'website',
      'submittedAt',
      'createdAt'
    ];

    const items = Object.entries(all)
      .filter(([, c]) =>
        c && typeof c === 'object'
      )
      .slice(-300)
      .map(([uid, c]) => {
        const out = {
          uid,
          status: clean(
            c.status || 'pending',
            30
          )
        };

        for (const key of allowedFields) {
          const value = c[key];

          if (typeof value === 'string') {
            if (
              value.length <= 2000 &&
              !/^data:image\//i.test(value) &&
              !/^data:application\//i.test(value)
            ) {
              out[key] = clean(value, 500);
            }
          } else if (
            typeof value === 'number' ||
            typeof value === 'boolean'
          ) {
            out[key] = value;
          }
        }

        return out;
      });

    return { items };
  });

  // ------------------------------------------------------------
  // BUSINESS / COMPANY APPLICATION REVIEW
  // ------------------------------------------------------------

  route('/api/admin/company/review', async (req, b) => {
    const actor = await requireAdmin(req, 'business');

    const uid = safeId(b.uid, 'company ID');
    const decision = b.decision;

    if (
      ![
        'approve',
        'reject',
        'suspend',
        'reinstate'
      ].includes(decision)
    ) {
      throw new Error('Invalid decision.');
    }

    const reason =
      decision === 'approve' ||
      decision === 'reinstate'
        ? clean(b.reason, 500)
        : requireReason(b.reason, 5);

    const c = await val(`companies/${uid}`);

    if (!c) {
      throw new Error('Company not found.');
    }

    const next = {
      approve: 'verified',
      reinstate: 'verified',
      reject: 'rejected',
      suspend: 'suspended'
    }[decision];

    const now = Date.now();

    await db.ref(`companies/${uid}`).update({
      status: next,
      reviewedAt: now,
      reviewedBy: actor.uid,
      reviewReason: reason
    });

    const msg = {
      verified:
        'Your business has been verified on MudyHub.',
      rejected:
        `Your business application was not approved. Reason: ${reason}`,
      suspended:
        `Your business verification was suspended. Reason: ${reason}`
    }[next];

    await db.ref(`notifications/${uid}`).push({
      type: 'business',
      message: msg,
      createdAt: now,
      read: false
    });

    await writeAudit(
      actor,
      `company_${decision}`,
      'company',
      uid,
      reason,
      { status: c.status || 'pending' },
      { status: next }
    );

    return { status: next };
  });

  // ------------------------------------------------------------
  // TRUE CONNECTION — APPLICATION LIST
  // ------------------------------------------------------------

  route('/api/admin/tc/applications', async (req, b) => {
    await requireAdmin(req, 'tc:moderate');

    const status = [
      'pending',
      'approved',
      'rejected'
    ].includes(b.status)
      ? b.status
      : 'pending';

    const snap = await db
      .ref('trueConnectionEligibility')
      .orderByChild('approval')
      .equalTo(status)
      .limitToFirst(100)
      .once('value');

    const items = [];

    for (const [uid, e] of Object.entries(
      snap.val() || {}
    )) {
      const [u, p] = await Promise.all([
        val(`users/${uid}`),
        val(`trueConnectionProfiles/${uid}`)
      ]);

      const user = u || {};

      const safeProfile = p
        ? Object.fromEntries(
            Object.entries(p)
              .filter(([, v]) =>
                typeof v === 'string' ||
                typeof v === 'number' ||
                (
                  Array.isArray(v) &&
                  v.every(x => typeof x === 'string')
                )
              )
              .map(([k, v]) => [
                k,
                Array.isArray(v)
                  ? v
                      .map(x => clean(x, 60))
                      .slice(0, 20)
                  : typeof v === 'string'
                    ? clean(v, 400)
                    : v
              ])
          )
        : null;

      items.push({
        uid,

        fullName: clean(
          user.fullName || user.name,
          80
        ),

        username: clean(
          user.username,
          40
        ),

        email: clean(
          user.email,
          120
        ),

        verified:
          user.verified === true ||
          user.kycStatus === 'approved',

        banned: user.banned === true,

        ageBand: e.ageBand,

        appliedAt:
          e.appliedAt ||
          e.rulesAcceptedAt ||
          0,

        reviewedAt: e.reviewedAt || 0,

        rejectionReason: clean(
          e.rejectionReason,
          200
        ),

        profile: safeProfile
      });
    }

    return { items };
  });

  // ------------------------------------------------------------
  // TRUE CONNECTION — APPROVE OR REJECT APPLICATION
  // ------------------------------------------------------------

  route('/api/admin/tc/review', async (req, b) => {
    const actor = await requireAdmin(req, 'tc:moderate');

    const uid = safeId(b.uid, 'user ID');
    const decision = b.decision;

    if (!['approve', 'reject'].includes(decision)) {
      throw new Error('Invalid decision.');
    }

    const reason =
      decision === 'approve'
        ? clean(b.reason, 500)
        : requireReason(b.reason, 5);

    const e = await val(
      `trueConnectionEligibility/${uid}`
    );

    if (!e) {
      throw new Error('Application not found.');
    }

    if (e.approval !== 'pending') {
      throw new Error(
        'This application was already reviewed.'
      );
    }

    const user =
      await val(`users/${uid}`) || {};

    if (decision === 'approve') {
      if (
        user.banned === true ||
        user.status === 'banned'
      ) {
        throw new Error(
          'This account is banned.'
        );
      }

      if (
        !(
          user.verified === true ||
          user.kycStatus === 'approved' ||
          user.kycStatus === 'verified'
        )
      ) {
        throw new Error(
          'Verify this member first (Verification), then approve.'
        );
      }
    }

    const now = Date.now();

    await db
      .ref(`trueConnectionEligibility/${uid}`)
      .update(
        decision === 'approve'
          ? {
              eligible: true,
              approval: 'approved',
              reviewedAt: now,
              reviewedBy: actor.uid
            }
          : {
              eligible: false,
              approval: 'rejected',
              reviewedAt: now,
              reviewedBy: actor.uid,
              rejectionReason: reason
            }
      );

    await db.ref(`notifications/${uid}`).push({
      type: 'true_connection',
      message:
        decision === 'approve'
          ? 'You have been approved for True Connection. Welcome!'
          : `Your True Connection application was not approved. Reason: ${reason}`,
      createdAt: now,
      read: false
    });

    await writeAudit(
      actor,
      `tc_application_${decision}`,
      'user',
      uid,
      reason,
      { approval: 'pending' },
      {
        approval:
          decision === 'approve'
            ? 'approved'
            : 'rejected'
      }
    );

    return {};
  });

  // ------------------------------------------------------------
  // TRUE CONNECTION — SUSPEND MEMBER
  // Save the profile's previous active state.
  // Do not overwrite it if the member is already suspended.
  // ------------------------------------------------------------

  route('/api/admin/tc/suspend', async (req, b) => {
    const actor = await requireAdmin(req, 'tc:moderate');

    const uid = safeId(b.uid, 'user ID');
    const reason = requireReason(b.reason);

    const eligibilityRef =
      db.ref(`trueConnectionEligibility/${uid}`);

    const e = await val(
      `trueConnectionEligibility/${uid}`
    );

    if (!e) {
      throw new Error(
        'This member has no True Connection account.'
      );
    }

    if (e.suspended === true) {
      throw new Error(
        'This member is already suspended.'
      );
    }

    const profile = await val(
      `trueConnectionProfiles/${uid}`
    );

    const previousActive =
      !!(profile && profile.active === true);

    const now = Date.now();

    await db.ref().update({
      [`trueConnectionEligibility/${uid}/suspended`]: true,
      [`trueConnectionEligibility/${uid}/suspendedPreviousActive`]: previousActive,
      [`trueConnectionEligibility/${uid}/suspendedAt`]: now,
      [`trueConnectionEligibility/${uid}/suspendedBy`]: actor.uid,
      [`trueConnectionProfiles/${uid}/active`]: false,
      [`trueConnectionRecommendations/${uid}`]: null
    });

    await db.ref(`notifications/${uid}`).push({
      type: 'true_connection',
      message:
        'Your True Connection access has been suspended by MudyHub safety staff.',
      createdAt: now,
      read: false
    });

    await writeAudit(
      actor,
      'tc_suspend_member',
      'user',
      uid,
      reason,
      {
        suspended: false,
        profileActive: previousActive
      },
      {
        suspended: true,
        profileActive: false
      }
    );

    return {
      suspended: true
    };
  });

  // ------------------------------------------------------------
  // AIRTIME TO CASH — ADMIN REVIEW
  // The user sends airtime to MudyHub's line and submits a request (data-airtime-routes.js).
  // An admin checks the line, then confirms: the wallet is credited ONCE, with a ledger entry,
  // a notification and an audit record. Permission: "airtimeCash" (assigned by the Super Admin) or Super Admin.
  // ------------------------------------------------------------

  const CASH_NODE = 'airtimeCashRequests';
  const CASH_ID = /^acr_[a-f0-9]{32}$/;
  const CASH_NETWORKS = ['MTN', 'AIRTEL', 'GLO', '9MOBILE'];
  const CASH_STATUSES = ['pending', 'processing', 'credited', 'rejected', 'cancelled'];
  const cashInt = (v, fallback, min, max) => {
    const n = Number(v);
    return Number.isFinite(n) && n >= min && n <= max ? Math.floor(n) : fallback;
  };
  const readCashSettings = async () => {
    const r = (await val('serviceCatalog/airtimeToCash')) || {};
    const networks = {};
    for (const net of CASH_NETWORKS) {
      const n = (r.networks && r.networks[net]) || {};
      const number = String(n.number || '').replace(/\s+/g, '');
      networks[net] = { enabled: n.enabled === true && /^0\d{10}$/.test(number), number: /^0\d{10}$/.test(number) ? number : '' };
    }
    return {
      enabled: r.enabled === true,
      payoutPercent: cashInt(r.payoutPercent, 80, 1, 100),
      minAmount: cashInt(r.minAmount, 500, 50, 1000000),
      maxAmount: cashInt(r.maxAmount, 20000, 50, 1000000),
      dailyLimit: cashInt(r.dailyLimit, 50000, 50, 10000000),
      maxPending: cashInt(r.maxPending, 3, 1, 20),
      networks
    };
  };

  route('/api/admin/airtime-cash/list', async (req, b) => {
    const actor = await requireAdmin(req, 'airtimeCash');
    const wanted = CASH_STATUSES.includes(b.status) ? b.status : 'pending';
    // "Waiting" also shows requests that were opened by an admin and never finished.
    const statuses = wanted === 'pending' ? ['pending', 'processing'] : [wanted];

    let rows = [];
    for (const st of statuses) {
      const snap = await db.ref(CASH_NODE).orderByChild('status').equalTo(st).limitToLast(100).once('value');
      rows = rows.concat(Object.values(snap.val() || {}).filter(r => r && r.id));
    }
    rows.sort((a, c) => Number(c.createdAt || 0) - Number(a.createdAt || 0));
    rows = rows.slice(0, 100);

    const uids = [...new Set(rows.map(r => r.uid).filter(Boolean))];
    const users = {};
    await Promise.all(uids.map(async uid => { users[uid] = (await val(`users/${uid}`)) || {}; }));

    // Same sender number and amount twice within a day is flagged for the admin to look at closely.
    // AUDIT FIX: the waiting list is also compared with recently CREDITED requests (before, only waiting ones were compared,
    // so a repeat of an already paid transfer was never flagged).
    let compare = rows;
    if (wanted === 'pending') {
      const paid = await db.ref(CASH_NODE).orderByChild('status').equalTo('credited').limitToLast(100).once('value');
      compare = rows.concat(Object.values(paid.val() || {}).filter(r => r && r.id));
    }
    const items = rows.map(r => {
      const u = users[r.uid] || {};
      const twin = compare.some(o => o.id !== r.id && o.senderPhone === r.senderPhone && o.amount === r.amount &&
        Math.abs(Number(o.createdAt || 0) - Number(r.createdAt || 0)) < 24 * 60 * 60 * 1000);
      return {
        id: r.id, uid: r.uid,
        fullName: clean(u.fullName || u.fullname || u.name, 100), username: clean(u.username, 40),
        userBanned: u.banned === true || u.status === 'banned', userFrozen: u.walletFrozen === true,
        network: r.network, senderPhone: r.senderPhone, amount: Number(r.amount || 0),
        payoutPercent: Number(r.payoutPercent || 0), expectedPayout: Number(r.expectedPayout || 0), fee: Number(r.fee || 0),
        receivingNumber: r.receivingNumber || '', reference: r.reference || null, status: r.status,
        createdAt: Number(r.createdAt || 0), updatedAt: Number(r.updatedAt || 0),
        receivedAmount: r.receivedAmount != null ? Number(r.receivedAmount) : null,
        creditedAmount: r.creditedAmount != null ? Number(r.creditedAmount) : null,
        reviewNote: clean(r.reviewNote, 300), rejectReason: clean(r.rejectReason, 300),
        reviewedByName: clean(r.reviewedByName, 80), reviewedAt: Number(r.reviewedAt || 0),
        possibleDuplicate: twin
      };
    });
    return { items, settings: await readCashSettings(), canEditSettings: actor.role === 'super_admin' };
  });

  route('/api/admin/airtime-cash/approve', async (req, b) => {
    const actor = await requireAdmin(req, 'airtimeCash');
    const id = clean(b.id, 60);
    if (!CASH_ID.test(id)) throw new Error('Invalid request ID.');
    const ref = db.ref(`${CASH_NODE}/${id}`);
    const initial = await val(`${CASH_NODE}/${id}`);
    if (!initial) throw new Error('Request not found.');
    // AUDIT FIX: nobody (including a Super Admin) may credit their own Airtime to Cash request.
    if (initial.uid === actor.uid) throw new Error('You cannot approve your own Airtime to Cash request. Ask another admin.');
    if (initial.status === 'credited') return { status: 'credited', alreadyCredited: true, credited: Number(initial.creditedAmount || 0) };

    const claimedAmount = Number(initial.amount);
    const received = b.receivedAmount === undefined || b.receivedAmount === null || b.receivedAmount === '' ? claimedAmount : Number(b.receivedAmount);
    if (!Number.isSafeInteger(received) || received < 1 || received > claimedAmount) {
      throw new Error(`Amount received must be a whole number, not more than ₦${claimedAmount.toLocaleString('en-NG')}.`);
    }
    const note = clean(b.note, 300);
    if (received !== claimedAmount && note.length < 5) throw new Error('Explain why the amount received is different from the amount claimed (at least 5 characters).');
    const percent = Number(initial.payoutPercent);
    if (!Number.isFinite(percent) || percent < 1 || percent > 100) throw new Error('This request has an invalid payout rate. Reject it and ask the user to submit again.');
    const payout = Math.floor(received * percent / 100);
    if (payout < 1) throw new Error('The payout would be less than ₦1.');

    const user = await val(`users/${initial.uid}`);
    if (!user) throw new Error('The user account no longer exists.');
    if (user.banned === true || user.status === 'banned') throw new Error('This account is banned. Reject the request instead.');
    if (user.walletFrozen === true) throw new Error('This wallet is frozen. Unfreeze it first, or reject the request.');

    // Only one admin can work on a request at a time. A request abandoned for 2 minutes can be taken over.
    const t0 = Date.now();
    const claim = await ref.transaction(cur => {
      if (cur === null) return cur; // first pass has no data yet: returning null makes Firebase retry with the real value
      if (cur.status === 'pending') return { ...cur, status: 'processing', processingBy: actor.uid, processingAt: t0, updatedAt: t0 };
      if (cur.status === 'processing' && t0 - Number(cur.processingAt || 0) > 120000) return { ...cur, processingBy: actor.uid, processingAt: t0, updatedAt: t0 };
      return;
    });
    if (!claim.committed) {
      const cur = await val(`${CASH_NODE}/${id}`);
      if (cur && cur.status === 'credited') return { status: 'credited', alreadyCredited: true, credited: Number(cur.creditedAmount || 0) };
      throw new Error(cur ? `This request is "${cur.status}" and cannot be credited now.` : 'Request not found.');
    }

    const claimKey = `airtimecash_${id}`;
    let credited = payout;
    try {
      // creditOnce guarantees the wallet is credited only once for this request, even if this route runs again.
      const { already } = await creditOnce(initial.uid, claimKey, payout);
      if (already) {
        const prior = await val(`users/${initial.uid}/adminRefundClaims/${claimKey}`);
        if (prior && Number(prior.amount) > 0) credited = Number(prior.amount);
      }
      const stamp = Date.now();
      await ref.update({
        status: 'credited', receivedAmount: received, creditedAmount: credited,
        reviewedBy: actor.uid, reviewedByName: clean(actor.name || 'Admin', 80), reviewedAt: stamp,
        reviewNote: note, updatedAt: stamp, processingBy: null, processingAt: null
      });

      const desc = `Airtime to Cash: ₦${received.toLocaleString('en-NG')} ${initial.network}`;
      const entry = { id: claimKey, type: 'airtime_to_cash', direction: 'credit', amount: credited, reference: id, description: desc, status: 'completed', createdAt: stamp };
      const results = await Promise.allSettled([
        db.ref(`walletLedger/${initial.uid}/${claimKey}`).set({ ...entry, adminUid: actor.uid }),
        db.ref(`users/${initial.uid}/transactions/${claimKey}`).set(entry),
        db.ref(`notifications/${initial.uid}/${claimKey}`).set({
          type: 'airtime_to_cash', amount: credited, read: false, createdAt: stamp,
          message: `Your Airtime to Cash request was approved. ₦${credited.toLocaleString('en-NG')} has been credited to your wallet.`
        }),
        writeAudit(actor, 'airtime_cash_credit', 'airtimeCash', id, note || 'Airtime received and verified.',
          { status: 'pending', claimedAmount }, { status: 'credited', received, credited, uid: initial.uid })
      ]);
      results.forEach((r, i) => { if (r.status === 'rejected') console.error('[AIRTIME-CASH] record', i, 'failed for', id, r.reason?.message); });
      sendPush(initial.uid, 'Airtime to Cash approved', `₦${credited.toLocaleString('en-NG')} has been credited to your wallet.`, '/wallet');
      return { status: 'credited', credited, received };
    } catch (e) {
      // Safe to put it back in the queue: a second attempt cannot credit twice (see creditOnce).
      await ref.transaction(cur => (cur === null) ? cur : (cur.status === 'processing' && cur.processingBy === actor.uid)
        ? { ...cur, status: 'pending', processingBy: null, processingAt: null, updatedAt: Date.now() } : undefined).catch(() => {});
      throw e;
    }
  });

  route('/api/admin/airtime-cash/reject', async (req, b) => {
    const actor = await requireAdmin(req, 'airtimeCash');
    const id = clean(b.id, 60);
    if (!CASH_ID.test(id)) throw new Error('Invalid request ID.');
    const reason = requireReason(b.reason, 5);
    const ref = db.ref(`${CASH_NODE}/${id}`);
    const stamp = Date.now();
    // AUDIT FIX: a request abandoned in "processing" for 2+ minutes (same rule as the approve takeover) can now be
    // rejected, but never if its wallet credit was already made.
    const existing = await val(`${CASH_NODE}/${id}`);
    if (existing && existing.uid && await val(`users/${existing.uid}/adminRefundClaims/airtimecash_${id}`)) {
      throw new Error('The wallet for this request was already credited, so it cannot be rejected. Open it and press Credit to finish it.');
    }
    const result = await ref.transaction(cur => {
      if (cur === null) return cur; // first pass has no data yet: Firebase retries with the real value
      const abandoned = cur.status === 'processing' && stamp - Number(cur.processingAt || 0) > 120000;
      if (cur.status !== 'pending' && !abandoned) return;
      return { ...cur, status: 'rejected', processingBy: null, processingAt: null, rejectReason: reason, reviewedBy: actor.uid, reviewedByName: clean(actor.name || 'Admin', 80), reviewedAt: stamp, updatedAt: stamp };
    });
    if (!result.committed) {
      const cur = await val(`${CASH_NODE}/${id}`);
      throw new Error(cur ? `This request is "${cur.status}" and cannot be rejected now.` : 'Request not found.');
    }
    const r = result.snapshot.val();
    await db.ref(`notifications/${r.uid}/airtimecash_${id}`).set({
      type: 'airtime_to_cash', read: false, createdAt: stamp,
      message: `Your Airtime to Cash request for ₦${Number(r.amount).toLocaleString('en-NG')} ${r.network} was not approved. Reason: ${reason}`
    }).catch(() => {});
    sendPush(r.uid, 'Airtime to Cash not approved', `Your request for ₦${Number(r.amount).toLocaleString('en-NG')} ${r.network} was not approved. Reason: ${reason}`, '/airtime');
    await writeAudit(actor, 'airtime_cash_reject', 'airtimeCash', id, reason, { status: 'pending' }, { status: 'rejected', uid: r.uid }).catch(e => console.error('[AIRTIME-CASH] audit failed', e.message));
    return { status: 'rejected' };
  });

  // Receiving numbers, rate and limits. Super Admin only; every change is logged.
  route('/api/admin/airtime-cash/settings', async (req, b) => {
    const actor = await requireAdmin(req);
    if (actor.role !== 'super_admin') throw new Error('Forbidden');
    const reason = clean(b.reason, 300) || 'Airtime to Cash settings updated.';
    const payoutPercent = Number(b.payoutPercent);
    const minAmount = Number(b.minAmount), maxAmount = Number(b.maxAmount);
    const dailyLimit = Number(b.dailyLimit), maxPending = Number(b.maxPending);
    if (!Number.isInteger(payoutPercent) || payoutPercent < 50 || payoutPercent > 100) throw new Error('The payout rate must be a whole number from 50 to 100 (the percentage the user receives).');
    if (!Number.isInteger(minAmount) || minAmount < 50) throw new Error('The minimum amount must be at least ₦50.');
    if (!Number.isInteger(maxAmount) || maxAmount < minAmount || maxAmount > 1000000) throw new Error('The maximum amount must be at least the minimum, and not more than ₦1,000,000.');
    if (!Number.isInteger(dailyLimit) || dailyLimit < maxAmount) throw new Error('The daily limit must be at least the maximum amount.');
    if (!Number.isInteger(maxPending) || maxPending < 1 || maxPending > 20) throw new Error('Waiting requests per user must be from 1 to 20.');

    const networks = {};
    for (const net of CASH_NETWORKS) {
      const n = (b.networks && b.networks[net]) || {};
      const number = String(n.number || '').replace(/\s+/g, '');
      const enabled = n.enabled === true;
      if (number && !/^0\d{10}$/.test(number)) throw new Error(`The ${net} number must be 11 digits starting with 0.`);
      if (enabled && !number) throw new Error(`Enter the ${net} receiving number before turning ${net} on.`);
      networks[net] = { enabled, number };
    }
    const enabled = b.enabled === true;
    if (enabled && !Object.values(networks).some(n => n.enabled)) throw new Error('Turn on at least one network before enabling Airtime to Cash.');

    const before = await readCashSettings();
    const next = { enabled, payoutPercent, minAmount, maxAmount, dailyLimit, maxPending, networks, updatedAt: Date.now(), updatedBy: actor.uid };
    await db.ref('serviceCatalog/airtimeToCash').set(next);
    await writeAudit(actor, 'airtime_cash_settings', 'airtimeCash', 'settings', reason, before, { enabled, payoutPercent, minAmount, maxAmount, dailyLimit, maxPending, networks });
    return { settings: await readCashSettings() };
  });


  // ---------- Rules test console (Super Admin only; temporary test accounts) ----------
  const RT = { user: 'rulestest_user', admin: 'rulestest_admin', super: 'rulestest_super', other: 'rulestest_other' };
  const rtSuper = async req => {
    const actor = await requireAdmin(req);
    if (actor.role !== 'super_admin') throw new Error('Forbidden');
    return actor;
  };
  const rtCleanup = async () => {
    const updates = { [`admins/${RT.admin}`]: null, [`admins/${RT.super}`]: null };
    Object.values(RT).forEach(uid => { updates[`users/${uid}`] = null; });
    await db.ref().update(updates);
    await Promise.all(Object.values(RT).map(uid => admin.auth().deleteUser(uid).catch(() => {})));
  };

  route('/api/admin/rules-test/session', async req => {
    const actor = await rtSuper(req);
    await rtCleanup();
    const now = Date.now();
    await db.ref().update({
      [`admins/${RT.admin}`]: { role: 'normal_admin', status: 'active', name: 'Rules test admin', permissions: { support: true }, rulesTest: true, createdAt: now },
      [`admins/${RT.super}`]: { role: 'super_admin', status: 'active', name: 'Rules test super admin', rulesTest: true, createdAt: now },
      // Same shape as a real signup record, so the tests run against a realistic account.
      [`users/${RT.user}`]: { uid: RT.user, fullName: 'Rules test user', username: RT.user, email: RT.user + '@rulestest.invalid', phone: '', role: 'student', skill: '', walletBalance: 0, pendingBalance: 0, xp: 0, quizStreak: 0, profilePic: '', joinedAt: now },
      [`users/${RT.other}`]: { uid: RT.other, fullName: 'Rules test other', username: RT.other, email: RT.other + '@rulestest.invalid', phone: '', role: 'student', skill: '', walletBalance: 0, pendingBalance: 0, xp: 0, quizStreak: 0, profilePic: '', joinedAt: now }
    });
    const accounts = {};
    for (const r of ['user', 'admin', 'super']) accounts[r] = { uid: RT[r], token: await admin.auth().createCustomToken(RT[r]) };
    await writeAudit(actor, 'rules_test_start', 'platform', 'rules-test', 'Rules test console started');
    return { accounts, other: RT.other };
  });

  route('/api/admin/rules-test/cleanup', async req => {
    const actor = await rtSuper(req);
    await rtCleanup();
    await writeAudit(actor, 'rules_test_cleanup', 'platform', 'rules-test', 'Rules test accounts removed');
    return {};
  });

  route('/api/admin/rules-test/lookup', async (req, b) => {
    const actor = await rtSuper(req);
    const q = clean(b.query, 200);
    if (!q) throw new Error('Enter an email, username or uid.');
    let user = null;
    if (q.indexOf('@') > 0) {
      user = await admin.auth().getUserByEmail(q).catch(() => null);
    } else {
      user = await admin.auth().getUser(q).catch(() => null);
      if (!user) {
        const uname = q.toLowerCase().replace(/^@/, '');
        if (/^[a-z0-9_]{3,24}$/.test(uname)) {
          const uid = await val(`usernameIndex/${uname}`);
          if (typeof uid === 'string') user = await admin.auth().getUser(uid).catch(() => null);
        }
      }
    }
    if (!user) throw new Error('No account found for that email, username or uid.');
    const raw = await val(`admins/${user.uid}`);
    const rec = raw && raw !== true ? raw : null;
    await writeAudit(actor, 'rules_test_lookup', 'user', user.uid, 'Rules test account lookup');
    return {
      uid: user.uid, email: user.email || null, disabled: !!user.disabled,
      role: raw === true ? 'super_admin' : (rec && rec.role) || null,
      status: (rec && rec.status) || null, permissions: (rec && rec.permissions) || {}
    };
  });

}
