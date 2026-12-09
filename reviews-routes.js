// reviews-routes.js — star reviews, written by the server only.
// Register from server.js:  registerReviews({ app, admin, db, authenticatedUid });
//
//   POST /api/reviews/submit   { revieweeId, targetType, targetId, rating, comment }  -> { ok, id }
//
// The browser can no longer write reviews or ratings itself. The server checks the person,
// stops duplicate reviews, and updates the average rating, so nobody can set their own or
// someone else's rating by hand.
import { takeToken } from "./rate-limit.js";

const ID = /^[A-Za-z0-9_-]{1,128}$/;
const TYPE = /^[A-Za-z0-9_-]{1,40}$/;

export default function registerReviews({ app, admin, db, authenticatedUid }) {
    const fail = (status, message) => Object.assign(new Error(message), { status });
    const reply = (res, e) => {
        const status = e.status || (e.message === "Unauthorized" ? 401 : 500);
        if (status === 500) console.error("[reviews]", e);
        return res.status(status).json({ error: status === 500 ? "Something went wrong. Please try again." : e.message });
    };

    app.post("/api/reviews/submit", async (req, res) => {
        try {
            const uid = await authenticatedUid(req);
            if (!takeToken(`review:${uid}`, 10, 10 * 60 * 1000).ok) throw fail(429, "Too many reviews. Please wait a few minutes.");

            const b = req.body || {};
            const revieweeId = String(b.revieweeId || "");
            const targetType = String(b.targetType || "");
            const targetId = String(b.targetId || "");
            const rating = Number(b.rating);
            const comment = String(b.comment || "").trim().slice(0, 500);

            if (!ID.test(revieweeId) || !ID.test(targetId) || !TYPE.test(targetType)) throw fail(400, "Missing review target.");
            if (revieweeId === uid) throw fail(400, "You can't review yourself.");
            if (!Number.isInteger(rating) || rating < 1 || rating > 5) throw fail(400, "Rating must be 1 to 5.");

            const authUser = await admin.auth().getUser(uid);
            if (!authUser.emailVerified) throw fail(403, "Verify your email address first.");
            const reviewer = (await db.ref(`users/${uid}`).once("value")).val() || {};
            if (reviewer.banned === true || reviewer.status === "banned") throw fail(403, "Your account is restricted.");
            const reviewee = (await db.ref(`users/${revieweeId}`).once("value")).val();
            if (!reviewee) throw fail(404, "That person was not found.");

            // Reviews made before this version used random ids, so look for those too.
            const earlier = await db.ref("reviews").orderByChild("revieweeId").equalTo(revieweeId).once("value");
            let duplicate = false;
            earlier.forEach(child => { const v = child.val() || {}; if (v.reviewerId === uid && v.targetId === targetId) duplicate = true; });
            if (duplicate) throw fail(409, "You already reviewed this.");

            const reviewerName = reviewer.fullName || reviewer.fullname || reviewer.username || "MudyHub User";
            const avatar = typeof reviewer.avatarUrl === "string" && reviewer.avatarUrl.length <= 600 && !reviewer.avatarUrl.startsWith("data:") ? reviewer.avatarUrl : "";

            // One review per person and target: the id itself is the lock.
            const id = `${uid}__${targetType}__${targetId}`;
            const reviewRef = db.ref(`reviews/${id}`);
            const record = { id, reviewerId: uid, reviewerName, reviewerAvatar: avatar, revieweeId, targetType, targetId, rating, comment, createdAt: Date.now() };
            const claim = await reviewRef.transaction(current => (current ? undefined : record));
            if (!claim.committed) throw fail(409, "You already reviewed this.");

            try {
                await db.ref(`users/${revieweeId}/ratingSummary`).transaction(current => {
                    const s = current || {};
                    const old = s.breakdown || {};
                    const breakdown = {};
                    let counted = 0;
                    for (let k = 1; k <= 5; k++) { breakdown[k] = Number(old[k] || 0); counted += breakdown[k]; }
                    breakdown[rating] += 1;
                    const count = Number(s.count || 0) + 1;
                    let average;
                    if (counted === count - 1) {             // the stored counts add up: use them for an exact average
                        average = (1 * breakdown[1] + 2 * breakdown[2] + 3 * breakdown[3] + 4 * breakdown[4] + 5 * breakdown[5]) / count;
                    } else {                                 // older data that does not add up: continue from the stored average
                        average = ((Number(s.average || 0) * (count - 1)) + rating) / count;
                    }
                    return { average: Math.round(average * 10) / 10, count, breakdown };
                });
            } catch (e) {
                await reviewRef.remove().catch(() => {});    // do not keep a review that was not counted
                throw e;
            }

            await db.ref(`notifications/${revieweeId}`).push({
                type: "new_review", fromUid: uid, rating, reviewerName,
                message: `You received a ${rating}-star review${comment ? `: "${comment.slice(0, 50)}${comment.length > 50 ? "..." : ""}"` : "."}`,
                createdAt: Date.now(), read: false
            }).catch(() => {});

            return res.json({ ok: true, id });
        } catch (e) { return reply(res, e); }
    });
}
