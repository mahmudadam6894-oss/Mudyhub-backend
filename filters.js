// filters.js — ONE definition of "a look", used by the photo editor, the video editor and the server.
//
// A look is a small object (a "spec"). The same spec is turned into
//   • pixels            (photos, in the browser)       -> applyToImageData()
//   • a CSS filter      (live video preview)           -> cssFilter()
//   • an ffmpeg filter  (the real video, on the server) -> ffmpegColorFilters()
// so what you see while editing is what gets published.
//
// This file has no browser-only code, so the backend can import the very same file.

export const NEUTRAL = Object.freeze({
    sepia: 0, grayscale: 0, hue: 0, saturate: 1, brightness: 1, contrast: 1,   // work on photos AND videos
    warmth: 0, fade: 0, vignette: 0, sharpen: 0                                // photos only
});

export const VIDEO_KEYS = ["sepia", "grayscale", "hue", "saturate", "brightness", "contrast"];

export const PRESETS = [
    { id: "none",    label: "Original", spec: {} },
    { id: "vivid",   label: "Vivid",    spec: { saturate: 1.35, contrast: 1.08, brightness: 1.03 } },
    { id: "warm",    label: "Warm",     spec: { sepia: 0.18, saturate: 1.15, hue: -8, brightness: 1.04, warmth: 0.12 } },
    { id: "cool",    label: "Cool",     spec: { hue: 8, saturate: 0.95, brightness: 1.02, warmth: -0.14 } },
    { id: "mono",    label: "Mono",     spec: { grayscale: 1, contrast: 1.05 } },
    { id: "noir",    label: "Noir",     spec: { grayscale: 1, contrast: 1.35, brightness: 0.92, vignette: 0.35 } },
    { id: "fade",    label: "Fade",     spec: { contrast: 0.9, saturate: 0.85, brightness: 1.08, fade: 0.12 } },
    { id: "vintage", label: "Vintage",  spec: { sepia: 0.4, contrast: 0.95, saturate: 0.9, fade: 0.08, vignette: 0.25 } },
    { id: "drama",   label: "Drama",    spec: { contrast: 1.3, saturate: 0.9, brightness: 0.95, vignette: 0.2 } },
    { id: "sunset",  label: "Sunset",   spec: { sepia: 0.25, saturate: 1.4, hue: -12, brightness: 1.02, warmth: 0.2 } },
    { id: "pop",     label: "Pop",      spec: { saturate: 1.6, contrast: 1.15 } },
    { id: "matte",   label: "Matte",    spec: { contrast: 0.88, brightness: 1.05, saturate: 0.9, fade: 0.18 } }
];

const RANGES = {
    sepia: [0, 1], grayscale: [0, 1], hue: [-180, 180], saturate: [0, 3], brightness: [0.3, 2], contrast: [0.3, 2],
    warmth: [-1, 1], fade: [0, 1], vignette: [0, 1], sharpen: [0, 1]
};

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const num = (v, fallback) => (typeof v === "number" && Number.isFinite(v) ? v : fallback);

// Anything that arrives from outside (the app sends it to the server) goes through here first.
export function sanitizeSpec(raw, { video = false } = {}) {
    const out = { ...NEUTRAL };
    const src = raw && typeof raw === "object" ? raw : {};
    for (const key of Object.keys(NEUTRAL)) {
        const [lo, hi] = RANGES[key];
        out[key] = clamp(num(src[key], NEUTRAL[key]), lo, hi);
    }
    if (video) { out.warmth = 0; out.fade = 0; out.vignette = 0; out.sharpen = 0; }
    return out;
}

// Preset (blended by strength 0..1) + the manual sliders.
//   adj: brightness/contrast/saturate/warmth in -100..100, fade/vignette/sharpen in 0..100
export function buildSpec(presetId = "none", strength = 1, adj = {}, { video = false } = {}) {
    const preset = (PRESETS.find(p => p.id === presetId) || PRESETS[0]).spec;
    const k = clamp(num(strength, 1), 0, 1);
    const s = { ...NEUTRAL };
    for (const key of Object.keys(NEUTRAL)) {
        const target = key in preset ? preset[key] : NEUTRAL[key];
        s[key] = NEUTRAL[key] + (target - NEUTRAL[key]) * k;
    }
    const a = adj || {};
    s.brightness *= 1 + num(a.brightness, 0) / 200;
    s.contrast *= 1 + num(a.contrast, 0) / 200;
    s.saturate *= 1 + num(a.saturate, 0) / 100;
    s.warmth += num(a.warmth, 0) / 100;
    s.fade += num(a.fade, 0) / 100;
    s.vignette += num(a.vignette, 0) / 100;
    s.sharpen += num(a.sharpen, 0) / 100;
    return sanitizeSpec(s, { video });
}

