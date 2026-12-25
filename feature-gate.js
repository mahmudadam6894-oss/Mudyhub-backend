// feature-gate.js — Super Admin feature switches, enforced on the server.
// Register in server.js BEFORE any user route.
const LABELS = {"earning": "Earning Hub tasks", "promote": "Promote", "jobs": "Jobs", "business": "Business", "rewards": "Rewards", "topup": "Wallet top-up", "withdraw": "Withdrawals", "data": "Buy data", "airtime": "Buy airtime", "airtimeCash": "Airtime to Cash", "campus": "Campus", "siwes": "SIWES report maker", "ai": "Mudy AI", "feed": "Feed", "reels": "Reels", "status": "Status", "chat": "Chat", "connect": "True Connection", "news": "News", "football": "Football", "verification": "Verification", "support": "Support"};
const LEGACY = {"earning": "earningHubEnabled", "jobs": "jobsEnabled", "campus": "campusEnabled", "ai": "aiEnabled", "feed": "socialEnabled", "reels": "socialEnabled", "status": "socialEnabled", "chat": "socialEnabled"};

// Admin routes, payment webhooks, top-up verification, cancellations/refunds and history are deliberately not listed.
const ROUTES = [
  [/^\/api\/tasks\/submit$/, 'earning'],
  [/^\/api\/promote\/create$/, 'promote'],
  [/^\/api\/jobs\/(apply|applicant\/decide)$/, 'jobs'],
  [/^\/api\/business\/(register|jobs\/create)$/, 'business'],
  [/^\/api\/business\/jobs\/apply$/, 'jobs'],
  [/^\/api\/rewards\//, 'rewards'],
  [/^\/api\/create-topup-intent$/, 'topup'],
  [/^\/api\/(withdraw|payout-account\/(resolve|save))$/, 'withdraw'],
  [/^\/api\/data-airtime\/data\/purchase$/, 'data'],
  [/^\/api\/data-airtime\/airtime\/purchase$/, 'airtime'],
  [/^\/api\/airtime-cash\/request$/, 'airtimeCash'],
  [/^\/api\/(quiz|guides\/buy)$/, 'campus'],
  [/^\/api\/siwes$/, 'campus'],
  [/^\/api\/siwes$/, 'siwes'],
  [/^\/api\/generate$/, 'ai'],
  [/^\/api\/reels$/, 'reels'],
  [/^\/api\/notify\/message$/, 'chat'],
  [/^\/api\/news$/, 'news'],
  [/^\/api\/football\//, 'football'],
  [/^\/api\/verification\/submit$/, 'verification'],
  [/^\/api\/support\/(create|reply)$/, 'support']
];

function isOn(s, key) {
  const own = s.features ? s.features[key] : undefined;
  if (own !== undefined) return own !== false;
  return !(LEGACY[key] && s.featureFlags && s.featureFlags[LEGACY[key]] === false);
}

export default function registerFeatureGate({ app, db, requireAdmin, writeAudit, adminResponseError }) {
  // Records server failures. Only the route and status are kept, never request data.
  app.use((req, res, next) => {
    res.on('finish', () => {
      if (res.statusCode >= 500 && res.statusCode !== 503) {
        db.ref('errorLog').push({ path: req.path.slice(0, 120), status: res.statusCode, at: Date.now() }).catch(() => {});
      }
    });
    next();
  });

  app.use(async (req, res, next) => {
    if (req.method === 'OPTIONS') return next();
    const path = req.path.toLowerCase().replace(/\/+$/, '');
    const keys = ROUTES.filter(([re]) => re.test(path)).map(([, key]) => key);
    if (!keys.length) return next();
    try {
      const settings = (await db.ref('platformSettings').once('value')).val() || {};
      const off = keys.find(k => !isOn(settings, k));
      if (!off) return next();
      const actor = await requireAdmin(req).catch(() => null);
      if (actor?.role === 'super_admin') return next();
      return res.status(503).json({ ok: false, code: 'FEATURE_OFF', error: `${LABELS[off]} is switched off for now.` });
    } catch (e) {
      console.error('[feature-gate]', e.message);
      return res.status(503).json({ ok: false, error: 'Please try again in a moment.' });
    }
  });

  app.post('/api/admin/feature', async (req, res) => {
    try {
      const actor = await requireAdmin(req);
      if (actor.role !== 'super_admin') throw new Error('Forbidden');
      const key = String(req.body?.key || ''), enabled = req.body?.enabled;
      // True Connection keeps its own existing switch (platformSettings/trueConnectionEnabled).
      if (!Object.prototype.hasOwnProperty.call(LABELS, key) || key === 'connect' || typeof enabled !== 'boolean') throw new Error('Unknown feature.');
      const patch = { [`features/${key}`]: enabled, updatedAt: Date.now(), updatedBy: actor.uid };
      // Keep the old flag in step for pages that still read it (the shared social flag is left alone).
      if (LEGACY[key] && LEGACY[key] !== 'socialEnabled') patch[`featureFlags/${LEGACY[key]}`] = enabled;
      await db.ref('platformSettings').update(patch);
      await writeAudit(actor, enabled ? 'feature_on' : 'feature_off', 'feature', key, '', null, { enabled });
      return res.json({ ok: true });
    } catch (e) { return adminResponseError(res, e); }
  });
}
