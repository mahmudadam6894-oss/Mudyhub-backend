// support-routes.js — one support system for MudyHub: platform and True Connection.
// Members:  POST /api/support/categories, /create, /mine, /reply, /close
// Staff:    POST /api/admin/support/tickets, /staff-reply, /status   (permission: support; every action is audited)
// Tickets saved by the older support form (single "message" field, status "pending") still show.
// Register from server.js:  registerSupport({ app, db, authenticatedUid, requireAdmin, writeAudit });
import { presignRead, headObject, r2Configured } from './r2-storage.js';

const CATEGORIES = {
  scam_report: 'Report scam, fraud or abuse',
  withdrawal: 'Wallet or withdrawal issue',
  task_verification: 'Task verification query',
  account: 'Sign-in and account and security',
  general: 'General support',
  verification: 'Identity verification',
  wallet: 'Wallet and payments',
  earning: 'Earning Hub and tasks',
  feed: 'Feed and posts',
  reels: 'Reels',
  status: 'Status updates',
  campus: 'Campus',
  football: 'Football Zone',
  other: 'Something else',
  'tc-profile': 'True Connection: profile and photos',
  'tc-matching': 'True Connection: matching',
  'tc-chat': 'True Connection: chat',
  'tc-safety': 'True Connection: safety or abuse'
};
const STATUSES = ['open', 'answered', 'closed'];
const LEGACY = { pending: 'open', resolved: 'closed' };
const DAY = 24 * 60 * 60 * 1000;
const SHOT_MAX_BYTES = 5 * 1024 * 1024;