export function isNeutral(spec, { video = false } = {}) {
    const s = sanitizeSpec(spec, { video });
    return Object.keys(NEUTRAL).every(k => Math.abs(s[k] - NEUTRAL[k]) < 1e-6);
}

// ---------------------------------------------------------------------------
// The colour maths (the standard CSS filter definitions)
// ---------------------------------------------------------------------------
const mul = (A, B) => A.map((row, i) => [0, 1, 2].map(j => row[0] * B[0][j] + row[1] * B[1][j] + row[2] * B[2][j]));

const sepiaM = a => { const b = 1 - a; return [
    [0.393 + 0.607 * b, 0.769 - 0.769 * b, 0.189 - 0.189 * b],
    [0.349 - 0.349 * b, 0.686 + 0.314 * b, 0.168 - 0.168 * b],
    [0.272 - 0.272 * b, 0.534 - 0.534 * b, 0.131 + 0.869 * b]]; };
const grayM = a => { const b = 1 - a; return [
    [0.2126 + 0.7874 * b, 0.7152 - 0.7152 * b, 0.0722 - 0.0722 * b],
    [0.2126 - 0.2126 * b, 0.7152 + 0.2848 * b, 0.0722 - 0.0722 * b],
    [0.2126 - 0.2126 * b, 0.7152 - 0.7152 * b, 0.0722 + 0.9278 * b]]; };
const satM = s => [
    [0.213 + 0.787 * s, 0.715 - 0.715 * s, 0.072 - 0.072 * s],
    [0.213 - 0.213 * s, 0.715 + 0.285 * s, 0.072 - 0.072 * s],
    [0.213 - 0.213 * s, 0.715 - 0.715 * s, 0.072 + 0.928 * s]];
const hueM = deg => { const r = deg * Math.PI / 180, c = Math.cos(r), s = Math.sin(r); return [
    [0.213 + c * 0.787 - s * 0.213, 0.715 - c * 0.715 - s * 0.715, 0.072 - c * 0.072 + s * 0.928],
    [0.213 - c * 0.213 + s * 0.143, 0.715 + c * 0.285 + s * 0.140, 0.072 - c * 0.072 - s * 0.283],
    [0.213 - c * 0.213 - s * 0.787, 0.715 - c * 0.715 + s * 0.715, 0.072 + c * 0.928 + s * 0.072]]; };

const IDENTITY = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];

// sepia, then grayscale, then hue-rotate, then saturate — combined into one 3x3 matrix
export function colorMatrix(spec) {
    const s = sanitizeSpec(spec);
    let m = IDENTITY;
    if (s.sepia > 0) m = mul(sepiaM(s.sepia), m);
    if (s.grayscale > 0) m = mul(grayM(s.grayscale), m);
    if (s.hue !== 0) m = mul(hueM(s.hue), m);
    if (s.saturate !== 1) m = mul(satM(s.saturate), m);
    return m;
}
const isIdentity = m => m.every((row, i) => row.every((v, j) => Math.abs(v - IDENTITY[i][j]) < 1e-6));

// brightness then contrast, as one 256-entry table
export function toneTable(spec) {
    const s = sanitizeSpec(spec);
    const t = new Uint8ClampedArray(256);
    for (let v = 0; v < 256; v++) {
        const b = clamp((v / 255) * s.brightness, 0, 1);
        t[v] = Math.round(clamp((b - 0.5) * s.contrast + 0.5, 0, 1) * 255);
    }
    return t;
}

