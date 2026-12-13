// overlay-render.js — text and stickers placed on a video.
//
// On screen they are normal page elements (so they can be dragged). For the final video each one is drawn here
// into a see-through PNG, using the SAME proportions, and the server places the PNGs on the video. Drawing them
// in the browser means fonts and emoji look exactly as they did while editing, with nothing to install on the server.

export const REF_W = 1080;       // an overlay is drawn as if the video frame were this many pixels wide
export const MAX_OVERLAYS = 12;
export const MAX_TEXT = 80;

export const STICKERS = ["😀", "😂", "😍", "🥳", "😎", "🤩", "🔥", "💯", "👏", "🙌", "❤️", "🎉", "✨", "⭐", "🚀", "👍",
    "🙏", "💪", "🤝", "🏆", "🎓", "💼", "📚", "💡", "📢", "📍", "✅", "❗", "❓", "🇳🇬", "🌍", "☀️", "🌙", "🍀", "🎵", "🎁"];

export const BADGES = [
    { label: "NEW", color: "#000000", bg: "#ffcc00" },
    { label: "SALE", color: "#ffffff", bg: "#ff3b5c" },
    { label: "HOT 🔥", color: "#ffffff", bg: "#ff6a00" },
    { label: "LIVE", color: "#ffffff", bg: "#e11d48" },
    { label: "WOW!", color: "#000000", bg: "#38bdf8" },
    { label: "OPEN", color: "#ffffff", bg: "#16a34a" },
    { label: "100%", color: "#ffffff", bg: "#7c3aed" },
    { label: "#MudyHub", color: "#ffcc00", bg: "#111111" }
];

export const TEXT_COLORS = ["#ffffff", "#000000", "#ffcc00", "#ff3b5c", "#38bdf8", "#22c55e", "#a855f7", "#ff8a00"];

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const uid = () => "o" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

// x and y are the centre of the item as a fraction of the frame (0..1). size is a fraction of the frame width.
// start and end are seconds of the FINISHED video; end null means "until the end".
export function newTextOverlay() {
    return { id: uid(), kind: "text", text: "Your text", color: "#ffffff", bg: null, bold: true, size: 0.07, x: 0.5, y: 0.5, rot: 0, start: 0, end: null };
}
export function newStickerOverlay(emoji) {
    return { id: uid(), kind: "sticker", text: emoji, color: "#ffffff", bg: null, bold: false, size: 0.18, x: 0.5, y: 0.45, rot: 0, start: 0, end: null };
}
export function newBadgeOverlay(badge) {
    return { id: uid(), kind: "text", text: badge.label, color: badge.color, bg: badge.bg, bold: true, size: 0.07, x: 0.5, y: 0.2, rot: 0, start: 0, end: null };
}

export const EMOJI_FONTS = '"Apple Color Emoji","Segoe UI Emoji","Noto Color Emoji",sans-serif';
export const TEXT_FONTS = "Poppins, Inter, Arial, sans-serif";

export function overlayFont(o, px) {
    return o.kind === "sticker" ? `${px}px ${EMOJI_FONTS}` : `${o.bold ? 800 : 500} ${px}px ${TEXT_FONTS}`;
}

// How the item is laid out at a given font size (shared by the drawing and the on-screen look).
export function layoutMetrics(ctx, o, px) {
    ctx.font = overlayFont(o, px);
    const lines = String(o.text || "").split("\n").slice(0, 4);
    const widths = lines.map(l => ctx.measureText(l).width);
    const maxW = Math.max(1, ...widths);
    const lh = px * 1.2;
    const padX = o.bg ? px * 0.45 : 0, padY = o.bg ? px * 0.28 : 0;
    return { lines, maxW, lh, totalH: lh * lines.length, padX, padY, boxW: maxW + padX * 2, boxH: lh * lines.length + padY * 2 };
}

function roundRect(ctx, x, y, w, h, r) {
    r = Math.min(r, w / 2, h / 2);
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r); ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r); ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
}

// Draw one item into its own transparent picture. Returns { png (data URL), width, height, frac }.
// frac is the picture's width as a fraction of the video frame's width, which is what the server needs.
export function renderOverlayPng(o) {
    // normally drawn at full detail; if the picture would be too big for the server, it is drawn smaller (the video
    // frame is only 1280 pixels at most, so a smaller picture still looks sharp)
    for (const k of [1, 0.7, 0.5, 0.35]) {
        const r = drawOverlay(o, k);
        if (r.png.length < 700000 || k === 0.35) return r;
    }
}

function drawOverlay(o, k) {
    const px = Math.max(8, clamp(Number(o.size) || 0.07, 0.03, 0.6) * REF_W) * k;
    const probe = document.createElement("canvas").getContext("2d");
    const m = layoutMetrics(probe, o, px);
    const rad = ((Number(o.rot) || 0) * Math.PI) / 180;
    const rw = Math.abs(m.boxW * Math.cos(rad)) + Math.abs(m.boxH * Math.sin(rad));
    const rh = Math.abs(m.boxW * Math.sin(rad)) + Math.abs(m.boxH * Math.cos(rad));
    const margin = Math.ceil(px * 0.3);                                   // room for the soft shadow
    const W = Math.min(2000, Math.ceil(rw + margin * 2)), H = Math.min(2000, Math.ceil(rh + margin * 2));

    const c = document.createElement("canvas");
    c.width = W; c.height = H;
    const ctx = c.getContext("2d");
    ctx.translate(W / 2, H / 2);
    ctx.rotate(rad);
    ctx.font = overlayFont(o, px);
    ctx.textAlign = "center"; ctx.textBaseline = "middle";
    if (o.bg) {
        roundRect(ctx, -m.boxW / 2, -m.boxH / 2, m.boxW, m.boxH, px * 0.35);
        ctx.fillStyle = String(o.bg); ctx.fill();
    } else if (o.kind !== "sticker") {
        ctx.shadowColor = "rgba(0,0,0,0.45)"; ctx.shadowBlur = px * 0.15;
    }
    ctx.fillStyle = String(o.color || "#ffffff");
    m.lines.forEach((l, i) => ctx.fillText(l, 0, -m.totalH / 2 + m.lh * (i + 0.5)));
    return { png: c.toDataURL("image/png"), width: W, height: H, frac: (W / k) / REF_W };
}
