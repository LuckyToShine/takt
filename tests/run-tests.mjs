import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { analyze } from "../src/analyzer/index.mjs";
import { lintDeterminism, maskJs } from "../src/preflight/lint-determinism.mjs";
import { assignCuts } from "../src/scaffolder/assign-cuts.mjs";
import { run } from "../src/shared/exec.mjs";
import { mulberry32 } from "../src/shared/prng.mjs";
import { PLAN_SCHEMA, validateBeatgrid, validatePlan } from "../src/shared/schema.mjs";
import { makeFixtures, writeBeatWav, writeClip } from "./fixtures/make-fixtures.mjs";

const BIN = fileURLToPath(new URL("../bin/takt.mjs", import.meta.url));
const tmp = mkdtempSync(join(tmpdir(), "takt-test-"));
const cli = (...args) => {
  const r = spawnSync(process.execPath, [BIN, ...args.map(String)], { encoding: "utf8", cwd: tmp });
  return { code: r.status, out: r.stdout, err: r.stderr };
};
const codes = (r) => new Set(JSON.parse(r.out).findings.filter((f) => f.severity === "error").map((f) => f.code));
const near = (a, b, tol, what) => assert.ok(Math.abs(a - b) <= tol, `${what}: ${a} is not within ${tol} of ${b}`);

const started = performance.now();
let failed = 0, passed = 0;
async function test(name, fn) {
  const t = performance.now();
  try {
    await fn();
    passed++;
    console.log(`ok    ${name} (${Math.round(performance.now() - t)} ms)`);
  } catch (e) {
    failed++;
    console.log(`FAIL  ${name}\n      ${e.stack.split("\n").slice(0, 6).join("\n      ")}`);
  }
}

const { music, clips } = makeFixtures(tmp);
const project = join(tmp, "project");
let grid, plan;

await test("analyze: 120 BPM fixture gives exact beats, bars and top impact", () => {
  const r = cli("analyze", music, "-o", "beatgrid.json");
  assert.equal(r.code, 0, r.err);
  grid = JSON.parse(readFileSync(join(tmp, "beatgrid.json"), "utf8"));
  near(grid.tempo.bpm, 120, 0.05, "bpm");
  assert.deepEqual(grid.beats.map((b) => b.frame), [0, 30, 60, 90, 120, 150, 180, 210]);
  assert.deepEqual(grid.beats.filter((b) => b.downbeat).map((b) => b.index), [0, 4]);
  assert.equal(grid.impacts[0].frame, 120, "the noise drop at 2 s ranks first");
});

await test("analyze: other tempos and offsets stay within 3 ms; same input, same bytes", () => {
  const file = join(tmp, "t.wav");
  for (const [bpm, offset] of [[128, 0.137], [93.7, 0.4], [75, 1.2]]) {
    writeBeatWav(file, { bpm, offset, seconds: 16 });
    const g = analyze(file);
    near(g.tempo.bpm, bpm, 0.05, "bpm");
    for (const b of g.beats) {
      const k = (b.time - offset) / (60 / bpm);
      near(((k - Math.round(k)) * 60) / bpm, 0, 0.003, `${bpm} BPM beat ${b.index}`);
    }
    near(((g.downbeats[0] - offset) * bpm) / 60 % 4, 0, 0.05, "downbeat phase");
  }
  assert.equal(JSON.stringify(analyze(music)), JSON.stringify(grid));
  writeBeatWav(file, { bpm: 174, seconds: 12 });
  near(analyze(file, { minBpm: 100 }).tempo.bpm, 174, 0.05, "bpm range picks the octave");
});

await test("analyze: silence, a steady tone and a missing file fail with a reason", () => {
  for (const [name, src, want] of [["silence.wav", "anullsrc=d=2", /silent/], ["tone.wav", "sine=d=3", /no rhythmic onsets/]]) {
    run("ffmpeg", ["-nostdin", "-v", "error", "-y", "-f", "lavfi", "-i", src, join(tmp, name)]);
    assert.throws(() => analyze(join(tmp, name)), want);
  }
  const r = cli("analyze", "missing.wav");
  assert.equal(r.code, 1);
  assert.match(r.err, /not found/);
});

