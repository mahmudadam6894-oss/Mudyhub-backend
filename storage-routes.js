// storage-routes.js — upload and view links for private files stored in R2.
// Register from server.js:  registerStorage({ app, admin, db, authenticatedUid, requireAdmin });
//
//   POST /api/files/upload-link   { purpose, contentType, size }   -> { uploadUrl, key, expiresIn, maxBytes }
//   POST /api/files/confirm       { key, purpose }                  -> checks the uploaded file, returns { key, size }
//   POST /api/files/read-link     { key }                           -> { url, expiresIn } (owner, member for public media, admin for review files)
//   POST /api/files/trim-video    { originalKey, start, end, edit? } -> cuts, speeds up, mutes, rotates and colours a post video, returns { key }
//   POST /api/files/delete        { key }                           -> owner only
//   POST /api/reels                                                  -> list of recent post videos
//
// Feature routes (verification, True Connection, status, posts) save the returned key in the database
// and call presignRead() themselves after their own permission checks.
import { spawn } from "child_process";
import { createWriteStream, createReadStream } from "fs";
import { mkdtemp, rm, stat, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { pipeline } from "stream/promises";
import ffmpegPath from "ffmpeg-static";
import crypto from "crypto";
import {
    r2Configured, presignUpload, presignRead, headObject, deleteObject, getObjectStream, putProcessedVideo
} from "./r2-storage.js";
import { takeToken } from "./rate-limit.js";
import { sanitizeEdit, outputSeconds, buildFfmpegArgs, MAX_SOURCE_SECONDS, MAX_OUTPUT_SECONDS } from "./video-edit.js";

const MB = 1024 * 1024;
const RULES = {
    "verification-doc":    { prefix: "verification", types: ["image/jpeg", "image/png", "application/pdf"], max: 5 * MB,   adminPerm: "verification" },
    "verification-selfie": { prefix: "verification", types: ["image/jpeg", "image/png"],                    max: 5 * MB,   adminPerm: "verification" },
    "tc-photo":            { prefix: "tc-photos",    types: ["image/jpeg", "image/png"],                    max: 600 * 1024 },
    "support-screenshot":  { prefix: "support",      types: ["image/jpeg", "image/png"],                    max: 5 * MB },
    "chat-image":          { prefix: "chat",         types: ["image/jpeg", "image/png"],                    max: 3 * MB },
    "chat-media":          { prefix: "chat-media",   types: ["image/jpeg", "video/mp4", "video/webm", "video/quicktime", "audio/webm", "audio/mp4", "audio/ogg", "audio/mpeg", "application/octet-stream"], max: 10 * MB },
    "status-image":        { prefix: "status",       types: ["image/jpeg"],                                 max: 10 * MB, public: true },
    "status-video":        { prefix: "status",       types: ["video/mp4", "video/webm", "video/quicktime"], max: 10 * MB, public: true },
    "status-audio":        { prefix: "status",       types: ["audio/webm", "audio/mp4", "audio/ogg"],       max: 10 * MB, public: true },
    "post-media":          { prefix: "posts",        types: ["image/jpeg", "video/mp4", "video/webm", "video/quicktime"], max: 10 * MB, public: true },
    // A video can be picked at any size up to this limit. It is only a starting point: it is cut down by /api/files/trim-video
    // and then deleted. A post can only use videos of 10 MB or less ("post-media").
    "post-video-source":   { prefix: "posts",        types: ["video/mp4", "video/webm", "video/quicktime"], max: 150 * MB },
    "avatar":              { prefix: "avatars",      types: ["image/jpeg", "image/png"],                    max: 2 * MB,   public: true },
    "campus-slip":         { prefix: "campus",       types: ["image/jpeg", "image/png", "application/pdf"], max: 5 * MB,   adminPerm: "campus" },
    "earning-proof":       { prefix: "proofs",       types: ["image/jpeg", "image/png", "image/webp"],      max: 10 * MB,   adminPerm: "tasks" },
    "business-doc":        { prefix: "business",     types: ["image/jpeg", "image/png", "application/pdf"], max: 5 * MB,   adminPerm: "business" },
    "siwes-report":        { prefix: "siwes",        types: ["application/vnd.openxmlformats-officedocument.wordprocessingml.document"], max: 10 * MB }
};
const EXT = {
    "audio/mpeg": "mp3", "application/octet-stream": "bin",
    "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "application/pdf": "pdf",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
    "video/mp4": "mp4", "video/webm": "webm", "video/quicktime": "mov", "audio/webm": "webm", "audio/mp4": "m4a", "audio/ogg": "ogg"
};
const SAFE_KEY = /^[a-z-]+\/[A-Za-z0-9_-]{6,128}\/[A-Za-z0-9-]{36}\.[a-z0-9]{2,4}$/;

// How long a view link lasts. Public media gets a longer link so a paused video can resume.
const PUBLIC_LINK_SECONDS = 3600;
const PRIVATE_LINK_SECONDS = 300;

// Files that are reviewed by admins, or kept as evidence, can only be deleted soon after upload
// (to clean up a failed submission). After that they stay, so a review cannot be undone by deleting the proof.
const SENSITIVE_DELETE_WINDOW_MS = 15 * 60 * 1000;
const isSensitiveRule = rule => !!(rule && (rule.adminPerm || rule.prefix === "chat" || rule.prefix === "support"));

// Video trimming is heavy. Only a few run at the same time, the rest wait briefly or are told to retry.
const MAX_TRIMS_AT_ONCE = 1;
const MAX_TRIM_QUEUE = 4;
const TRIM_QUEUE_WAIT_MS = 15 * 1000;
const FFMPEG_TIMEOUT_MS = Number(process.env.FFMPEG_TIMEOUT_MS) || 85 * 1000;   // long videos need longer to shrink
const SOURCE_VIDEO_MAX = 150 * MB;
const TARGET_OUTPUT_BYTES = 9.2 * MB;        // keep a safe margin under the 10 MB limit

export default function registerStorage({ app, admin, db, authenticatedUid, requireAdmin }) {
    const fail = (status, message) => Object.assign(new Error(message), { status });
    const reply = (res, e) => {
        const status = e.status || (e.message === "Unauthorized" ? 401 : 500);
        if (status === 500) console.error("[storage]", e);
        const show = status !== 500 || e.expose;            // only messages written to be shown are shown
        return res.status(status).json({ error: show ? e.message : "Something went wrong. Please try again." });
    };
    const ownerOf = key => (key.split("/")[1] || "");
    const ruleForKey = key => Object.values(RULES).find(r => r.prefix === key.split("/")[0]);
    const limit = (key, max, windowMs) => {
        const r = takeToken(key, max, windowMs);
        if (!r.ok) throw Object.assign(fail(429, "Too many requests. Please wait a moment and try again."), { retryAfter: r.retryAfter });
    };

    // Signed-in, verified, not banned. A good answer is remembered for a minute, because a feed
    // can ask for dozens of links at once and each check would otherwise call Firebase twice.
    const activeCache = new Map();
    async function activeUser(uid) {
        const until = activeCache.get(uid);
        if (until && until > Date.now()) return {};
        const authUser = await admin.auth().getUser(uid);
        if (!authUser.emailVerified) throw fail(403, "Verify your email address first.");
        const u = (await db.ref(`users/${uid}`).once("value")).val() || {};
        if (u.banned === true || u.status === "banned" || u.walletFrozen === true) throw fail(403, "Your account is restricted.");
        activeCache.set(uid, Date.now() + 60 * 1000);
        if (activeCache.size > 5000) for (const [k, v] of activeCache) if (v < Date.now()) activeCache.delete(k);
        return u;
    }

    // Public files are only shown to other members when the stored file really matches the rules
    // (type and size). This stops someone from skipping /confirm and sharing an oversized or wrong file.
    const fileOkCache = new Map();
    async function fileLooksValid(key, rule) {
        const until = fileOkCache.get(key);
        if (until && until > Date.now()) return true;
        const info = await headObject(key);
        if (!info || info.size <= 0 || info.size > rule.max || !rule.types.includes(info.contentType)) return false;
        fileOkCache.set(key, Date.now() + 10 * 60 * 1000);
        if (fileOkCache.size > 5000) for (const [k, v] of fileOkCache) if (v < Date.now()) fileOkCache.delete(k);
        return true;
    }

    async function adminCan(req, perm) {
        try { await requireAdmin(req, perm); return true; } catch (e) { return false; }
    }
    const checkConfigured = () => { if (!r2Configured()) throw fail(503, "File storage is not configured yet."); };

    // Open  https://YOUR-BACKEND/api/files/ping  in a phone browser to confirm the newest storage code is running.
    // Add ?deep=1 to also test the video tool, the temporary folder and the connection to storage (no secrets are shown).
    app.get("/api/files/ping", async (req, res) => {
        const out = { ok: true, build: "storage-2026-12-10", trimRoute: true, videoTools: !!ffmpegPath, storageConfigured: r2Configured() };
        if (String(req.query?.deep || "") === "1") {
            out.deep = {};
            try {
                out.deep.ffmpeg = await new Promise((resolve, reject) => {
                    const c = spawn(ffmpegPath, ["-version"]);
                    let t = ""; c.stdout.on("data", d => { t += d.toString(); });
                    const timer = setTimeout(() => { c.kill("SIGKILL"); reject(new Error("timed out")); }, 5000);
                    c.on("error", e => { clearTimeout(timer); reject(e); });
                    c.on("close", code => { clearTimeout(timer); code === 0 ? resolve(t.split("\n")[0].slice(0, 60)) : reject(new Error("exit " + code)); });
                });
            } catch (e) { out.deep.ffmpeg = "FAILED: " + (e.code || e.message); out.ok = false; }
            try { const d = await mkdtemp(join(tmpdir(), "mudyhub-ping-")); await rm(d, { recursive: true, force: true }); out.deep.tempFolder = "ok"; }
            catch (e) { out.deep.tempFolder = "FAILED: " + (e.code || e.message); out.ok = false; }
            try {
                if (!r2Configured()) out.deep.storage = "not configured";
                else { await headObject("posts/ping/00000000-0000-0000-0000-000000000000.mp4"); out.deep.storage = "ok"; }
            } catch (e) { out.deep.storage = "FAILED: " + (e.name || e.message); out.ok = false; }
        }
        res.json(out);
    });

    // ---------- 1. upload link ----------
    app.post("/api/files/upload-link", async (req, res) => {
        try {
            checkConfigured();
            const uid = await authenticatedUid(req);
            limit(`up:${uid}`, 40, 10 * 60 * 1000);           // 40 upload links per 10 minutes per person
            await activeUser(uid);
            const b = req.body || {};
            if (String(b.purpose || "") === "post-video-source") limit(`bigup:${uid}`, 6, 10 * 60 * 1000);   // big files: 6 per 10 minutes
            const rule = RULES[String(b.purpose || "")];
            if (!rule) throw fail(400, "Unknown upload type.");
            const contentType = String(b.contentType || "");
            if (!rule.types.includes(contentType)) throw fail(400, "That file type is not allowed here.");
            const size = Number(b.size);
            if (!Number.isFinite(size) || size <= 0 || size > rule.max) throw fail(400, "That file is too large for this upload.");
            const key = `${rule.prefix}/${uid}/${crypto.randomUUID()}.${EXT[contentType]}`;
            const uploadUrl = await presignUpload(key, contentType, 300);
            return res.json({ ok: true, uploadUrl, key, expiresIn: 300, maxBytes: rule.max });
        } catch (e) { return reply(res, e); }
    });

    // ---------- 2. confirm the upload really happened and matches the rules ----------
    app.post("/api/files/confirm", async (req, res) => {
        try {
            checkConfigured();
            const uid = await authenticatedUid(req);
            const key = String((req.body || {}).key || "");
            const purpose = String((req.body || {}).purpose || "");
            const rule = RULES[purpose];
            if (!rule || !SAFE_KEY.test(key) || ownerOf(key) !== uid || !key.startsWith(rule.prefix + "/")) {
                throw fail(400, "Invalid upload.");
            }
            const info = await headObject(key);
            if (!info) throw fail(404, "The upload was not received. Please try again.");
            if (info.size <= 0 || info.size > rule.max || !rule.types.includes(info.contentType)) {
                await deleteObject(key).catch(() => {});
                throw fail(400, "The uploaded file does not match the allowed type or size.");
            }
            fileOkCache.set(key, Date.now() + 10 * 60 * 1000);
            return res.json({ ok: true, key, size: info.size });
        } catch (e) { return reply(res, e); }
    });

    // ---------- 3. view link ----------
    app.post("/api/files/read-link", async (req, res) => {
        try {
            checkConfigured();
            const uid = await authenticatedUid(req);
            limit(`rl:${uid}`, 600, 60 * 1000);                // a busy feed asks for many links, so this is generous
            const key = String((req.body || {}).key || "");
            if (!SAFE_KEY.test(key)) throw fail(400, "Invalid file.");
            const rule = ruleForKey(key);
            if (!rule) throw fail(400, "Invalid file.");

            let allowed = ownerOf(key) === uid;
            if (!allowed && rule.public) {
                await activeUser(uid);
                if (!(await fileLooksValid(key, rule))) throw fail(404, "This file is not available.");
                allowed = true;
            }
            if (!allowed && rule.adminPerm) allowed = await adminCan(req, rule.adminPerm);
            if (!allowed) throw fail(403, "You cannot open this file.");

            const ttl = rule.public ? PUBLIC_LINK_SECONDS : PRIVATE_LINK_SECONDS;
            const url = await presignRead(key, ttl);
            return res.json({ ok: true, url, expiresIn: ttl });
        } catch (e) { return reply(res, e); }
    });

    // ---------- 4. chat attachments: only people in that chat can open them ----------
    app.post("/api/files/chat-link", async (req, res) => {
        try {
            checkConfigured();
            const uid = await authenticatedUid(req);
            limit(`cl:${uid}`, 600, 60 * 1000);
            const chatId = String((req.body || {}).chatId || "");
            const messageId = String((req.body || {}).messageId || "");
            if (!/^[A-Za-z0-9_-]{1,200}$/.test(chatId) || !/^[A-Za-z0-9_-]{1,100}$/.test(messageId)) throw fail(400, "Invalid file.");

            const group = (await db.ref(`groups/${chatId}`).once("value")).val();
            const parts = chatId.split("_");
            const member = group ? !!(group.members && group.members[uid]) : parts.length === 2 && parts.includes(uid);
            if (!member) throw fail(403, "You cannot open this file.");

            const m = (await db.ref(`messages/${chatId}/${messageId}`).once("value")).val();
            if (!m || m.deletedForAll || (m.deletedFor && m.deletedFor[uid])) throw fail(404, "This file is not available.");
            const key = String(m.mediaKey || "");
            // The file must have been uploaded by the person who sent the message.
            if (!SAFE_KEY.test(key) || !key.startsWith("chat-media/") || ownerOf(key) !== m.senderId) throw fail(404, "This file is not available.");
            if (!(await fileLooksValid(key, RULES["chat-media"]))) throw fail(404, "This file is not available.");
            return res.json({ ok: true, url: await presignRead(key, PUBLIC_LINK_SECONDS), expiresIn: PUBLIC_LINK_SECONDS });
        } catch (e) { return reply(res, e); }
    });

    // ---------- 5. Reels list: the server finds the videos, so the app downloads only what it needs ----------
    // The list is the same for everyone except "liked", so it is built once and reused for 45 seconds.
    const reelsCache = { at: 0, rows: [], pending: null };
    const usernameCache = new Map();        // userId -> { name, until }
    const legacyCommentCounts = new Map();  // postId -> { n, until }   (only for posts without a stored counter)

    async function buildReels() {
        const snap = await db.ref("posts").orderByChild("createdAt").limitToLast(80).once("value");
        const rows = Object.entries(snap.val() || {}).map(([id, p]) => {
            if (!p || !p.mediaKeys) return null;
            const list = Array.isArray(p.mediaKeys) ? p.mediaKeys : Object.values(p.mediaKeys);
            const video = list.find(k => k && k.type === "video" && typeof k.key === "string");
            if (!video) return null;
            const likeUids = p.likes ? Object.keys(p.likes) : [];
            return {
                id, userId: String(p.userId || ""), content: String(p.content || "").slice(0, 300),
                createdAt: Number(p.createdAt || 0), videoKey: video.key,
                likeCount: likeUids.length, likeSet: new Set(likeUids),
                viewCount: p.views ? Object.keys(p.views).length : 0,          // views are inside the post, no extra read
                commentCount: typeof p.commentCount === "number" ? p.commentCount : null
            };
        }).filter(Boolean).sort((a, b) => b.createdAt - a.createdAt).slice(0, 40);

        const now = Date.now();
        await Promise.all([...new Set(rows.map(r => r.userId).filter(Boolean))].map(async id => {
            const hit = usernameCache.get(id);
            if (hit && hit.until > now) return;
            const u = (await db.ref(`users/${id}/username`).once("value")).val();
            usernameCache.set(id, { name: typeof u === "string" ? u : "", until: now + 10 * 60 * 1000 });
        }));

        // Older posts have no stored comment counter: count them once and remember it.
        await Promise.all(rows.filter(r => r.commentCount === null).map(async r => {
            const hit = legacyCommentCounts.get(r.id);
            if (hit && hit.until > now) { r.commentCount = hit.n; return; }
            const c = await db.ref(`comments/${r.id}`).once("value");
            const n = c.exists() ? Object.keys(c.val() || {}).length : 0;
            legacyCommentCounts.set(r.id, { n, until: now + 5 * 60 * 1000 });
            r.commentCount = n;
        }));

        rows.forEach(r => { r.username = (usernameCache.get(r.userId) || {}).name || ""; });
        return rows;
    }

    app.post("/api/reels", async (req, res) => {
        try {
            const uid = await authenticatedUid(req);
            limit(`reels:${uid}`, 60, 60 * 1000);
            await activeUser(uid);

            if (Date.now() - reelsCache.at > 45 * 1000) {
                if (!reelsCache.pending) {
                    reelsCache.pending = buildReels()
                        .then(rows => { reelsCache.rows = rows; reelsCache.at = Date.now(); })
                        .finally(() => { reelsCache.pending = null; });
                }
                await reelsCache.pending;
            }

            const reels = reelsCache.rows.map(r => ({
                id: r.id, userId: r.userId, content: r.content, createdAt: r.createdAt, videoKey: r.videoKey,
                likeCount: r.likeCount, liked: r.likeSet.has(uid),
                username: r.username, viewCount: r.viewCount, commentCount: r.commentCount || 0
            }));
            return res.json({ ok: true, reels });
        } catch (e) {
            if (e.status === 429) return res.status(429).json({ error: e.message });
            console.error("[reels]", e.message);
            return res.status(e.status || 500).json({ error: e.status ? e.message : "Reels could not load. Please try again." });
        }
    });

    // ---------- Video trimming and conversion: private R2 -> FFmpeg -> private R2 ----------
    let activeTrims = 0;
    const trimWaiters = [];
    const busy = () => fail(503, "Video processing is busy right now. Please try again in a moment.");

    function acquireTrimSlot() {
        if (activeTrims < MAX_TRIMS_AT_ONCE) { activeTrims++; return Promise.resolve(); }
        if (trimWaiters.length >= MAX_TRIM_QUEUE) return Promise.reject(busy());
        return new Promise((resolve, reject) => {
            const waiter = { resolve };
            waiter.timer = setTimeout(() => {
                const i = trimWaiters.indexOf(waiter);
                if (i >= 0) trimWaiters.splice(i, 1);
                reject(busy());
            }, TRIM_QUEUE_WAIT_MS);
            trimWaiters.push(waiter);
        });
    }
    function releaseTrimSlot() {
        const next = trimWaiters.shift();
        if (next) { clearTimeout(next.timer); next.resolve(); }      // the slot passes straight to the next one
        else activeTrims = Math.max(0, activeTrims - 1);
    }

    function runFfmpeg(args) {
        return new Promise((resolve, reject) => {
            const child = spawn(ffmpegPath, args);
            let errorText = "";
            let settled = false;

            const timer = setTimeout(() => {
                if (settled) return;
                settled = true;
                child.kill("SIGKILL");
                reject(fail(504, "Video processing took too long. Please try a shorter video."));
            }, FFMPEG_TIMEOUT_MS);

            child.stderr.on("data", chunk => {
                errorText += chunk.toString();
                if (errorText.length > 12000) errorText = errorText.slice(-12000);
            });
            child.on("error", err => {
                if (settled) return;
                settled = true; clearTimeout(timer); reject(err);
            });
            child.on("close", code => {
                if (settled) return;
                settled = true; clearTimeout(timer);
                if (code === 0) resolve();
                else {
                    const err = new Error("Video processing failed: " + errorText.slice(-1500));
                    err.hint = (errorText.trim().split("\n").pop() || "").replace(/\/[^\s:]+/g, "<path>").slice(0, 140);
                    reject(err);
                }
            });
        });
    }

    app.post("/api/files/trim-video", async (req, res) => {
        let workDir;
        let hasSlot = false;

        try {
            checkConfigured();
            if (!ffmpegPath) throw fail(503, "Video processing is unavailable.");

            const uid = await authenticatedUid(req);
            limit(`trim:${uid}`, 8, 10 * 60 * 1000);          // 8 videos per 10 minutes per person
            await activeUser(uid);

            const body = req.body || {};
            const originalKey = String(body.originalKey || "");
            const start = Number(body.start);
            const end = Number(body.end);

            if (!SAFE_KEY.test(originalKey) || !originalKey.startsWith("posts/" + uid + "/")) {
                throw fail(403, "You cannot edit this video.");
            }
            if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start || end - start > MAX_SOURCE_SECONDS) {
                throw fail(400, "Choose a valid video section up to 120 seconds.");
            }
            // speed, sound, rotation and look (all optional, cleaned before use)
            const edit = sanitizeEdit(body.edit);
            if (outputSeconds(start, end, edit.speed) > MAX_OUTPUT_SECONDS + 0.5) {
                throw fail(400, "With slow motion the finished video can be 120 seconds at most. Choose a shorter section.");
            }

            const info = await headObject(originalKey);
            if (!info || info.size <= 0 || info.size > SOURCE_VIDEO_MAX || !["video/mp4", "video/webm", "video/quicktime"].includes(info.contentType)) {
                throw fail(400, "The original video is missing or unsupported.");
            }

            await acquireTrimSlot();
            hasSlot = true;

            // Each step reports its own name if it fails, so a problem can be found without reading the server log.
            const step = async (name, fn) => {
                try { return await fn(); }
                catch (e) {
                    if (e && e.status) throw e;
                    console.error(`[trim:${name}]`, e);
                    const hint = e && (e.hint || e.code) ? ` (${String(e.hint || e.code).slice(0, 140)})` : "";
                    throw Object.assign(fail(500, `Video processing stopped at the "${name}" step${hint}. Please try again.`), { expose: true });
                }
            };

            workDir = await step("temp-folder", () => mkdtemp(join(tmpdir(), "mudyhub-trim-")));
            const inputPath = join(workDir, "original-video");
            const outputPath = join(workDir, "trimmed-video.mp4");

            await step("download", async () => pipeline(await getObjectStream(originalKey), createWriteStream(inputPath)));

            // texts and stickers from the app are written next to the video so ffmpeg can place them
            const overlayPaths = [];
            await step("overlays", async () => {
                for (let i = 0; i < edit.overlays.length; i++) {
                    const p = join(workDir, `overlay-${i}.png`);
                    await writeFile(p, edit.overlays[i].buf);
                    overlayPaths.push(p);
                }
            });

            // The finished video has to fit under 10 MB, so its bitrate is capped by its length.
            await step("convert", () => runFfmpeg(buildFfmpegArgs({
                inputPath, outputPath, start, end, edit, overlayPaths,
                targetBytes: TARGET_OUTPUT_BYTES, maxBytes: 10 * MB
            })));

            const outputInfo = await stat(outputPath);
            if (!outputInfo.size || outputInfo.size > 10 * MB) {
                throw fail(400, "The processed video is larger than the 10 MB limit. Choose a shorter section.");
            }

            const newKey = `posts/${uid}/${crypto.randomUUID()}.mp4`;
            await step("save", () => putProcessedVideo(newKey, createReadStream(outputPath), outputInfo.size));

            // The original is no longer needed. The app also asks to delete it, which is harmless to repeat.
            await deleteObject(originalKey).catch(() => {});

            return res.json({ ok: true, key: newKey, size: outputInfo.size, type: "video" });

        } catch (e) {
            if (e.status === 429) res.set("Retry-After", String(e.retryAfter || 60));
            return reply(res, e);
        } finally {
            if (hasSlot) releaseTrimSlot();
            if (workDir) await rm(workDir, { recursive: true, force: true }).catch(() => {});
        }
    });

    // ---------- 4. delete (owner only) ----------
    app.post("/api/files/delete", async (req, res) => {
        try {
            checkConfigured();
            const uid = await authenticatedUid(req);
            limit(`del:${uid}`, 120, 60 * 1000);
            const key = String((req.body || {}).key || "");
            if (!SAFE_KEY.test(key) || ownerOf(key) !== uid) throw fail(403, "You cannot delete this file.");

            // Review files and evidence can only be removed shortly after upload.
            if (isSensitiveRule(ruleForKey(key))) {
                const info = await headObject(key);
                if (info && info.lastModified && Date.now() - info.lastModified > SENSITIVE_DELETE_WINDOW_MS) {
                    throw fail(403, "This file can no longer be deleted. Contact support if it must be removed.");
                }
            }

            await deleteObject(key);
            fileOkCache.delete(key);
            return res.json({ ok: true });
        } catch (e) {
            if (e.status === 429) res.set("Retry-After", String(e.retryAfter || 60));
            return reply(res, e);
        }
    });
}
