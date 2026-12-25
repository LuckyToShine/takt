#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { analyze } from "../src/analyzer/index.mjs";
import { bundle, preflight } from "../src/preflight/bundle.mjs";
import { scaffold } from "../src/scaffolder/generate-project.mjs";
import { TaktError, PYTHON, run } from "../src/shared/exec.mjs";

const HELP = `takt: beat-grid & impact-frame auto-cutter for HyperFrames

  takt analyze <audio> [-o beatgrid.json] [--min-bpm 70] [--max-bpm 190]
               [--beats-per-bar 4] [--max-impacts 32] [--fps 60]
  takt scaffold --beatgrid <json> --clips <dir> --music <audio> --out <dir> [cut options]
  takt preflight <project> [--bundle <dir>] [--fps 60] [--json]
  takt all --clips <dir> --music <audio> --out <dir> [analyze and cut options]
  takt doctor

Cut options:
  --every <1|2|4|8|16>   beats per shot; halved in loud passages, doubled in quiet ones (4)
  --impacts <n>          impact frames to bake (one per 8 s)
  --direction <dir>      left, right, up or down (left)
  --size <WxH>           output size (1920x1080)
  --seconds <n>          stop the edit early (full track)
  --seed <text>          same seed, same edit (1)
  --force                overwrite the generated files of an existing project

Exit codes: 0 done, 1 failed or preflight found errors, 2 wrong usage.`;

class UsageError extends Error {}

const S = { type: "string" }, B = { type: "boolean" };
const ANALYZE = { "min-bpm": S, "max-bpm": S, "beats-per-bar": S, "max-impacts": S };
const CUT = { clips: S, music: S, out: S, every: S, impacts: S, direction: S, size: S, seconds: S, seed: S, force: B };

function parse(argv, options, positionals = 0) {
  let r;
  try {
    r = parseArgs({ args: argv, options, allowPositionals: true });
  } catch (e) {
    throw new UsageError(e.message);
  }
  if (r.positionals.length !== positionals) throw new UsageError(`expected ${positionals} path argument(s), got ${r.positionals.length}`);
  return { ...r.values, args: r.positionals };
}

function number(o, name, { int = false, min = 0 } = {}) {
  if (o[name] === undefined) return undefined;
  const n = Number(o[name]);
  if (o[name].trim() === "" || !Number.isFinite(n) || n < min || (int && !Number.isInteger(n)))
    throw new UsageError(`--${name} needs ${int ? "a whole number" : "a number"} of ${min} or more`);
  return n;
}

const need = (o, ...names) => {
  for (const n of names) if (!o[n]) throw new UsageError(`--${n} is required`);
};

const analyzeOptions = (o) => ({
  minBpm: number(o, "min-bpm"), maxBpm: number(o, "max-bpm"),
  beatsPerBar: number(o, "beats-per-bar", { int: true, min: 1 }), maxImpacts: number(o, "max-impacts", { int: true }),
});

function cutOptions(o) {
  const size = /^(\d+)x(\d+)$/.exec(o.size ?? "1920x1080");
  if (!size) throw new UsageError("--size needs WIDTHxHEIGHT, for example 1080x1920");
  return {
    clipsDir: o.clips, music: o.music, out: o.out, width: Number(size[1]), height: Number(size[2]), force: o.force,
    every: number(o, "every", { int: true, min: 1 }), impactCount: number(o, "impacts", { int: true }),
    seconds: number(o, "seconds"), direction: o.direction, seed: o.seed,
  };
}

const warn = (text) => console.error(`warning: ${text}`);
const writeJson = (file, value) => writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);

function reportGrid(grid) {
  const { bpm, confidence, steady, beatsPerBar } = grid.tempo;
  console.log(`${bpm} BPM${steady ? "" : " (varies)"}, ${grid.beats.length} beats, ${grid.downbeats.length} bars of ${beatsPerBar}, ${grid.impacts.length} impact candidates`);
  if (confidence < 0.2) warn("the beat is weak in this track; check the cuts by ear");
}

function reportScaffold({ plan, warnings, files }, out) {
  warnings.forEach(warn);
  console.log(`${plan.shots.length} shots, ${plan.shots.filter((s) => s.impact).length} impacts, ${(plan.frames / plan.fps).toFixed(2)} s in ${out}: ${files.join(", ")}`);
  console.log(`next: bash "${join(out, "bake-impacts.sh")}"`);
}

function reportPreflight(report, json) {
  if (json) return console.log(JSON.stringify(report, null, 2));
  for (const f of report.findings) console.log(`${f.severity.padEnd(7)} ${f.file}${f.line ? `:${f.line}` : ""}  ${f.code}: ${f.message}`);
  console.log(`preflight ${report.ok ? "passed" : "FAILED"}: ${report.errors} errors, ${report.warnings} warnings`);
}

