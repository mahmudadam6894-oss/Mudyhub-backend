// message-notify-routes.js
// After a chat message is saved, chat.js calls POST /api/notify/message.
// This writes a notification for every recipient (shows in Alerts + pops up on screen)
// and sends a phone push. It verifies everything itself, so a user cannot fake
// notifications for messages they did not send.
import { sendPush } from './push.js';

const now = () => Date.now();
const clip = (v, n) => String(v ?? '').trim().slice(0, n);

function previewOf(m) {
  if (m.deletedForAll) return '';
  if (m.type === 'announcement') return '📢 ' + clip(m.text, 110);
  if (m.type === 'event') return '📅 ' + clip(m.text, 110);
  if (m.type === 'poll') return '📊 ' + clip(m.poll && m.poll.q, 80);
  if (m.mediaType === 'voice') return '🎤 Voice note';
  if (m.mediaType === 'audio') return '🎵 Audio';
  if (m.mediaType === 'doc') return '📎 ' + clip(m.fileName || 'Document', 60);
  if (m.mediaType === 'video') return '🎥 ' + clip(m.text || 'Video', 80);
  if (m.mediaType === 'img') return '📷 ' + clip(m.text || 'Photo', 80);
  if (m.voiceNote) return '🎤 Voice note';
  if (m.audioUrl) return '🎵 Audio';
  if (m.fileUrl) return '📎 ' + clip(m.fileName || 'Document', 60);
  if (m.videoUrl) return '🎥 ' + clip(m.text || 'Video', 80);
  if (m.imageUrl) return '📷 ' + clip(m.text || 'Photo', 80);
  return clip(m.text, 120);
}