await test("schema: damaged beat grids are rejected with the path of the problem", () => {
  for (const [damage, want] of [
    [(g) => { g.version = 2; }, /\$\.version/],
    [(g) => { g.beats[2].time = 0.1; }, /\$\.beats\[2\]/],
    [(g) => { g.beats[1].frame = 31; }, /\$\.beats\[1\]\.frame/],
    [(g) => { delete g.tempo.bpm; }, /\$\.tempo\.bpm/],
    [(g) => { g.extra = 1; }, /\$\.extra/],
    [(g) => { g.source.file = "../x.wav"; }, /\$\.source\.file/],
    [(g) => { g.impacts.reverse(); }, /\$\.impacts/],
  ]) {
    const g = structuredClone(grid);
    damage(g);
    assert.throws(() => validateBeatgrid(g), want);
  }
  assert.throws(() => validateBeatgrid(null), /an object/);
});

await test("scaffold: writes the project, leaves the bake script unexecuted, and is repeatable", () => {
  const args = ["scaffold", "--beatgrid", "beatgrid.json", "--clips", clips, "--music", music, "--every", 1, "--size", "160x90"];
  const r = cli(...args, "--out", project);
  assert.equal(r.code, 0, r.err);
  assert.ok(!existsSync(join(project, "assets/shots")), "nothing baked yet");
  cli(...args, "--out", join(tmp, "again"));
  for (const f of ["index.html", "timeline.js", "impact-plan.json", "bake-impacts.sh", "ledger.json", "styles.css"])
    assert.equal(readFileSync(join(project, f), "utf8"), readFileSync(join(tmp, "again", f), "utf8"), f);
  plan = validatePlan(JSON.parse(readFileSync(join(project, "impact-plan.json"), "utf8")));
  assert.deepEqual(plan.shots.map((s) => s.start), [0, 30, 60, 90, 120, 150, 180, 210]);
  assert.equal(plan.shots.find((s) => s.start === 120).impact.rank, 1);
  plan.shots.slice(1).forEach((s, i) => assert.notEqual(s.clip, plan.shots[i].clip, "no clip twice in a row"));
  cli(...args, "--out", join(tmp, "seed2"), "--seed", 2);
  assert.notEqual(readFileSync(join(tmp, "seed2/impact-plan.json"), "utf8"), readFileSync(join(project, "impact-plan.json"), "utf8"));
});

await test("scaffold: refuses to overwrite, wrong music, bad options and empty clip folders", () => {
  const base = ["--beatgrid", "beatgrid.json", "--clips", clips, "--music", music];
  let r = cli("scaffold", ...base, "--out", project);
  assert.equal(r.code, 1);
  assert.match(r.err, /--force/);
  r = cli("scaffold", ...base, "--out", "o1", "--every", 3);
  assert.match(r.err, /1, 2, 4, 8 or 16/);
  r = cli("scaffold", ...base, "--out", "o1", "--size", "big");
  assert.equal(r.code, 2);
  r = cli("scaffold", "--beatgrid", "beatgrid.json", "--clips", clips, "--music", join(tmp, "t.wav"), "--out", "o1");
  assert.match(r.err, /not the track/);
  mkdirSync(join(tmp, "empty"));
  r = cli("scaffold", "--beatgrid", "beatgrid.json", "--clips", "empty", "--music", music, "--out", "o1");
  assert.match(r.err, /no usable video clips/);
  assert.ok(!existsSync(join(tmp, "o1")), "a refused run writes nothing");
});

