// MudyHub - permanent account deletion (Super Admin only).
//
// Register it in server.js, next to registerAdminV1:
//   import registerAdminUserDelete from './admin-user-delete-routes.js';
//   registerAdminUserDelete({ app, admin, db, requireAdmin, writeAudit, adminResponseError });
//
// Two steps:
//   POST /api/admin/user/delete-preview { uid }            -> shows what would be removed (changes nothing)
//   POST /api/admin/user/delete { uid, reason, confirm }   -> removes it (confirm must be "DELETE")
//
// This is permanent. Nothing is kept in the data trash. Only a small audit entry stays (user ID, who, when,
// counts and the wallet balance at that moment), with no personal details.

export default function registerAdminUserDelete({ app, admin, db, requireAdmin, writeAudit, adminResponseError }) {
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
