import { fileURLToPath } from "node:url";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { TaktError, PYTHON, run } from "../shared/exec.mjs";
import { validateBeatgrid } from "../shared/schema.mjs";

const SCRIPT = fileURLToPath(new URL("./takt_analyze.py", import.meta.url));

export function analyze(audio, { fps = 60, minBpm = 70, maxBpm = 190, beatsPerBar = 4, maxImpacts = 32 } = {}) {
  if (!existsSync(audio)) throw new TaktError(`audio file not found: ${audio}`);
  if (!(minBpm >= 20 && maxBpm <= 400 && minBpm < maxBpm)) throw new TaktError("BPM range must satisfy 20 <= min < max <= 400");
  const out = run(PYTHON, [
    "-I", SCRIPT, "--fps", fps, "--min-bpm", minBpm, "--max-bpm", maxBpm,
    "--beats-per-bar", beatsPerBar, "--max-impacts", maxImpacts, "--", resolve(audio),
  ].map(String));
  return validateBeatgrid(JSON.parse(out));
}
