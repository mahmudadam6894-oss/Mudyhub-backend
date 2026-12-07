// ============================================================================
// rules-test-routes.js — Super Admin only. Powers rules-test.html.
//   POST /api/rules-test/session  -> makes 3 temporary test accounts (user, admin, super admin)
//                                    and returns a sign-in token for each
//   POST /api/rules-test/cleanup  -> removes every temporary account and record
//   POST /api/rules-test/lookup   { query } -> role and permissions of one account
//                                    (query is an email, a username or a uid)
// Every route checks the caller is an active Super Admin on the server.
// Every call is written to adminAuditLog.
// ============================================================================
const T = { user: "rulestest_user", admin: "rulestest_admin", super: "rulestest_super", other: "rulestest_other" };

export default function registerRulesTest({ app, admin, db, authenticatedUid, requireAdmin, writeAudit }) {
    const fail = (status, message) => Object.assign(new Error(message), { status });
    const reply = (res, e) => {
        const status = e.status || (e.message === "Forbidden" ? 403 : 500);
        return res.status(status).json({ ok: false, error: status === 500 ? "Rules test failed: " + (e.message || "unknown error") : e.message });
    };
    async function superOnly(req) {
        const actor = await requireAdmin(req);
        if (actor.role !== "super_admin") throw new Error("Forbidden");
        return actor;
    }
    async function cleanup() {
        const updates = {};
        updates[`admins/${T.admin}`] = null;
        updates[`admins/${T.super}`] = null;
        Object.values(T).forEach(uid => { updates[`users/${uid}`] = null; });
        await db.ref().update(updates);
        await Promise.all(Object.values(T).map(uid => admin.auth().deleteUser(uid).catch(() => {})));
    }

    app.post("/api/rules-test/session", async (req, res) => {
        try {
            const actor = await superOnly(req);
            await cleanup();
            const now = Date.now();
            await db.ref().update({
                [`admins/${T.admin}`]: { role: "normal_admin", status: "active", name: "Rules test admin", permissions: { support: true }, rulesTest: true, createdAt: now },
                [`admins/${T.super}`]: { role: "super_admin", status: "active", name: "Rules test super admin", rulesTest: true, createdAt: now },
                [`users/${T.user}`]: { fullName: "Rules test user", username: T.user, joinedAt: now },
                [`users/${T.other}`]: { fullName: "Rules test other", username: T.other, joinedAt: now }
            });
            const accounts = {};
            for (const r of ["user", "admin", "super"]) accounts[r] = { uid: T[r], token: await admin.auth().createCustomToken(T[r]) };
            await writeAudit(actor, "rules_test_start", "platform", "rules-test", "Rules test console started");
            return res.json({ ok: true, accounts, other: T.other });
        } catch (e) { return reply(res, e); }
    });

    app.post("/api/rules-test/cleanup", async (req, res) => {
        try {
            const actor = await superOnly(req);
            await cleanup();
            await writeAudit(actor, "rules_test_cleanup", "platform", "rules-test", "Rules test accounts removed");
            return res.json({ ok: true });
        } catch (e) { return reply(res, e); }
    });

    app.post("/api/rules-test/lookup", async (req, res) => {
        try {
            const actor = await superOnly(req);
            const q = String((req.body || {}).query || "").trim().slice(0, 200);
            if (!q) throw fail(400, "Enter an email, username or uid.");
            let user = null;
            if (q.includes("@") && q.indexOf("@") > 0) {
                user = await admin.auth().getUserByEmail(q).catch(() => null);
            } else {
                user = await admin.auth().getUser(q).catch(() => null);
                if (!user) {
                    const uname = q.toLowerCase().replace(/^@/, "");
                    if (/^[a-z0-9_]{3,24}$/.test(uname)) {
                        const uid = (await db.ref(`usernameIndex/${uname}`).once("value")).val();
                        if (typeof uid === "string") user = await admin.auth().getUser(uid).catch(() => null);
                    }
                }
            }
            if (!user) throw fail(404, "No account found for that email, username or uid.");
            const raw = (await db.ref(`admins/${user.uid}`).once("value")).val();
            const role = raw === true ? "super_admin" : (raw && raw.role) || null;
            await writeAudit(actor, "rules_test_lookup", "user", user.uid, "Rules test account lookup");
            return res.json({
                ok: true, uid: user.uid, email: user.email || null, disabled: !!user.disabled,
                role, status: (raw && raw !== true && raw.status) || null,
                permissions: (raw && raw !== true && raw.permissions) || {}
            });
        } catch (e) { return reply(res, e); }
    });
}
