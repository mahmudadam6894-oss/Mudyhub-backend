// football-routes.js — Football Zone V1
// Register from server.js:  registerFootball({ app, db, authenticatedUid });
//
//   POST /api/football/fixtures                 { date }            -> matches (cached, daily request budget)
//   POST /api/football/broadcasters             { league }          -> verified official watch options
//   POST /api/football/favourites               {}                  -> my followed teams
//   POST /api/football/favourites/set           { team, on }        -> follow / unfollow a team
//   POST /api/football/discussion               { matchId }         -> latest 50 comments
//   POST /api/football/discussion/post          { matchId, text }   -> add a comment
//   POST /api/football/discussion/delete        { matchId, commentId } -> delete my comment
//   POST /api/football/posts                    {}                  -> Fan Zone: latest 40 posts
//   POST /api/football/posts/create             { text, kind, match } -> publish a post
//   POST /api/football/posts/like               { postId, on }      -> like / unlike
//   POST /api/football/posts/delete             { postId }          -> delete my post
//   POST /api/football/posts/report             { postId }          -> report a post
//
// Needs env FOOTBALL_API_KEY (API-Football key, kept on Render, never in the app).
// Broadcasters are verified by the MudyHub team and stored in football/broadcasters/{league_key}.
// An entry may include an optional "embedUrl" (YouTube embed only) for the in-app player.

const DAY = 24 * 60 * 60 * 1000;
const isoDate = t => new Date(t).toISOString().slice(0, 10);
const leagueKey = name => String(name || "").toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 80);

// Free plan = 100 requests/day. Planned use: today 72 + tomorrow 12 + day after 8 = 92.
const DAILY_LIMIT = 95;
let usage = { day: isoDate(Date.now()), n: 0 };
const cache = new Map();   // date -> { at, matches }

const cacheMs = d => {
    if (d === isoDate(Date.now())) return 20 * 60 * 1000;            // today: 20 min
    if (d === isoDate(Date.now() + DAY)) return 2 * 60 * 60 * 1000;  // tomorrow: 2 hours
    return 3 * 60 * 60 * 1000;                                       // day after: 3 hours
};

// Only these embed hosts are accepted for the optional in-app player.
const EMBED_HOSTS = new Set(["www.youtube.com", "www.youtube-nocookie.com"]);
function safeEmbed(u) {
    try {
        const p = new URL(String(u || ""));
        if (p.protocol !== "https:" || !EMBED_HOSTS.has(p.hostname) || !p.pathname.startsWith("/embed/")) return "";
        return p.toString();
    } catch (_) { return ""; }
}

