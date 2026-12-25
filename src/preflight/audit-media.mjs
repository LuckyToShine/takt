import { extname } from "node:path";
import { ffprobeJson, run } from "../shared/exec.mjs";
import { ratio, VIDEO_EXT } from "../scaffolder/probe-clips.mjs";

const AUDIO_EXT = new Set([".wav", ".mp3", ".m4a", ".aac", ".flac", ".ogg", ".opus"]);
const MAX_KEY_GAP = 2;

/** Checks that every media file seeks cleanly: H.264, yuv420p, constant `fps`, frequent keyframes. */
export function auditMedia(files, { fps = 60 } = {}) {
  const findings = [], media = [];
  for (const { rel, path } of files) {
    const ext = extname(rel).toLowerCase();
    if (!VIDEO_EXT.has(ext) && !AUDIO_EXT.has(ext)) continue;
    const add = (severity, code, message) => findings.push({ severity, code, file: rel, message });
    try {
      const info = ffprobeJson(path, ["-show_entries",
        "stream=index,codec_type,codec_name,pix_fmt,avg_frame_rate,sample_rate:stream_disposition=attached_pic"]);
      const video = info.streams.find((s) => s.codec_type === "video" && !s.disposition?.attached_pic);
      const audio = info.streams.find((s) => s.codec_type === "audio");
      const row = { file: rel };
      if (video) {
        const packets = run("ffprobe", ["-v", "error", "-select_streams", String(video.index),
          "-show_entries", "packet=pts_time,flags", "-of", "csv=p=0", `file:${path}`])
          .trim().split("\n").map((l) => l.split(",")).filter(([t]) => Number.isFinite(parseFloat(t)))
          .map(([t, flags]) => ({ t: Number(t), key: flags.startsWith("K") })).sort((a, b) => a.t - b.t);
        const steps = packets.slice(1).map((p, i) => p.t - packets[i].t);
        const typical = [...steps].sort((a, b) => a - b)[steps.length >> 1] ?? 0;
        // Matroska stores whole milliseconds, so steady footage still jitters by about 1 ms.
        const cfr = steps.every((s) => Math.abs(s - typical) <= 0.002);
        const rate = cfr && steps.length ? steps.length / (packets.at(-1).t - packets[0].t) : ratio(video.avg_frame_rate);
        const keys = packets.filter((p) => p.key).map((p) => p.t);
        const gap = Math.max(0, ...[...keys.slice(1), packets.at(-1)?.t ?? 0].map((t, i) => t - keys[i]));
        Object.assign(row, { codec: video.codec_name, pixFmt: video.pix_fmt, fps: Math.round(rate * 1000) / 1000, cfr, frames: packets.length });
        if (!packets.length) add("error", "no_video_frames", "the video stream holds no timed frames");
        if (video.codec_name !== "h264") add("error", "codec", `${video.codec_name}; needs h264`);
        if (video.pix_fmt !== "yuv420p") add("error", "pix_fmt", `${video.pix_fmt}; needs yuv420p`);
        if (!cfr) add("error", "variable_frame_rate", "frame times are uneven; re-encode to a constant rate");
        else if (Math.abs(rate - fps) > fps * 0.005) add("error", "frame_rate", `${row.fps} fps; needs ${fps}`);
        if (gap > MAX_KEY_GAP) add("warning", "sparse_keyframes", `${gap.toFixed(1)} s between keyframes slows seeking; use -g ${fps / 2}`);
      }
      if (audio) {
        row.sampleRate = Number(audio.sample_rate);
        if (![44100, 48000].includes(row.sampleRate)) add("warning", "sample_rate", `${row.sampleRate} Hz; use 48000 or 44100`);
      }
      if (!video && !audio) add("error", "no_streams", "no audio or video inside");
      media.push(row);
    } catch (e) {
      add("error", "unreadable_media", e.message.split("\n").pop());
    }
  }
  return { findings, media };
}