// ---------------------------------------------------------------------------
// 1) Photos: pixels (works on anything shaped like ImageData)
// ---------------------------------------------------------------------------
export function applyToImageData(img, specIn) {
    const spec = sanitizeSpec(specIn);
    const { data, width, height } = img;
    const m = colorMatrix(spec);
    const doMatrix = !isIdentity(m);
    const doTone = spec.brightness !== 1 || spec.contrast !== 1;
    const tone = doTone ? toneTable(spec) : null;
    const doWarm = spec.warmth !== 0, doFade = spec.fade > 0, doVig = spec.vignette > 0;
    const wr = 1 + 0.18 * spec.warmth, wg = 1 + 0.02 * spec.warmth, wb = 1 - 0.18 * spec.warmth;
    const fadeK = 1 - 0.6 * spec.fade, fadeL = 0.12 * spec.fade * 255;
    const cx = (width - 1) / 2, cy = (height - 1) / 2;
    const maxD = Math.sqrt(cx * cx + cy * cy) || 1;

    if (doMatrix || doTone || doWarm || doFade || doVig) {
        for (let y = 0; y < height; y++) {
            for (let x = 0; x < width; x++) {
                const i = (y * width + x) * 4;
                let r = data[i], g = data[i + 1], b = data[i + 2];

                if (doMatrix) {
                    const nr = m[0][0] * r + m[0][1] * g + m[0][2] * b;
                    const ng = m[1][0] * r + m[1][1] * g + m[1][2] * b;
                    const nb = m[2][0] * r + m[2][1] * g + m[2][2] * b;
                    r = nr < 0 ? 0 : nr > 255 ? 255 : Math.round(nr);
                    g = ng < 0 ? 0 : ng > 255 ? 255 : Math.round(ng);
                    b = nb < 0 ? 0 : nb > 255 ? 255 : Math.round(nb);
                }
                if (doTone) { r = tone[r]; g = tone[g]; b = tone[b]; }
                if (doWarm) { r *= wr; g *= wg; b *= wb; }
                if (doFade) { r = r * fadeK + fadeL; g = g * fadeK + fadeL; b = b * fadeK + fadeL; }
                if (doVig) {
                    const dx = x - cx, dy = y - cy;
                    const d = Math.sqrt(dx * dx + dy * dy) / maxD;          // 0 centre .. 1 corner
                    const t = d <= 0.45 ? 0 : d >= 1 ? 1 : (d - 0.45) / 0.55;
                    const f = 1 - spec.vignette * (t * t * (3 - 2 * t));
                    r *= f; g *= f; b *= f;
                }
                data[i] = r < 0 ? 0 : r > 255 ? 255 : r;
                data[i + 1] = g < 0 ? 0 : g > 255 ? 255 : g;
                data[i + 2] = b < 0 ? 0 : b > 255 ? 255 : b;
            }
        }
    }

    if (spec.sharpen > 0 && width > 2 && height > 2) sharpen(img, spec.sharpen);
    return img;
}

function sharpen(img, amount) {
    const { data, width, height } = img;
    const src = new Uint8ClampedArray(data);
    const k = amount * 1.2;
    for (let y = 1; y < height - 1; y++) {
        for (let x = 1; x < width - 1; x++) {
            const i = (y * width + x) * 4;
            for (let c = 0; c < 3; c++) {
                const v = src[i + c] * (1 + 4 * k) - k * (src[i - 4 + c] + src[i + 4 + c] + src[i - width * 4 + c] + src[i + width * 4 + c]);
                data[i + c] = v < 0 ? 0 : v > 255 ? 255 : v;
            }
        }
    }
}

// ---------------------------------------------------------------------------
// 2) Video preview in the browser: a CSS filter string (video keys only)
// ---------------------------------------------------------------------------
export function cssFilter(specIn) {
    const s = sanitizeSpec(specIn, { video: true });
    const f = [];
    if (s.sepia > 0) f.push(`sepia(${r4(s.sepia)})`);
    if (s.grayscale > 0) f.push(`grayscale(${r4(s.grayscale)})`);
    if (s.hue !== 0) f.push(`hue-rotate(${r4(s.hue)}deg)`);
    if (s.saturate !== 1) f.push(`saturate(${r4(s.saturate)})`);
    if (s.brightness !== 1) f.push(`brightness(${r4(s.brightness)})`);
    if (s.contrast !== 1) f.push(`contrast(${r4(s.contrast)})`);
    return f.length ? f.join(" ") : "none";
}
const r4 = v => Math.round(v * 10000) / 10000;

// ---------------------------------------------------------------------------
// 3) The real video: ffmpeg filters, same maths as the pixels above
// ---------------------------------------------------------------------------
export function ffmpegColorFilters(specIn) {
    const s = sanitizeSpec(specIn, { video: true });
    const out = [];
    const m = colorMatrix(s);
    if (!isIdentity(m)) {
        const n = ["rr", "rg", "rb", "gr", "gg", "gb", "br", "bg", "bb"];
        const vals = m.flat().map(v => clamp(v, -2, 2).toFixed(5));
        out.push("colorchannelmixer=" + n.map((k, i) => `${k}=${vals[i]}`).join(":"));
    }
    if (s.brightness !== 1 || s.contrast !== 1) {
        const e = `clip((clip(val/maxval*${s.brightness.toFixed(5)},0,1)-0.5)*${s.contrast.toFixed(5)}+0.5,0,1)*maxval`;
        out.push(`lutrgb=r='${e}':g='${e}':b='${e}'`);
    }
    return out;
}