await test("planner: 400 random songs always give a gapless plan inside every clip", () => {
  const random = mulberry32(99);
  for (let n = 0; n < 400; n++) {
    const duration = 1 + random() * 60, period = 0.25 + random() * 0.8, first = random() * period;
    const beats = [];
    for (let t = first; t < duration; t += period)
      beats.push({ index: beats.length, time: t, frame: Math.round(t * 60), strength: random(), downbeat: beats.length % 4 === 0 });
    const impacts = Array.from({ length: 12 }, (_, i) => random() * duration)
      .map((time, i) => ({ rank: i + 1, time, frame: Math.round(time * 60), score: 1 - i / 20, beat: null }));
    const pool = Array.from({ length: 1 + Math.floor(random() * 4) }, (_, i) => ({ name: `c${i}.mp4`, duration: 0.5 + random() * 8, fps: 30 }));
    const g = { fps: 60, source: { duration }, beats, impacts };
    const made = assignCuts({ grid: g, clips: pool, seed: n, every: [1, 2, 4, 8, 16][n % 5] });
    validatePlan({ schema: PLAN_SCHEMA, version: 1, fps: 60, width: 2, height: 2, music: "m", clipsDir: "c", ...made });
    for (const s of made.shots) {
      assert.ok(s.frames >= 12, `song ${n}: ${s.id} lasts ${s.frames} frames`);
      assert.ok(s.sourceStart + s.frames / 60 <= pool.find((c) => c.name === s.clip).duration, `song ${n}: ${s.id} runs past its clip`);
    }
    const hits = made.shots.filter((s) => s.impact).map((s) => s.start);
    hits.slice(1).forEach((h, i) => assert.ok(h - hits[i] >= 60, "impacts stay one second apart"));
  }
});

await test("timeline: real GSAP shows exactly one shot per frame and matches speed across cuts", () => {
  const { gsap } = createRequire(import.meta.url)("gsap");
  const state = Object.fromEntries(plan.shots.map((s) => [`#${s.id}`, { autoAlpha: 1, xPercent: 0, yPercent: 0, scale: 1, transformOrigin: "" }]));
  const pick = (t) => (t === ".shot" ? Object.values(state) : state[t]);
  const window = {};
  vm.runInNewContext(readFileSync(join(project, "timeline.js"), "utf8"), {
    window,
    gsap: {
      set: (t, v) => gsap.set(pick(t), v),
      timeline: (o) => {
        const tl = gsap.timeline(o);
        const wrap = {};
        for (const m of ["set", "to", "fromTo"]) wrap[m] = (t, ...rest) => (tl[m](pick(t), ...rest), wrap);
        return Object.assign(wrap, { real: tl });
      },
    },
  });
  const tl = window.__timelines.main.real;
  assert.ok(tl.paused());
  const at = (frame) => { tl.totalTime(frame / 60); return Object.fromEntries(Object.entries(state).map(([k, { autoAlpha, xPercent, yPercent, scale }]) => [k, { autoAlpha, xPercent, yPercent, scale }])); };
  const order = Array.from({ length: plan.frames }, (_, f) => f);
  for (const f of [...order, ...order.reverse()]) {
    const now = at(f);
    const live = plan.shots.filter((s) => now[`#${s.id}`].autoAlpha > 0);
    const due = plan.shots.findLast((s) => s.start <= f);
    assert.deepEqual(live.map((s) => s.id), [due.id], `frame ${f}`);
  }
  for (const s of plan.seams) {
    const prop = { x: "xPercent", y: "yPercent", z: "scale" }[s.axis];
    const out = at(s.cut - 1)[`#${s.from}`][prop] - at(s.cut - 3)[`#${s.from}`][prop];
    const into = at(s.cut + 2)[`#${s.to}`][prop] - at(s.cut)[`#${s.to}`][prop];
    assert.equal(Math.sign(out), s.dir);
    assert.equal(Math.sign(into), s.dir);
    assert.ok(into / out > 0.5 && into / out < 2, `${s.from}: speed ratio ${into / out}`);
  }
});