const areaOf = c => (String(c || '').startsWith('tc-') ? 'true-connection' : 'platform');
const normStatus = s => LEGACY[s] || (STATUSES.includes(s) ? s : 'open');
const clean = (v, max) => String(v || '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max);

export default function registerSupport({ app, db, authenticatedUid, requireAdmin, writeAudit }) {
  const fail = (status, message) => Object.assign(new Error(message), { status });
  const sendMember = (res, e) => {
    if (!e.status) console.error('[support]', e.message);
    return res.status(e.status || 500).json({ ok: false, error: e.status ? e.message : 'Something went wrong. Please try again later.' });
  };
  const sendStaff = (res, e) => res.status(e.message === 'Forbidden' ? 403 : 401).json({ ok: false, error: e.message === 'Forbidden' ? 'Not allowed.' : 'Sign in again.' });

  // Messages in the new format; older tickets have one "message" field, which becomes the first message.
  const threadOf = t => {
    const list = Object.entries(t.messages || {})
      .map(([id, m]) => ({ id, from: m.from, text: m.text, at: m.at || 0, uid: m.uid || '' }))
      .sort((a, b) => a.at - b.at);
    if (!list.length && t.message) return [{ id: 'legacy', from: 'member', text: String(t.message).slice(0, 2000), at: t.timestamp || t.createdAt || 0, uid: t.uid || '' }];
    return list;
  };
  const ticketView = (id, t, withUid) => ({
    id, subject: t.subject || '', category: t.category || 'other', categoryLabel: CATEGORIES[t.category] || 'Other',
    area: t.area || areaOf(t.category), status: normStatus(t.status), ref: t.ref || '', contactHandle: t.contactHandle || '',
    createdAt: t.createdAt || t.timestamp || 0, updatedAt: t.updatedAt || t.createdAt || t.timestamp || 0,
    messages: threadOf(t), screenshotKey: t.screenshotKey || '',
    ...(withUid ? { uid: t.uid || '', userName: t.userName || t.name || '', email: t.email || '' } : {})
  });
  // Adds a short-lived preview link for an attached screenshot, and removes the stored key from the response.
  const withScreenshots = async list => Promise.all(list.map(async t => {
    const { screenshotKey, ...rest } = t;
    const screenshotUrl = screenshotKey && r2Configured() ? await presignRead(screenshotKey, 300).catch(() => '') : '';
    return { ...rest, screenshotUrl };
  }));
  async function ownTicket(uid, id) {
    const t = (await db.ref(`supportTickets/${clean(id, 128)}`).once('value')).val();
    if (!t || t.uid !== uid) throw fail(404, 'Ticket not found.');
    return { id: clean(id, 128), ...t };
  }

  // ---------- members ----------
  app.post('/api/support/categories', async (req, res) => {
    try {
      await authenticatedUid(req);
      return res.json({ ok: true, categories: Object.entries(CATEGORIES).map(([id, label]) => ({ id, label, area: areaOf(id) })) });
    } catch (e) { return sendMember(res, e); }
  });

  app.post('/api/support/create', async (req, res) => {
    try {
      const uid = await authenticatedUid(req);
      const b = req.body || {};
      const category = String(b.category || '');
      if (!CATEGORIES[category]) throw fail(400, 'Choose what your question is about.');
      const subject = clean(b.subject, 80);
      const text = clean(b.message, 2000);
      if (subject.length < 4) throw fail(400, 'Add a short subject (at least 4 characters).');
      if (text.length < 10) throw fail(400, 'Describe your problem (at least 10 characters).');

      // Optional screenshot: uploaded to private storage first; the server checks it is really there.
      let screenshotKey = '';
      if (b.screenshotKey) {
        const key = String(b.screenshotKey);
        if (!new RegExp(`^support/${uid}/[A-Za-z0-9_.-]+\\.(jpg|jpeg|png)$`).test(key)) throw fail(400, 'Upload the screenshot again.');
        if (r2Configured()) {
          const head = await headObject(key).catch(() => null);
          if (!head) throw fail(400, 'Your screenshot was not received. Please upload it again.');
          if (Number(head.ContentLength || head.size || 0) > SHOT_MAX_BYTES) throw fail(400, 'That screenshot is too large. Use one under 5 MB.');
        }
        screenshotKey = key;
      }

      const mine = Object.values((await db.ref('supportTickets').orderByChild('uid').equalTo(uid).once('value')).val() || {});
      if (mine.filter(t => normStatus(t.status) !== 'closed').length >= 5) throw fail(429, 'You have 5 open tickets. Wait for replies or close one first.');
      if (mine.filter(t => (t.createdAt || t.timestamp || 0) > Date.now() - DAY).length >= 5) throw fail(429, 'You can open up to 5 tickets a day.');

      const ticket = db.ref('supportTickets').push();
      const now = Date.now();
      await ticket.set({
        uid, userName: clean(b.userName, 60), category, area: areaOf(category), subject, ref: clean(b.ref, 80),
        contactHandle: clean(b.contactHandle, 80), screenshotKey,
        status: 'open', createdAt: now, updatedAt: now,
        messages: { m1: { from: 'member', uid, text, at: now } }
      });
      return res.json({ ok: true, id: ticket.key });
    } catch (e) { return sendMember(res, e); }
  });

  app.post('/api/support/mine', async (req, res) => {
    try {
      const uid = await authenticatedUid(req);
      const snap = await db.ref('supportTickets').orderByChild('uid').equalTo(uid).limitToLast(50).once('value');
      const views = Object.entries(snap.val() || {}).map(([id, t]) => ticketView(id, t, false)).sort((a, b) => b.updatedAt - a.updatedAt);
      return res.json({ ok: true, tickets: await withScreenshots(views) });
    } catch (e) { return sendMember(res, e); }
  });

  app.post('/api/support/reply', async (req, res) => {
    try {
      const uid = await authenticatedUid(req);
      const text = clean((req.body || {}).message, 2000);
      if (text.length < 2) throw fail(400, 'Write your reply.');
      const t = await ownTicket(uid, (req.body || {}).ticketId);
      const now = Date.now();
      await db.ref(`supportTickets/${t.id}/messages`).push({ from: 'member', uid, text, at: now });
      await db.ref(`supportTickets/${t.id}`).update({ status: 'open', updatedAt: now });
      return res.json({ ok: true });
    } catch (e) { return sendMember(res, e); }
  });

  app.post('/api/support/close', async (req, res) => {
    try {
      const uid = await authenticatedUid(req);
      const t = await ownTicket(uid, (req.body || {}).ticketId);
      await db.ref(`supportTickets/${t.id}`).update({ status: 'closed', updatedAt: Date.now() });
      return res.json({ ok: true });
    } catch (e) { return sendMember(res, e); }
  });

  // ---------- staff ----------
  app.post('/api/admin/support/tickets', async (req, res) => {
    try {
      await requireAdmin(req, 'support');
      const b = req.body || {};
      const status = STATUSES.includes(b.status) ? b.status : null;
      const area = ['platform', 'true-connection'].includes(b.area) ? b.area : null;
      const snap = await db.ref('supportTickets').orderByChild('createdAt').limitToLast(300).once('value');
      const views = Object.entries(snap.val() || {}).map(([id, t]) => ticketView(id, t, true))
        .filter(t => (!status || t.status === status) && (!area || t.area === area))
        .sort((a, b2) => b2.updatedAt - a.updatedAt);
      return res.json({ ok: true, tickets: await withScreenshots(views) });
    } catch (e) { return sendStaff(res, e); }
  });

  app.post('/api/admin/support/staff-reply', async (req, res) => {
    try {
      const actor = await requireAdmin(req, 'support');
      const b = req.body || {};
      const text = clean(b.message, 2000);
      if (text.length < 2) throw fail(400, 'Write a reply.');
      const id = clean(b.ticketId, 128);
      const before = (await db.ref(`supportTickets/${id}`).once('value')).val();
      if (!before) throw fail(404, 'Ticket not found.');
      const now = Date.now();
      const next = b.close === true ? 'closed' : 'answered';
      await db.ref(`supportTickets/${id}/messages`).push({ from: 'staff', uid: actor.uid, text, at: now });
      await db.ref(`supportTickets/${id}`).update({ status: next, updatedAt: now, lastStaffUid: actor.uid });
      await writeAudit(actor, 'support_staff_reply', 'supportTicket', id, '', { status: normStatus(before.status) }, { status: next });
      return res.json({ ok: true });
    } catch (e) { return e.status ? res.status(e.status).json({ ok: false, error: e.message }) : sendStaff(res, e); }
  });

  app.post('/api/admin/support/status', async (req, res) => {
    try {
      const actor = await requireAdmin(req, 'support');
      const b = req.body || {};
      const id = clean(b.ticketId, 128);
      if (!STATUSES.includes(b.status)) throw fail(400, 'Choose open, answered or closed.');
      const before = (await db.ref(`supportTickets/${id}`).once('value')).val();
      if (!before) throw fail(404, 'Ticket not found.');
      await db.ref(`supportTickets/${id}`).update({ status: b.status, updatedAt: Date.now() });
      await writeAudit(actor, 'support_status', 'supportTicket', id, '', { status: normStatus(before.status) }, { status: b.status });
      return res.json({ ok: true });
    } catch (e) { return e.status ? res.status(e.status).json({ ok: false, error: e.message }) : sendStaff(res, e); }
  });
}