export default function registerFootball({ app, db, authenticatedUid }) {
    const fail = (status, message) => Object.assign(new Error(message), { status });
    const sendError = (res, e, fallback) => {
        if (!e.status) console.error("[football]", e.message);
        return res.status(e.status || 500).json({ error: e.status ? e.message : fallback });
    };

    // ---------- Fixtures ----------
    app.post("/api/football/fixtures", async (req, res) => {
        try {
            await authenticatedUid(req);
            const date = String((req.body || {}).date || isoDate(Date.now()));
            if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw fail(400, "Choose a valid date.");
            const today = isoDate(Date.now());
            const max = isoDate(Date.now() + 2 * DAY);
            if (date < today || date > max) throw fail(400, "You can view matches for today and the next two days.");

            const hit = cache.get(date);
            if (hit && Date.now() - hit.at < cacheMs(date)) return res.json({ ok: true, date, matches: hit.matches, cached: true });

            const key = process.env.FOOTBALL_API_KEY;
            if (!key) throw fail(503, "Football fixtures are not set up yet. Please check back soon.");

            // Safety counter: never go over the daily limit. Resets at 00:00 UTC, like API-Football.
            const utcDay = isoDate(Date.now());
            if (usage.day !== utcDay) usage = { day: utcDay, n: 0 };
            if (usage.n >= DAILY_LIMIT) {
                if (hit) return res.json({ ok: true, date, matches: hit.matches, cached: true });
                throw fail(503, "Fixtures are busy right now. Please try again later.");
            }
            usage.n++;

            const url = `https://v3.football.api-sports.io/fixtures?date=${date}&timezone=Africa/Lagos`;
            const upstream = await fetch(url, { headers: { "x-apisports-key": key } });
            if (!upstream.ok) throw fail(502, "Fixtures are unavailable right now. Please try again later.");
            const body = await upstream.json().catch(() => ({}));
            if (body.errors && Object.keys(body.errors).length) throw fail(502, "Fixtures are unavailable right now. Please try again later.");

            const matches = (body.response || []).map(f => ({
                id: f.fixture && f.fixture.id,
                kickoff: f.fixture && f.fixture.date,
                status: (f.fixture && f.fixture.status && f.fixture.status.short) || "NS",
                minute: (f.fixture && f.fixture.status && f.fixture.status.elapsed) || null,
                league: (f.league && f.league.name) || "",
                country: (f.league && f.league.country) || "",
                leagueLogo: (f.league && f.league.logo) || "",
                home: { id: f.teams && f.teams.home && f.teams.home.id, name: (f.teams && f.teams.home && f.teams.home.name) || "", logo: (f.teams && f.teams.home && f.teams.home.logo) || "" },
                away: { id: f.teams && f.teams.away && f.teams.away.id, name: (f.teams && f.teams.away && f.teams.away.name) || "", logo: (f.teams && f.teams.away && f.teams.away.logo) || "" },
                homeGoals: f.goals ? f.goals.home : null,
                awayGoals: f.goals ? f.goals.away : null
            })).sort((a, b) => String(a.kickoff).localeCompare(String(b.kickoff)));

            cache.set(date, { at: Date.now(), matches });
            return res.json({ ok: true, date, matches, cached: false });
        } catch (e) { return sendError(res, e, "Fixtures could not load. Please try again."); }
    });

    // ---------- Official broadcasters (verified entries only) ----------
    app.post("/api/football/broadcasters", async (req, res) => {
        try {
            await authenticatedUid(req);
            const league = String((req.body || {}).league || "").slice(0, 80);
            const key = leagueKey(league);
            if (!key) throw fail(400, "Choose a competition.");
            const snap = await db.ref(`football/broadcasters/${key}`).once("value");
            const raw = snap.val() || {};
            const options = Object.values(raw)
                .filter(o => o && o.verified === true && typeof o.url === "string" && /^https:\/\//.test(o.url))
                .map(o => ({
                    provider: String(o.provider || "").slice(0, 80),
                    country: String(o.country || "").slice(0, 60),
                    type: String(o.type || "TV").slice(0, 20),
                    subscription: o.subscription === true,
                    url: o.url,
                    embedUrl: safeEmbed(o.embedUrl),
                    verifiedAt: Number(o.verifiedAt || 0)
                }));
            return res.json({ ok: true, league, options });
        } catch (e) { return sendError(res, e, "Broadcasters could not load."); }
    });

    // ---------- Favourite teams (stored per user) ----------
    app.post("/api/football/favourites", async (req, res) => {
        try {
            const uid = await authenticatedUid(req);
            const snap = await db.ref(`footballFavourites/${uid}`).once("value");
            return res.json({ ok: true, teams: snap.val() || {} });
        } catch (e) { return sendError(res, e, "Favourite teams could not load."); }
    });

    app.post("/api/football/favourites/set", async (req, res) => {
        try {
            const uid = await authenticatedUid(req);
            const { team, on } = req.body || {};
            const id = Number(team && team.id);
            if (!Number.isSafeInteger(id) || id < 1) throw fail(400, "Invalid team.");
            const ref = db.ref(`footballFavourites/${uid}`);
            if (on === true) {
                const snap = await ref.once("value");
                const current = snap.val() || {};
                if (!current[id] && Object.keys(current).length >= 20) throw fail(400, "You can follow up to 20 teams.");
                const logo = typeof team.logo === "string" && /^https:\/\//.test(team.logo) ? team.logo.slice(0, 300) : "";
                await ref.child(String(id)).set({ name: String(team.name || "").slice(0, 80), logo, at: Date.now() });
            } else {
                await ref.child(String(id)).remove();
            }
            return res.json({ ok: true });
        } catch (e) { return sendError(res, e, "Could not save your team."); }
    });

    // ---------- Match discussion (inside Football Zone) ----------
    const lastPost = new Map();   // uid -> time of last comment
    const matchId = v => { const n = Number(v); if (!Number.isSafeInteger(n) || n < 1) throw fail(400, "Invalid match."); return n; };

    app.post("/api/football/discussion", async (req, res) => {
        try {
            const uid = await authenticatedUid(req);
            const id = matchId((req.body || {}).matchId);
            const snap = await db.ref(`footballDiscussions/${id}`).limitToLast(50).once("value");
            const comments = [];
            snap.forEach(c => {
                const v = c.val() || {};
                comments.push({ id: c.key, name: v.name || "", avatar: v.avatar || "", text: v.text || "", at: v.at || 0, mine: v.uid === uid });
            });
            return res.json({ ok: true, comments });
        } catch (e) { return sendError(res, e, "Discussion could not load."); }
    });

    app.post("/api/football/discussion/post", async (req, res) => {
        try {
            const uid = await authenticatedUid(req);
            const id = matchId((req.body || {}).matchId);
            const text = String((req.body || {}).text || "").replace(/\s+/g, " ").trim().slice(0, 300);
            if (!text) throw fail(400, "Write something first.");
            const now = Date.now();
            if (now - (lastPost.get(uid) || 0) < 10000) throw fail(429, "Please wait a few seconds before posting again.");
            lastPost.set(uid, now);
            const u = (await db.ref(`users/${uid}`).once("value")).val() || {};
            const name = String(u.fullName || u.fullname || u.username || "MudyHub User").slice(0, 60);
            const avatar = typeof u.avatarUrl === "string" && /^https:\/\//.test(u.avatarUrl) ? u.avatarUrl.slice(0, 300) : "";
            const ref = db.ref(`footballDiscussions/${id}`).push();
            await ref.set({ uid, name, avatar, text, at: now });
            return res.json({ ok: true, comment: { id: ref.key, name, avatar, text, at: now, mine: true } });
        } catch (e) { return sendError(res, e, "Your comment could not be posted."); }
    });

    app.post("/api/football/discussion/delete", async (req, res) => {
        try {
            const uid = await authenticatedUid(req);
            const id = matchId((req.body || {}).matchId);
            const cid = String((req.body || {}).commentId || "");
            if (!/^[-\w]{10,40}$/.test(cid)) throw fail(400, "Invalid comment.");
            const ref = db.ref(`footballDiscussions/${id}/${cid}`);
            const snap = await ref.once("value");
            if (!snap.exists()) return res.json({ ok: true });
            if ((snap.val() || {}).uid !== uid) throw fail(403, "You can only delete your own comments.");
            await ref.remove();
            return res.json({ ok: true });
        } catch (e) { return sendError(res, e, "Could not delete the comment."); }
    });
    // ---------- Fan Zone: community posts (victory, defeat, prediction, banter) ----------
    const KINDS = { victory: 1, defeat: 1, prediction: 1, banter: 1, general: 1 };
    const lastFanPost = new Map();   // uid -> time of last post
    const postId = v => { const s = String(v || ""); if (!/^[-\w]{10,40}$/.test(s)) throw fail(400, "Invalid post."); return s; };
    const postView = (id, p, uid) => ({
        id,
        name: p.name || "",
        avatar: p.avatar || "",
        kind: KINDS[p.kind] ? p.kind : "general",
        text: p.text || "",
        match: p.match && p.match.label ? { id: p.match.id, label: p.match.label } : null,
        at: p.at || 0,
        likes: p.likes ? Object.keys(p.likes).length : 0,
        liked: !!(p.likes && p.likes[uid]),
        mine: p.uid === uid
    });

    app.post("/api/football/posts", async (req, res) => {
        try {
            const uid = await authenticatedUid(req);
            const snap = await db.ref("footballPosts").limitToLast(40).once("value");
            const posts = [];
            snap.forEach(c => {
                const p = c.val() || {};
                // Posts reported by 5 or more people are hidden (the author still sees their own).
                if (p.reports && Object.keys(p.reports).length >= 5 && p.uid !== uid) return;
                posts.push(postView(c.key, p, uid));
            });
            posts.reverse();   // newest first
            return res.json({ ok: true, posts });
        } catch (e) { return sendError(res, e, "Posts could not load."); }
    });

    app.post("/api/football/posts/create", async (req, res) => {
        try {
            const uid = await authenticatedUid(req);
            const b = req.body || {};
            const kind = KINDS[b.kind] ? b.kind : "general";
            const text = String(b.text || "").replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim().slice(0, 500);
            if (text.length < 2) throw fail(400, "Write something first.");
            const mid = Number(b.match && b.match.id);
            const label = String((b.match && b.match.label) || "").slice(0, 100);
            const match = Number.isSafeInteger(mid) && mid > 0 && label ? { id: mid, label } : null;
            const now = Date.now();
            if (now - (lastFanPost.get(uid) || 0) < 30000) throw fail(429, "Please wait 30 seconds before posting again.");
            lastFanPost.set(uid, now);
            const u = (await db.ref(`users/${uid}`).once("value")).val() || {};
            const name = String(u.fullName || u.fullname || u.username || "MudyHub User").slice(0, 60);
            const avatar = typeof u.avatarUrl === "string" && /^https:\/\//.test(u.avatarUrl) ? u.avatarUrl.slice(0, 300) : "";
            const ref = db.ref("footballPosts").push();
            const post = { uid, name, avatar, kind, text, at: now };
            if (match) post.match = match;
            await ref.set(post);
            return res.json({ ok: true, post: postView(ref.key, post, uid) });
        } catch (e) { return sendError(res, e, "Your post could not be published."); }
    });

    app.post("/api/football/posts/like", async (req, res) => {
        try {
            const uid = await authenticatedUid(req);
            const id = postId((req.body || {}).postId);
            const ref = db.ref(`footballPosts/${id}`);
            if (!(await ref.child("uid").once("value")).exists()) throw fail(404, "This post is no longer available.");
            if ((req.body || {}).on === true) await ref.child(`likes/${uid}`).set(true);
            else await ref.child(`likes/${uid}`).remove();
            const likes = (await ref.child("likes").once("value")).numChildren();
            return res.json({ ok: true, likes });
        } catch (e) { return sendError(res, e, "Could not update your like."); }
    });

    app.post("/api/football/posts/delete", async (req, res) => {
        try {
            const uid = await authenticatedUid(req);
            const id = postId((req.body || {}).postId);
            const ref = db.ref(`footballPosts/${id}`);
            const owner = await ref.child("uid").once("value");
            if (!owner.exists()) return res.json({ ok: true });
            if (owner.val() !== uid) throw fail(403, "You can only delete your own posts.");
            await ref.remove();
            return res.json({ ok: true });
        } catch (e) { return sendError(res, e, "Could not delete the post."); }
    });

    app.post("/api/football/posts/report", async (req, res) => {
        try {
            const uid = await authenticatedUid(req);
            const id = postId((req.body || {}).postId);
            const ref = db.ref(`footballPosts/${id}`);
            if (!(await ref.child("uid").once("value")).exists()) return res.json({ ok: true });
            await ref.child(`reports/${uid}`).set(Date.now());
            return res.json({ ok: true });
        } catch (e) { return sendError(res, e, "Could not send your report."); }
    });

}
