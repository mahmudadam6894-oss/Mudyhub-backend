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
