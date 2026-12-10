// video-edit.js — turns the editor's choices (cut, speed, sound, rotation, look) into an ffmpeg command.
// Server only. Everything that arrives from the app is cleaned first, so nothing odd can reach ffmpeg.
import { sanitizeSpec, ffmpegColorFilters } from "./filters.js";

export const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 2];
export const MAX_SOURCE_SECONDS = 120;     // the part of the original that may be used
export const MAX_OUTPUT_SECONDS = 120;     // how long the finished video may be

export function sanitizeEdit(raw) {
    const e = raw && typeof raw === "object" ? raw : {};
    let speed = 1;
    const asked = Number(e.speed);
    if (Number.isFinite(asked)) speed = SPEEDS.reduce((best, s) => (Math.abs(s - asked) < Math.abs(best - asked) ? s : best), 1);
    const rotate = [0, 90, 180, 270].includes(Number(e.rotate)) ? Number(e.rotate) : 0;
    return { speed, rotate, mute: e.mute === true, spec: sanitizeSpec(e.filter, { video: true }) };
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

export function buildFfmpegArgs({ inputPath, outputPath, start, end, edit, targetBytes, maxBytes }) {
    const seconds = end - start;
    const outSeconds = outputSeconds(start, end, edit.speed);
    const audioBps = edit.mute ? 0 : 96000;
    // the video bitrate is capped so the whole file fits under the size limit
    const videoBps = Math.max(150000, Math.min(3500000, Math.floor((targetBytes * 8) / outSeconds - audioBps)));

    const args = [
        "-y",
        "-ss", String(start),
        "-t", String(seconds),                 // how much of the original to read
        "-i", inputPath,
        "-map", "0:v:0"
    ];
    if (!edit.mute) args.push("-map", "0:a?");
    args.push(
        "-vf", videoFilters(edit).join(","),
        "-c:v", "libx264",
        "-preset", "ultrafast",
        "-crf", "27",
        "-maxrate", String(videoBps),
        "-bufsize", String(videoBps * 2),
        "-pix_fmt", "yuv420p"
    );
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