export function registerMessageNotify({ app, db, authenticatedUid }) {
  if (!app || !db || typeof authenticatedUid !== 'function') throw new Error('Message notify dependencies missing.');

  // Tells group admins about a join request or a report. Both must really exist.
  app.post('/api/notify/group-admins', async (req, res) => {
    try {
      const uid = await authenticatedUid(req);
      const chatId = clip(req.body?.chatId, 200), id = clip(req.body?.id, 100), kind = req.body?.kind === 'report' ? 'report' : 'request';
      if (!/^[A-Za-z0-9_\-]+$/.test(chatId) || (kind === 'report' && !/^[A-Za-z0-9_\-]+$/.test(id))) return res.status(400).json({ ok: false, error: 'Invalid request.' });
      const g = (await db.ref(`groups/${chatId}`).once('value')).val();
      const item = (await db.ref(kind === 'report' ? `chatReports/${chatId}/${id}` : `groups/${chatId}/joinRequests/${uid}`).once('value')).val();
      if (!g || !item || (kind === 'report' && item.by !== uid)) return res.status(403).json({ ok: false, error: 'Nothing to report.' });
      const admins = Object.keys(g.members || {}).filter(u => u !== uid && (u === g.creatorId || g.admins?.[u] === true));
      const title = clip(g.name || 'Group', 60);
      const text = kind === 'report' ? 'A message was reported. Open group info to review it.' : `${clip(item.name || 'Someone', 50)} asked to join.`;
      const link = `chat.html?chatId=${encodeURIComponent(chatId)}&uid=group`;
      await Promise.all(admins.map(async a => {
        const nref = db.ref(`notifications/${a}/grp_${kind}_${chatId}_${uid}`);
        const prior = (await nref.once('value')).val();
        if (prior && now() - prior.createdAt < 10 * 60 * 1000) return; // no flooding
        await nref.set({ type: 'message', title, message: text, link, chatId, senderId: uid, read: false, createdAt: now() });
        sendPush(a, title, text, '/' + link);
      }));
      return res.json({ ok: true });
    } catch (e) {
      const status = e?.message === 'Unauthorized' ? 401 : 500;
      if (status === 500) console.error('[ADMIN-NOTIFY]', e?.message || e);
      return res.status(status).json({ ok: false, error: 'Could not send notification.' });
    }
  });

  app.post('/api/notify/message', async (req, res) => {
    try {
      const uid = await authenticatedUid(req);
      const chatId = clip(req.body?.chatId, 200);
      const messageId = clip(req.body?.messageId, 100);
      if (!/^[A-Za-z0-9_\-]+$/.test(chatId) || !/^[A-Za-z0-9_\-]+$/.test(messageId)) {
        return res.status(400).json({ ok: false, error: 'Invalid message.' });
      }

      const m = (await db.ref(`messages/${chatId}/${messageId}`).once('value')).val();
      if (!m || m.senderId !== uid) return res.status(403).json({ ok: false, error: 'Not your message.' });
      if (now() - Number(m.createdAt || 0) > 10 * 60 * 1000) return res.json({ ok: true, skipped: 'old' });

      // Work out who should be told, and make sure the sender belongs to this chat.
      let recipients = [], kind = 'dm', title = '';
      const g = (await db.ref(`groups/${chatId}`).once('value')).val();
      if (g) {
        const members = Object.keys(g.members || {});
        if (!members.includes(uid)) return res.status(403).json({ ok: false, error: 'Not a member.' });
        recipients = members.filter(x => x !== uid);
        kind = 'group'; title = clip(g.name || g.groupName || 'Group', 60);
      } else if (chatId.startsWith('tc_')) {
        const c = (await db.ref(`trueConnections/${chatId.slice(3)}`).once('value')).val();
        const p = c && c.participants ? Object.keys(c.participants).filter(k => c.participants[k] === true) : [];
        if (!c || c.status !== 'active' || !p.includes(uid)) return res.status(403).json({ ok: false, error: 'Chat not active.' });
        recipients = p.filter(x => x !== uid);
        kind = 'tc';
      } else {
        const parts = chatId.split('_');
        if (parts.length !== 2 || !parts.includes(uid)) return res.status(403).json({ ok: false, error: 'Not your chat.' });
        recipients = parts.filter(x => x !== uid);
      }
      recipients = recipients.slice(0, 300);

      const senderName = clip(m.senderName || 'Someone', 50);
      const body = previewOf(m);
      if (!body && !m.imageUrl) return res.json({ ok: true, sent: 0 });

      let sent = 0;
      await Promise.all(recipients.map(async r => {
        try {
          if (kind !== 'group') {
            const blocked = (await db.ref(`blocks/${r}/${uid}`).once('value')).val() === true;
            if (blocked) return;
          }
          // Mute: announcements, events and mentions still get through unless muted completely.
          const pref = (await db.ref(`userChats/${r}/${chatId}`).once('value')).val() || {};
          if (pref.muted && (!pref.mutedUntil || pref.mutedUntil > now())) {
            const important = m.type === 'announcement' || m.type === 'event' || m.mentionAll || !!(m.mentions && m.mentions[r]);
            if (!important || pref.muteAll) return;
          }
          const key = `msg_${chatId}`;
          const heading = kind === 'tc' ? 'Private message' : kind === 'group' ? title : senderName;
          const text = kind === 'group' ? `${senderName}: ${body}` : body;
          const link = `chat.html?chatId=${encodeURIComponent(chatId)}&uid=${kind === 'group' ? 'group' : encodeURIComponent(uid)}`;
          const nref = db.ref(`notifications/${r}/${key}`);
          // One notification per chat (latest message), and never twice for the same message.
          const prior = (await nref.once('value')).val();
          if (prior && prior.messageId === messageId) return;
          await nref.set({
            type: 'message', title: heading, message: text, link, chatId,
            messageId, senderId: uid, read: false, createdAt: now()
          });
          sendPush(r, heading, text, '/' + link);
          sent++;
        } catch (e) { console.error('[MSG-NOTIFY]', e?.message); }
      }));
      return res.json({ ok: true, sent });
    } catch (e) {
      const status = e?.message === 'Unauthorized' ? 401 : 500;
      if (status === 500) console.error('[MSG-NOTIFY]', e?.message || e);
      return res.status(status).json({ ok: false, error: status === 401 ? 'Unauthorized' : 'Could not send notification.' });
    }
  });
}
export default registerMessageNotify;
