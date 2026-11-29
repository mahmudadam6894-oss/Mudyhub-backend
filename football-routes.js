// football-routes.js — Football Zone V1.2 backend.
// Football data comes from API-Football (key on Render: FOOTBALL_API_KEY). Results are cached so many visitors share one request.
// Member data (favourites, match chat, fan posts) is stored by the server only; the browser never writes football nodes directly.
import { headObject, deleteObject, r2Configured } from './r2-storage.js';

const DAY = 24 * 60 * 60 * 1000;
const LIVE = ['1H', '2H', 'HT', 'ET', 'BT', 'P', 'LIVE', 'INT'];
const DONE = ['FT', 'AET', 'PEN'];
const KINDS = ['general', 'victory', 'defeat', 'prediction', 'banter'];
const STAT_LABELS = ['Ball Possession', 'Total Shots', 'Shots on Goal', 'Corner Kicks', 'Fouls', 'Yellow Cards', 'Red Cards', 'Offsides'];
const HIDE_AFTER_REPORTS = 3;
const cache = new Map();   // key -> { at, value }

const isoDate = t => new Date(t).toISOString().slice(0, 10);
const leagueKey = name => String(name || '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 80);
const clean = (v, max) => String(v || '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max);
const num = v => (typeof v === 'number' && isFinite(v) ? v : -1);

async function cached(key, ttlMs, loader) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < ttlMs) return hit.value;
  const value = await loader();
  cache.set(key, { at: Date.now(), value });
  return value;
}