await test("bake: the script makes CFR 60 H.264 shots of exact length with the impact pattern", () => {
  let r = cli("preflight", project, "--json");
  assert.deepEqual([...codes(r)], ["media_not_baked"]);
  run("bash", [join(project, "bake-impacts.sh")]);
  r = cli("preflight", project, "--json");
  assert.equal(r.code, 0, r.out);
  const media = JSON.parse(r.out).media.filter((m) => m.codec);
  assert.deepEqual(media.map((m) => m.frames), plan.shots.map((s) => s.frames));
  const hit = plan.shots.find((s) => s.impact);
  const raw = spawnSync("ffmpeg", ["-v", "error", "-i", join(project, hit.output), "-frames:v", "4", "-f", "rawvideo", "-pix_fmt", "yuv420p", "-"]).stdout;
  const luma = 160 * 90, frame = luma * 1.5;
  const mean = (a, b) => raw.subarray(a, b).reduce((s, v) => s + v, 0) / (b - a);
  const chroma = (f) => Math.max(...raw.subarray(f * frame + luma, (f + 1) * frame).map((v) => Math.abs(v - 128)));
  for (const f of [0, 1, 2]) assert.ok(chroma(f) <= 6, `frame ${f} is black and white`);
  assert.ok(chroma(3) > 40, "colour returns after the impact");
  near(mean(0, luma) + mean(frame, frame + luma), 255, 12, "frame 1 is the negative of frame 0");
});

await test("preflight: every determinism hazard is caught, and comments and strings are not", () => {
  const hazards = {
    wall_clock: "const t = Date.now();", unseeded_random: "gsap.to(a, { x: 'random(0, 9)' });",
    animation_frame_loop: "requestAnimationFrame(f);", network_access: "fetch('x.json');",
    infinite_repeat: "tl.to(a, { repeat: -1 });", media_control: "v.currentTime = 3;",
    timeline_id_mismatch: 'window.__timelines["other"] = tl;',
  };
  const ok = 'const tl = gsap.timeline({ paused: true });\nwindow.__timelines["main"] = tl;\n';
  const html = '<div data-composition-id="main" data-width="2" data-height="2" data-duration="1"></div><script src="a.js"></script>';
  const lint = (js, page = html) => {
    writeFileSync(join(tmp, "a.js"), js);
    writeFileSync(join(tmp, "index.html"), page);
    return lintDeterminism(["a.js", "index.html"].map((rel) => ({ rel, path: join(tmp, rel) })));
  };
  assert.deepEqual(lint(ok), []);
  for (const [code, js] of Object.entries(hazards)) {
    const found = lint(`${ok}${js}`);
    assert.deepEqual(found.map((f) => [f.code, f.line]), [[code, 3]], js);
  }
  assert.deepEqual(lint(`${ok}// Date.now()\n/* fetch( */ const s = "Math.random()", r = /Date.now()/, u = \`fetch(\`;`), []);
  assert.deepEqual(lint(`${ok}const s = \`a\${{ b: Math.random() }.b} fetch(\`;`).map((f) => f.code), ["unseeded_random"]);
  assert.deepEqual(new Set(lint("const a = 1;", '<div data-composition-id="main"></div><video data-start="0" src="x.mp4" autoplay></video>').map((f) => f.code)),
    new Set(["root_attribute", "media_missing_id", "media_control", "video_audio_undeclared", "timeline_not_registered"]));
  assert.deepEqual(lint(ok, `<style>a { animation: x 1s infinite; }</style>${html}`).map((f) => f.code), ["infinite_repeat"]);
  assert.equal(maskJs("a /* x").code.length, 6);
});

