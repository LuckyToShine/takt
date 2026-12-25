import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { mulberry32 } from "../../src/shared/prng.mjs";
import { run } from "../../src/shared/exec.mjs";

const SR = 48000;

/** Kick and hat pattern as 16-bit mono WAV. The first beat lands at `offset`; beat 1 of each bar is accented. */
export function writeBeatWav(file, { bpm = 120, seconds = 4, offset = 0, drops = [] } = {}) {
  const n = Math.round(seconds * SR);
  const x = new Float64Array(n);
  const noise = mulberry32(7);
  const add = (t, len, fn) => {
    const start = Math.round(t * SR);
    for (let i = 0; i < len * SR && start + i < n; i++) x[start + i] += fn(i / SR);
  };
  for (let k = 0, t; (t = offset + (k * 60) / bpm) < seconds; k++) {
    const gain = k % 4 === 0 ? 0.6 : 0.3;
    add(t, 0.12, (s) => gain * Math.sin(2 * Math.PI * (50 * s + 4 * (1 - Math.exp(-s * 30)))) * Math.exp(-s * 25));
    add(t, 0.02, (s) => gain * 0.4 * (noise() * 2 - 1) * Math.exp(-s * 250));
    add(t + 30 / bpm, 0.02, (s) => 0.05 * (noise() * 2 - 1) * Math.exp(-s * 200));
  }
  for (const t of drops) add(t, 0.5, (s) => 0.5 * (noise() * 2 - 1) * Math.exp(-s * 6));
  const wav = Buffer.alloc(44 + n * 2);
  wav.write("RIFF", 0); wav.writeUInt32LE(36 + n * 2, 4); wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(SR, 24); wav.writeUInt32LE(SR * 2, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34);
  wav.write("data", 36); wav.writeUInt32LE(n * 2, 40);
  x.forEach((v, i) => wav.writeInt16LE(Math.round(Math.max(-1, Math.min(1, v)) * 32767), 44 + i * 2));
  writeFileSync(file, wav);
}

/** A tiny coloured test clip. `args` override the encoder settings. */
export function writeClip(file, { seconds = 3, rate = 30, size = "160x90", args = [] } = {}) {
  run("ffmpeg", ["-nostdin", "-v", "error", "-y", "-f", "lavfi", "-i", `testsrc2=s=${size}:r=${rate}:d=${seconds}`,
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", ...args, file]);
}

export function makeFixtures(dir) {
  const clips = join(dir, "clips");
  mkdirSync(clips, { recursive: true });
  const music = join(dir, "beat-120.wav");
  writeBeatWav(music, { drops: [2] });
  writeClip(join(clips, "alpha.mp4"));
  writeClip(join(clips, "bravo it's 24.mp4"), { rate: 24, size: "90x160" });
  writeClip(join(clips, "charlie.mkv"), { seconds: 2, rate: 60, args: ["-pix_fmt", "yuv444p"] });
  return { music, clips };
}
