import { readdirSync } from "node:fs";
import { extname, join } from "node:path";
import { TaktError, ffprobeJson } from "../shared/exec.mjs";

export const VIDEO_EXT = new Set([".mp4", ".mov", ".mkv", ".webm", ".m4v", ".avi", ".ts", ".mts"]);

export const ratio = (text) => {
  const [n, d] = String(text ?? "0/0").split("/").map(Number);
  return d ? n / d : 0;
};

/** Reads duration, fps, codec, pixel format and audio presence for every clip in `dir`, in name order. */
export function probeClips(dir) {
  const warnings = [];
  let names;
  try {
    names = readdirSync(dir).filter((n) => VIDEO_EXT.has(extname(n).toLowerCase()) && !n.startsWith("."));
  } catch (e) {
    throw new TaktError(`cannot read clips folder: ${e.message}`);
  }
  // Code-unit order, not locale order: the same seed must give the same edit on every machine.
  const clips = names.sort().flatMap((name) => {
    try {
      const info = ffprobeJson(join(dir, name), ["-show_entries",
        "format=duration:stream=codec_type,codec_name,pix_fmt,avg_frame_rate,duration,color_transfer:stream_disposition=attached_pic"]);
      const video = info.streams.find((s) => s.codec_type === "video" && !s.disposition?.attached_pic);
      const duration = Number(video?.duration ?? info.format?.duration);
      if (!video || !(duration > 0)) throw new Error("no video stream with a known duration");
      if (["smpte2084", "arib-std-b67"].includes(video.color_transfer))
        warnings.push(`${name}: HDR footage; the bake script does not tone-map it`);
      return [{ name, duration, fps: ratio(video.avg_frame_rate), codec: video.codec_name, pixFmt: video.pix_fmt,
        hasAudio: info.streams.some((s) => s.codec_type === "audio") }];
    } catch (e) {
      warnings.push(`${name}: skipped (${e.message.split("\n").pop()})`);
      return [];
    }
  });
  if (!clips.length) throw new TaktError(`no usable video clips in ${dir}${warnings.map((w) => `\n  ${w}`).join("")}`);
  return { clips, warnings };
}