export default function registerFootball({ app, db, authenticatedUid }) {
  const fail = (status, message) => Object.assign(new Error(message), { status });
  const send = (res, e) => {
    if (!e.status) console.error('[football]', e.message);
    return res.status(e.status || 500).json({ ok: false, error: e.status ? e.message : 'Something went wrong. Please try again.' });
  };
  const apiGet = async path => {
    // Trim spaces and stray quote marks that often get pasted into environment variables.
    const key = String(process.env.FOOTBALL_API_KEY || '').trim().replace(/^["']|["']$/g, '');
    if (!key) throw fail(503, 'Football data is not set up yet. Please check back soon.');
    let r;
    try { r = await fetch(`https://v3.football.api-sports.io${path}`, { headers: { 'x-apisports-key': key } }); }
    catch (err) { console.error('[football] Could not reach API-Football:', err.message); throw fail(502, 'Football data is unavailable right now. Please try again later.'); }
    if (!r.ok) { console.error('[football] API-Football HTTP status', r.status, 'for', path); throw fail(502, 'Football data is unavailable right now. Please try again later.'); }
    const b = await r.json().catch(() => ({}));
    if (b.errors && Object.keys(b.errors).length) { console.error('[football] API-Football returned errors:', JSON.stringify(b.errors)); throw fail(502, 'Football data is unavailable right now. Please try again later.'); }
    return b.response || [];
  };
  const memberName = async uid => {
    const u = (await db.ref(`users/${uid}`).once('value')).val() || {};
    return { name: u.username ? `@${u.username}` : (u.fullName || u.fullname || 'Member'), avatar: avatarOf(u.avatarUrl) };
  };
  const avatarOf = a => (typeof a === 'string' && a.startsWith('/api/avatar/') ? `https://mudyhub-backend-1.onrender.com${a}` : (typeof a === 'string' ? a : ''));
  async function rateLimit(path, uid, windowMs, max, message) {
    const list = Object.values((await db.ref(`${path}/${uid}`).once('value')).val() || {}).filter(t => Number(t) > Date.now() - windowMs);
    if (list.length >= max) throw fail(429, message);
    await db.ref(`${path}/${uid}`).push(Date.now());
  }

  // ---------- fixtures (today and the next two days) ----------
  const mapTeam = t => ({ id: (t && t.id) || 0, name: (t && t.name) || '', logo: (t && t.logo) || '' });
  const mapFixture = f => ({
    id: f.fixture && f.fixture.id,
    kickoff: f.fixture && f.fixture.date,
    status: (f.fixture && f.fixture.status && f.fixture.status.short) || 'NS',
    minute: (f.fixture && f.fixture.status && f.fixture.status.elapsed) || null,
    league: (f.league && f.league.name) || '', country: (f.league && f.league.country) || '',
    leagueId: (f.league && f.league.id) || 0, season: (f.league && f.league.season) || 0,
    leagueLogo: (f.league && f.league.logo) || '',
    home: mapTeam(f.teams && f.teams.home), away: mapTeam(f.teams && f.teams.away),
    homeGoals: f.goals ? f.goals.home : null, awayGoals: f.goals ? f.goals.away : null
  });

  app.post('/api/football/fixtures', async (req, res) => {
    try {
      await authenticatedUid(req);
      const date = String((req.body || {}).date || isoDate(Date.now()));
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw fail(400, 'Choose a valid date.');
      if (date < isoDate(Date.now()) || date > isoDate(Date.now() + 2 * DAY)) throw fail(400, 'You can view matches for today and the next two days.');
      const matches = await cached(`fixtures:${date}`, 10 * 60 * 1000, async () =>
        (await apiGet(`/fixtures?date=${date}&timezone=Africa/Lagos`)).map(mapFixture).sort((a, b) => String(a.kickoff).localeCompare(String(b.kickoff))));
      return res.json({ ok: true, date, matches });
    } catch (e) { return send(res, e); }
  });

  // ---------- match page: summary, lineups, stats ----------
  app.post('/api/football/match', async (req, res) => {
    try {
      await authenticatedUid(req);
      const id = Number((req.body || {}).matchId);
      if (!Number.isInteger(id)) throw fail(400, 'Choose a match.');
      const status = String((req.body || {}).status || 'NS');
      const ttl = LIVE.includes(status) ? 60 * 1000 : DONE.includes(status) ? 60 * 60 * 1000 : 30 * 60 * 1000;
      const [fx] = await cached(`m:fx:${id}`, ttl, () => apiGet(`/fixtures?id=${id}`));
      const events = await cached(`m:ev:${id}`, ttl, () => apiGet(`/fixtures/events?fixture=${id}`));
      const lineupsRaw = await cached(`m:lu:${id}`, ttl, () => apiGet(`/fixtures/lineups?fixture=${id}`));
      const statsRaw = await cached(`m:st:${id}`, ttl, () => apiGet(`/fixtures/statistics?fixture=${id}`));
      const homeId = fx && fx.teams && fx.teams.home ? fx.teams.home.id : 0;
      const awayId = fx && fx.teams && fx.teams.away ? fx.teams.away.id : 0;

      const side = teamId => (teamId === homeId ? 'home' : 'away');
      const kindOf = e => {
        const d = String(e.detail || '').toLowerCase();
        if (e.type === 'Goal') return d.includes('penalty') && d.includes('miss') ? 'penmiss' : d.includes('own') ? 'owngoal' : d.includes('penalty') ? 'pen' : 'goal';
        if (e.type === 'Card') return d.includes('red') || d.includes('second') ? 'red' : 'yellow';
        if (e.type === 'subst') return 'sub';
        if (e.type === 'Var') return 'var';
        return 'other';
      };
      const evs = events.map(e => ({
        min: (e.time && e.time.elapsed) || 0, extra: (e.time && e.time.extra) || 0,
        side: side(e.team && e.team.id), kind: kindOf(e),
        player: (e.player && e.player.name) || '', assist: (e.assist && e.assist.name) || '', detail: e.detail || ''
      }));

      const lu = Object.fromEntries(lineupsRaw.map(t => [side(t.team && t.team.id), {
        formation: t.formation || '', coach: (t.coach && t.coach.name) || '',
        start: (t.startXI || []).map(x => ({ n: x.player.number, name: x.player.name, pos: x.player.pos || '' })),
        subs: (t.substitutes || []).map(x => ({ n: x.player.number, name: x.player.name, pos: x.player.pos || '' }))
      }]));

      const statsFor = teamId => {
        const block = statsRaw.find(t => t.team && t.team.id === teamId);
        return Object.fromEntries(((block && block.statistics) || []).map(s => [s.type, s.value == null ? '0' : String(s.value)]));
      };
      const hs = statsFor(homeId), as = statsFor(awayId);
      const stats = STAT_LABELS.filter(l => hs[l] !== undefined || as[l] !== undefined).map(l => ({ label: l, home: hs[l] || '0', away: as[l] || '0' }));

      const score = (fx && fx.score) || {};
      const ready = lineupsRaw.length > 0 || !['NS', 'TBD', 'PST'].includes(status);
      return res.json({
        ok: true, ready,
        info: {
          venue: (fx && fx.fixture && fx.fixture.venue && fx.fixture.venue.name) || '',
          referee: (fx && fx.fixture && fx.fixture.referee) || '',
          htHome: num(score.halftime && score.halftime.home), htAway: num(score.halftime && score.halftime.away),
          goalsHome: num(fx && fx.goals && fx.goals.home), goalsAway: num(fx && fx.goals && fx.goals.away)
        },
        events: evs,
        lineups: lineupsRaw.length ? lu : null,
        stats
      });
    } catch (e) { return send(res, e); }
  });

  // ---------- standings ----------
  app.post('/api/football/standings', async (req, res) => {
    try {
      await authenticatedUid(req);
      const leagueId = Number((req.body || {}).leagueId), season = Number((req.body || {}).season);
      if (!Number.isInteger(leagueId) || !Number.isInteger(season)) throw fail(400, 'No table for this competition.');
      const groups = await cached(`standings:${leagueId}:${season}`, 60 * 60 * 1000, async () => {
        const r = (await apiGet(`/standings?league=${leagueId}&season=${season}`))[0];
        const tables = (r && r.league && r.league.standings) || [];
        return tables.map(g => g.map(row => ({
          group: row.group || '', rank: row.rank, id: row.team.id, name: row.team.name, logo: row.team.logo || '',
          p: row.all.played, w: row.all.win, d: row.all.draw, l: row.all.lose, gd: row.goalsDiff, pts: row.points
        })));
      });
      return res.json({ ok: true, groups });
    } catch (e) { return send(res, e); }
  });

  // ---------- head to head ----------
  app.post('/api/football/h2h', async (req, res) => {
    try {
      await authenticatedUid(req);
      const h = Number((req.body || {}).homeId), a = Number((req.body || {}).awayId);
      if (!Number.isInteger(h) || !Number.isInteger(a) || !h || !a) throw fail(400, 'No head-to-head for these teams.');
      const matches = await cached(`h2h:${h}:${a}`, 6 * 60 * 60 * 1000, async () =>
        (await apiGet(`/fixtures/headtohead?h2h=${h}-${a}&last=10`)).map(f => ({
          date: f.fixture.date, home: f.teams.home.name, away: f.teams.away.name,
          homeId: f.teams.home.id, awayId: f.teams.away.id,
          hg: f.goals.home ?? 0, ag: f.goals.away ?? 0, league: (f.league && f.league.name) || ''
        })));
      return res.json({ ok: true, matches });
    } catch (e) { return send(res, e); }
  });

  // ---------- favourite teams ----------
  app.post('/api/football/favourites', async (req, res) => {
    try {
      const uid = await authenticatedUid(req);
      return res.json({ ok: true, teams: (await db.ref(`football/favourites/${uid}`).once('value')).val() || {} });
    } catch (e) { return send(res, e); }
  });
  app.post('/api/football/favourites/set', async (req, res) => {
    try {
      const uid = await authenticatedUid(req);
      const b = req.body || {};
      const t = b.team || {};
      const id = Number(t.id);
      if (!Number.isInteger(id) || id <= 0) throw fail(400, 'Choose a team.');
      const ref = db.ref(`football/favourites/${uid}/${id}`);
      if (b.on === false) { await ref.remove(); return res.json({ ok: true }); }
      const count = Object.keys((await db.ref(`football/favourites/${uid}`).once('value')).val() || {}).length;
      if (count >= 30) throw fail(409, 'You can follow up to 30 teams.');
      await ref.set({ name: clean(t.name, 60), logo: typeof t.logo === 'string' && /^https:\/\//.test(t.logo) ? t.logo.slice(0, 300) : '' });
      return res.json({ ok: true });
    } catch (e) { return send(res, e); }
  });

  // ---------- match chat ----------
  app.post('/api/football/discussion', async (req, res) => {
    try {
      const uid = await authenticatedUid(req);
      const id = Number((req.body || {}).matchId);
      if (!Number.isInteger(id)) throw fail(400, 'Choose a match.');
      const rows = Object.entries((await db.ref(`football/discussion/${id}`).limitToLast(100).once('value')).val() || {})
        .map(([cid, c]) => ({ id: cid, name: c.name, avatar: c.avatar || '', text: c.text, at: c.at, mine: c.uid === uid }))
        .sort((x, y) => x.at - y.at);
      return res.json({ ok: true, comments: rows });
    } catch (e) { return send(res, e); }
  });
  app.post('/api/football/discussion/post', async (req, res) => {
    try {
      const uid = await authenticatedUid(req);
      const b = req.body || {};
      const id = Number(b.matchId);
      const text = clean(b.text, 300);
      if (!Number.isInteger(id)) throw fail(400, 'Choose a match.');
      if (text.length < 1) throw fail(400, 'Write something first.');
      await rateLimit('football/discussionRate', uid, 10 * 60 * 1000, 15, 'Please wait a few minutes before posting again.');
      const who = await memberName(uid);
      const ref = db.ref(`football/discussion/${id}`).push();
      const comment = { uid, name: who.name, avatar: who.avatar, text, at: Date.now() };
      await ref.set(comment);
      return res.json({ ok: true, comment: { id: ref.key, name: comment.name, avatar: comment.avatar, text, at: comment.at, mine: true } });
    } catch (e) { return send(res, e); }
  });
  app.post('/api/football/discussion/delete', async (req, res) => {
    try {
      const uid = await authenticatedUid(req);
      const b = req.body || {};
      const id = Number(b.matchId);
      const cid = clean(b.commentId, 128);
      const c = (await db.ref(`football/discussion/${id}/${cid}`).once('value')).val();
      if (!c || c.uid !== uid) throw fail(404, 'Comment not found.');
      await db.ref(`football/discussion/${id}/${cid}`).remove();
      return res.json({ ok: true });
    } catch (e) { return send(res, e); }
  });

  // ---------- Fan Zone ----------
  const mapPost = (uid, id, p) => {
    const likes = p.likes || {};
    return {
      id, kind: p.kind, text: p.text || '', match: p.match || null,
      media: (Array.isArray(p.media) ? p.media : Object.values(p.media || {})).map(m => ({ key: m.key, type: 'image' })),
      name: p.name || 'Member', avatar: p.avatar || '', at: p.at || 0,
      likes: Object.keys(likes).length, liked: !!likes[uid], mine: p.uid === uid
    };
  };
  app.post('/api/football/posts', async (req, res) => {
    try {
      const uid = await authenticatedUid(req);
      const raw = (await db.ref('football/posts').limitToLast(80).once('value')).val() || {};
      const posts = Object.entries(raw)
        .filter(([, p]) => p && Object.keys(p.reports || {}).length < HIDE_AFTER_REPORTS)
        .map(([id, p]) => mapPost(uid, id, p))
        .sort((a, b) => b.at - a.at);
      return res.json({ ok: true, posts });
    } catch (e) { return send(res, e); }
  });
  app.post('/api/football/posts/create', async (req, res) => {
    try {
      const uid = await authenticatedUid(req);
      const b = req.body || {};
      const text = clean(b.text, 500);
      const kind = KINDS.includes(b.kind) ? b.kind : 'general';
      const media = (Array.isArray(b.media) ? b.media : []).slice(0, 4);
      if (!text && !media.length) throw fail(400, 'Write something or add a photo.');
      await rateLimit('football/postRate', uid, 60 * 60 * 1000, 15, 'You can post up to 15 times an hour. Please wait a little.');
      const keyRe = new RegExp(`^posts/${uid}/[A-Za-z0-9_.-]+\\.(jpg|jpeg|png|webp)$`);
      const checked = [];
      for (const m of media) {
        const key = String(m && m.key || '');
        if (!keyRe.test(key)) throw fail(400, 'A photo could not be attached. Please add it again.');
        if (r2Configured()) {
          const head = await headObject(key).catch(() => null);
          if (!head) throw fail(400, 'A photo was not received. Please add it again.');
          if (Number(head.ContentLength || head.size || 0) > 10 * 1024 * 1024) throw fail(400, 'A photo is too large.');
        }
        checked.push({ key });
      }
      const who = await memberName(uid);
      const match = b.match && Number.isInteger(Number(b.match.id)) ? { id: Number(b.match.id), label: clean(b.match.label, 120) } : null;
      const ref = db.ref('football/posts').push();
      const p = { uid, name: who.name, avatar: who.avatar, kind, text, match, media: checked, at: Date.now(), likes: {}, reports: {} };
      await ref.set(p);
      return res.json({ ok: true, post: mapPost(uid, ref.key, p) });
    } catch (e) { return send(res, e); }
  });
  app.post('/api/football/posts/like', async (req, res) => {
    try {
      const uid = await authenticatedUid(req);
      const b = req.body || {};
      const id = clean(b.postId, 128);
      const p = (await db.ref(`football/posts/${id}`).once('value')).val();
      if (!p) throw fail(404, 'Post not found.');
      const ref = db.ref(`football/posts/${id}/likes/${uid}`);
      if (b.on === false) await ref.remove(); else await ref.set(true);
      const likes = (await db.ref(`football/posts/${id}/likes`).once('value')).val() || {};
      return res.json({ ok: true, likes: Object.keys(likes).length });
    } catch (e) { return send(res, e); }
  });
  app.post('/api/football/posts/delete', async (req, res) => {
    try {
      const uid = await authenticatedUid(req);
      const id = clean((req.body || {}).postId, 128);
      const p = (await db.ref(`football/posts/${id}`).once('value')).val();
      if (!p || p.uid !== uid) throw fail(404, 'Post not found.');
      for (const m of (Array.isArray(p.media) ? p.media : Object.values(p.media || {}))) {
        if (m && m.key && r2Configured()) await deleteObject(m.key).catch(() => {});
      }
      await db.ref(`football/posts/${id}`).remove();
      return res.json({ ok: true });
    } catch (e) { return send(res, e); }
  });
  app.post('/api/football/posts/report', async (req, res) => {
    try {
      const uid = await authenticatedUid(req);
      const id = clean((req.body || {}).postId, 128);
      const p = (await db.ref(`football/posts/${id}`).once('value')).val();
      if (!p) throw fail(404, 'Post not found.');
      if (p.uid === uid) throw fail(400, 'You cannot report your own post.');
      await db.ref(`football/posts/${id}/reports/${uid}`).set(Date.now());
      return res.json({ ok: true });
    } catch (e) { return send(res, e); }
  });

  // ---------- where to watch: official broadcasters only (verified by the MudyHub team) ----------
  app.post('/api/football/broadcasters', async (req, res) => {
    try {
      await authenticatedUid(req);
      const league = String((req.body || {}).league || '').slice(0, 80);
      const key = leagueKey(league);
      if (!key) throw fail(400, 'Choose a competition.');
      const raw = (await db.ref(`football/broadcasters/${key}`).once('value')).val() || {};
      const options = Object.values(raw)
        .filter(o => o && o.verified === true && typeof o.url === 'string' && /^https:\/\//.test(o.url))
        .map(o => ({
          provider: String(o.provider || '').slice(0, 80), country: String(o.country || '').slice(0, 60),
          type: String(o.type || 'TV').slice(0, 20), subscription: o.subscription === true, url: o.url,
          embedUrl: typeof o.embedUrl === 'string' && /^https:\/\//.test(o.embedUrl) ? o.embedUrl : '',
          verifiedAt: Number(o.verifiedAt || 0)
        }));
      return res.json({ ok: true, league, options });
    } catch (e) { return send(res, e); }
  });
}