function doctor() {
  const checks = {
    node: () => { if (Number(process.versions.node.split(".")[0]) < 22) throw new Error(`${process.version}; needs 22 or newer`); return process.version; },
    python: () => run(PYTHON, ["-c", "import sys; assert sys.version_info >= (3, 11), 'needs 3.11 or newer'; print(sys.version.split()[0])"]).trim(),
    numpy: () => run(PYTHON, ["-c", "import numpy; print(numpy.__version__)"]).trim(),
    ffmpeg: () => run("ffmpeg", ["-version"]).split(" ")[2],
    ffprobe: () => run("ffprobe", ["-version"]).split(" ")[2],
    libx264: () => { if (!/\blibx264\b/.test(run("ffmpeg", ["-v", "error", "-encoders"]))) throw new Error("this ffmpeg cannot encode H.264"); return "found"; },
    "AV1 decoder": () => { if (!/\b(libdav1d|libaom-av1|av1)\b/.test(run("ffmpeg", ["-v", "error", "-decoders"]))) throw new Error("AV1 clips cannot be baked"); return "found"; },
    gsap: () => createRequire(import.meta.url)("gsap/package.json").version,
  };
  let ok = true;
  for (const [name, check] of Object.entries(checks)) {
    try {
      console.log(`ok       ${name}  ${check()}`);
    } catch (e) {
      ok = false;
      console.log(`MISSING  ${name}  ${e.message.split("\n").pop()}`);
    }
  }
  return ok ? 0 : 1;
}

const commands = {
  analyze(argv) {
    const o = parse(argv, { ...ANALYZE, fps: S, out: { ...S, short: "o" } }, 1);
    const grid = analyze(o.args[0], { ...analyzeOptions(o), fps: number(o, "fps", { min: 1 }) });
    const out = o.out ?? "beatgrid.json";
    writeJson(out, grid);
    reportGrid(grid);
    console.log(`wrote ${out}`);
  },
  scaffold(argv) {
    const o = parse(argv, { ...CUT, beatgrid: S });
    need(o, "beatgrid", "clips", "music", "out");
    const cut = cutOptions(o);
    let beatgrid;
    try {
      beatgrid = JSON.parse(readFileSync(o.beatgrid, "utf8"));
    } catch (e) {
      throw new TaktError(`cannot read ${o.beatgrid}: ${e.message}`);
    }
    reportScaffold(scaffold({ beatgrid, ...cut }), o.out);
  },
  async preflight(argv) {
    const o = parse(argv, { bundle: S, fps: S, json: B }, 1);
    const options = { fps: number(o, "fps", { min: 1 }) };
    const { report, bundled } = o.bundle ? await bundle(o.args[0], o.bundle, options) : preflight(o.args[0], options);
    reportPreflight(report, o.json);
    if (o.bundle && !o.json) console.log(bundled ? `bundled ${report.files.length} files into ${o.bundle}` : "nothing was bundled; fix the errors first");
    return report.ok && bundled !== false ? 0 : 1;
  },
  all(argv) {
    const o = parse(argv, { ...ANALYZE, ...CUT });
    need(o, "clips", "music", "out");
    const cut = cutOptions(o);
    const beatgrid = analyze(o.music, analyzeOptions(o));
    reportGrid(beatgrid);
    const result = scaffold({ beatgrid, ...cut });
    writeJson(join(o.out, "beatgrid.json"), beatgrid);
    reportScaffold(result, o.out);
    const { report } = preflight(o.out, { fps: beatgrid.fps, allowUnbaked: true });
    reportPreflight({ ...report, findings: report.findings.filter((f) => f.code !== "media_not_baked") });
    return report.ok ? 0 : 1;
  },
  doctor: (argv) => (parse(argv, {}), doctor()),
};

const [command, ...rest] = process.argv.slice(2);
try {
  if (!command || ["help", "--help", "-h"].includes(command)) {
    console.log(HELP);
    process.exitCode = command ? 0 : 2;
  } else if (!Object.hasOwn(commands, command)) throw new UsageError(`unknown command "${command}"`);
  else process.exitCode = (await commands[command](rest)) ?? 0;
} catch (e) {
  if (e instanceof UsageError) console.error(`error: ${e.message}\nRun "takt help" for usage.`);
  else if (e instanceof TaktError) console.error(`error: ${e.message}`);
  else console.error(e);
  process.exitCode = e instanceof UsageError ? 2 : 1;
}
