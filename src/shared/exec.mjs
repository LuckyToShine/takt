import { spawnSync } from "node:child_process";

/** An error the CLI prints without a stack trace. */
export class TaktError extends Error {}

export const PYTHON = process.env.TAKT_PYTHON || "python3";

/** Runs a program without a shell and returns its stdout; throws TaktError on any failure. */
export function run(cmd, args, { timeout = 600_000, cwd } = {}) {
  const r = spawnSync(cmd, args, {
    cwd, timeout, encoding: "utf8", maxBuffer: 1 << 28, windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (r.error?.code === "ENOENT") throw new TaktError(`${cmd} not found on PATH; run "takt doctor"`);
  if (r.error) throw new TaktError(`${cmd} failed: ${r.error.message}`);
  if (r.status !== 0) {
    const detail = r.stderr.trim().split("\n").slice(-4).join("\n") || `signal ${r.signal}`;
    throw new TaktError(`${cmd} exited with ${r.status}: ${detail}`);
  }
  return r.stdout;
}

export function ffprobeJson(file, args) {
  // "file:" stops ffprobe from reading a name such as "a:b.mp4" as a protocol.
  return JSON.parse(run("ffprobe", ["-v", "error", "-of", "json", ...args, `file:${file}`]));
}
