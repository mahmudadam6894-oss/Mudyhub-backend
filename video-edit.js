// video-edit.js — turns the editor's choices (cut, speed, sound, rotation, look) into an ffmpeg command.
// Server only. Everything that arrives from the app is cleaned first, so nothing odd can reach ffmpeg.
import { sanitizeSpec, ffmpegColorFilters } from "./filters.js";

export const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 2];
export const MAX_SOURCE_SECONDS = 120;     // the part of the original that may be used
export const MAX_OUTPUT_SECONDS = 120;     // how long the finished video may be
export const MAX_OVERLAYS = 12;            // texts and stickers placed on a video
const MAX_OVERLAY_BYTES = 600 * 1024;      // one picture
const MAX_OVERLAYS_TOTAL = 3 * 1024 * 1024;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const clampNum = (v, lo, hi, fallback) => { const n = Number(v); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : fallback; };

// Text and stickers arrive as see-through PNG pictures made by the app. Only real PNGs of a sensible size are kept.
export function parseOverlays(raw) {
    if (!Array.isArray(raw)) return [];
    const out = [];
    let total = 0;
    for (const o of raw.slice(0, MAX_OVERLAYS)) {
        const m = /^data:image\/png;base64,([A-Za-z0-9+/=]+)$/.exec(String((o && o.png) || ""));
        if (!m) continue;
        const buf = Buffer.from(m[1], "base64");
        if (buf.length < 67 || buf.length > MAX_OVERLAY_BYTES || !buf.subarray(0, 8).equals(PNG_SIGNATURE)) continue;
        total += buf.length;
        if (total > MAX_OVERLAYS_TOTAL) break;
        const w = buf.readUInt32BE(16), h = buf.readUInt32BE(20);          // size is stored in the PNG header
        if (!w || !h || w > 2200 || h > 2200) continue;
        out.push({
            buf, w, h,
            cx: clampNum(o.cx, 0, 1, 0.5), cy: clampNum(o.cy, 0, 1, 0.5),
            frac: clampNum(o.frac, 0.02, 1, 0.3),                            // picture width as a fraction of the video width
            start: clampNum(o.start, 0, 100000, 0),
            end: o.end == null ? null : clampNum(o.end, 0, 100000, null)      // seconds of the FINISHED video
        });
    }
    return out;
}

export function sanitizeEdit(raw) {
    const e = raw && typeof raw === "object" ? raw : {};
    let speed = 1;
    const asked = Number(e.speed);
    if (Number.isFinite(asked)) speed = SPEEDS.reduce((best, s) => (Math.abs(s - asked) < Math.abs(best - asked) ? s : best), 1);
    const rotate = [0, 90, 180, 270].includes(Number(e.rotate)) ? Number(e.rotate) : 0;
    return { speed, rotate, mute: e.mute === true, spec: sanitizeSpec(e.filter, { video: true }), overlays: parseOverlays(e.overlays) };
}

export const outputSeconds = (start, end, speed) => (end - start) / speed;

// The video filters, in the order they run: shrink first (fewer pixels to work on), then turn, then colour, then speed.
export function videoFilters(edit) {
    const f = ["scale=w='if(gt(iw,ih),min(1280,iw),-2)':h='if(gt(iw,ih),-2,min(1280,ih))'"];
    if (edit.rotate === 90) f.push("transpose=1");
    else if (edit.rotate === 180) f.push("transpose=1", "transpose=1");
    else if (edit.rotate === 270) f.push("transpose=2");
    f.push(...ffmpegColorFilters(edit.spec));
    if (edit.speed !== 1) {
        f.push(`setpts=PTS/${edit.speed}`);
        if (edit.speed > 1) f.push("fps=30");          // faster playback must not double the frame rate
    }
    return f;
}

// Which overlays are ever visible in a finished video of this length (with their file path), in order.
function visibleOverlays(edit, outSeconds, overlayPaths) {
    const list = [];
    (edit.overlays || []).forEach((o, i) => {
        const path = overlayPaths && overlayPaths[i];
        if (!path) return;
        const from = Math.min(o.start, outSeconds);
        const to = o.end == null ? outSeconds : Math.min(o.end, outSeconds);
        if (to <= from + 0.05) return;                         // never on screen
        list.push({ o, path, from, to });
    });
    return list;
}

// In scale2ref, iw is the width of the REFERENCE (the video) and main_a is the aspect of the picture being scaled.
// The video is shrunk, turned, coloured and sped up first; the pictures are then placed on the finished frames,
// so they are never recoloured and their times follow the finished video.
export function overlayGraph(edit, shown) {
    const parts = [`[0:v:0]${videoFilters(edit).join(",")}[b0]`];
    let cur = "b0";
    shown.forEach(({ o, from, to }, i) => {
        parts.push(`[${i + 1}:v]format=rgba[o${i}]`);
        parts.push(`[o${i}][${cur}]scale2ref=w='iw*${o.frac.toFixed(5)}':h='ow/main_a'[ov${i}][ref${i}]`);
        parts.push(`[ref${i}][ov${i}]overlay=x='W*${o.cx.toFixed(5)}-w/2':y='H*${o.cy.toFixed(5)}-h/2':enable='between(t,${from.toFixed(3)},${to.toFixed(3)})':format=auto[b${i + 1}]`);
        cur = `b${i + 1}`;
    });
    parts.push(`[${cur}]format=yuv420p[vout]`);
    return parts.join(";");
}

export function buildFfmpegArgs({ inputPath, outputPath, start, end, edit, targetBytes, maxBytes, overlayPaths }) {
    const seconds = end - start;
    const outSeconds = outputSeconds(start, end, edit.speed);
    const audioBps = edit.mute ? 0 : 96000;
    // the video bitrate is capped so the whole file fits under the size limit
    const videoBps = Math.max(150000, Math.min(3500000, Math.floor((targetBytes * 8) / outSeconds - audioBps)));

    const shown = visibleOverlays(edit, outSeconds, overlayPaths);
    const args = [
        "-y",
        "-ss", String(start),
        "-t", String(seconds),                 // how much of the original to read
        "-i", inputPath
    ];
    for (const sh of shown) args.push("-loop", "1", "-framerate", "30", "-t", (outSeconds + 2).toFixed(3), "-i", sh.path);
    if (shown.length) args.push("-filter_complex", overlayGraph(edit, shown), "-map", "[vout]");
    else args.push("-map", "0:v:0");
    if (!edit.mute) args.push("-map", "0:a?");
    if (!shown.length) args.push("-vf", videoFilters(edit).join(","));
    args.push(
        "-c:v", "libx264",
        "-preset", "ultrafast",
        "-crf", "27",
        "-maxrate", String(videoBps),
        "-bufsize", String(videoBps * 2),
        "-pix_fmt", "yuv420p"
    );
    if (shown.length) args.push("-t", outSeconds.toFixed(3));           // the looped pictures never end by themselves
    if (edit.mute) args.push("-an");
    else {
        if (edit.speed !== 1) args.push("-af", `atempo=${edit.speed}`);
        args.push("-c:a", "aac", "-b:a", String(audioBps / 1000) + "k", "-ac", "2");
    }
    args.push(
        "-threads", "2",
        "-map_metadata", "-1",                 // removes location and device details
        "-movflags", "+faststart",
        "-sn", "-dn",
        "-fs", String(maxBytes),               // hard stop if the file would pass the limit
        outputPath
    );
    return args;
}