await test("preflight: exFAT names, symlinks, bad paths and bad media are all reported", () => {
  const bad = join(tmp, "bad");
  cpSync(project, bad, { recursive: true });
  for (const n of ["a:b.txt", "dot.", "CON.txt", "Readme.md", "README.md"]) writeFileSync(join(bad, n), "x");
  symlinkSync(music, join(bad, "assets/link.wav"));
  symlinkSync("nowhere", join(bad, "assets/dead"));
  symlinkSync("..", join(bad, "assets/loop"));
  writeClip(join(bad, "assets/slow.mp4"), { seconds: 1, rate: 30 });
  writeClip(join(bad, "assets/vfr.mp4"), { seconds: 1, rate: 60, args: ["-vf", "select='not(eq(mod(n,7),3))'", "-fps_mode", "vfr"] });
  writeClip(join(bad, "assets/444.mp4"), { seconds: 1, rate: 60, args: ["-pix_fmt", "yuv444p"] });
  writeClip(join(bad, "assets/mpeg4.mp4"), { seconds: 1, rate: 60, args: ["-c:v", "mpeg4"] });
  writeFileSync(join(bad, "assets/junk.mp4"), "not a video");
  const page = readFileSync(join(bad, "index.html"), "utf8").replace("</body>",
    `<img src="/abs.png"><img src="C:\\x.png"><img src="https://example.com/x.png"><img src="../../up.png"><img src="gone.png"><img src="STYLES.css"></body>`);
  writeFileSync(join(bad, "index.html"), page);
  const r = cli("preflight", bad, "--json");
  assert.equal(r.code, 1);
  assert.deepEqual([...codes(r)].sort(), ["absolute_path", "broken_symlink", "case_collision", "case_mismatch", "codec", "exfat_bad_char",
    "frame_rate", "missing_file", "path_escapes_project", "pix_fmt", "remote_reference", "reserved_name", "symlink", "symlink_cycle",
    "trailing_dot_or_space", "unreadable_media", "variable_frame_rate"].sort());
  const refused = cli("preflight", bad, "--bundle", "usb-bad");
  assert.equal(refused.code, 1);
  assert.ok(!existsSync(join(tmp, "usb-bad")) && !existsSync(join(tmp, "usb-bad.partial")));
});

await test("bundle: replaces symlinks, leaves out private files, verifies copies, never overwrites", () => {
  const linked = join(tmp, "linked");
  cpSync(project, linked, { recursive: true });
  rmSync(join(linked, "assets/music.wav"));
  symlinkSync(music, join(linked, "assets/music.wav"));
  writeFileSync(join(linked, ".env"), "SECRET=1");
  assert.deepEqual([...codes(cli("preflight", linked, "--json"))], ["symlink"]);
  const r = cli("preflight", linked, "--bundle", "usb");
  assert.equal(r.code, 0, r.out + r.err);
  const report = JSON.parse(readFileSync(join(tmp, "usb/PREFLIGHT_REPORT.json"), "utf8"));
  assert.ok(report.ok && report.dereferenced.length === 1 && report.skipped.includes(".env"));
  assert.ok(!existsSync(join(tmp, "usb/.env")));
  assert.ok(readFileSync(join(tmp, "usb/assets/music.wav")).equals(readFileSync(music)));
  assert.ok(!JSON.stringify(report).includes(tmp), "no local paths in the report");
  assert.equal(cli("preflight", "usb").code, 0);
  assert.match(cli("preflight", linked, "--bundle", "usb").err, /not an empty folder/);
  assert.match(cli("preflight", linked, "--bundle", "linked/inside").err, /outside the project/);
});

await test("cli: all runs end to end; doctor, help and bad usage give the right exit codes", () => {
  const r = cli("all", "--clips", clips, "--music", music, "--out", "all", "--size", "160x90", "--direction", "up");
  assert.equal(r.code, 0, r.out + r.err);
  assert.ok(readdirSync(join(tmp, "all")).includes("beatgrid.json"));
  assert.equal(cli("doctor").code, 0);
  assert.equal(cli("help").code, 0);
  assert.equal(cli("nope").code, 2);
  assert.equal(cli("analyze").code, 2);
  assert.equal(cli("analyze", music, "--wat").code, 2);
});

rmSync(tmp, { recursive: true, force: true });
const seconds = (performance.now() - started) / 1000;
console.log(`\n${passed} passed, ${failed} failed in ${seconds.toFixed(1)} s`);
if (seconds > 10) console.log("warning: over the 10 s budget");
process.exitCode = failed ? 1 : 0;
