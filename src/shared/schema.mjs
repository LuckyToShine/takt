import { TaktError } from "./exec.mjs";

export const BEATGRID_SCHEMA = "takt/beatgrid";
export const PLAN_SCHEMA = "takt/impact-plan";
export const SCHEMA_VERSION = 1;

const isInt = (v, min = 0) => Number.isInteger(v) && v >= min;
const isNum = (v, min = -Infinity, max = Infinity) => Number.isFinite(v) && v >= min && v <= max;
const isStr = (v) => typeof v === "string" && v.length > 0;
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

/** Collects every problem, then throws once so the user sees the whole list. */
function validator(label) {
  const errors = [];
  return {
    check(ok, path, want) {
      if (!ok) errors.push(`${path}: expected ${want}`);
      return Boolean(ok);
    },
    /** Rejects missing and unknown keys, so typos never pass silently. */
    keys(obj, path, names) {
      if (!this.check(isObj(obj), path, "an object")) return false;
      for (const n of names) this.check(n in obj, `${path}.${n}`, "a value");
      for (const k of Object.keys(obj)) this.check(names.includes(k), `${path}.${k}`, "no such key");
      return names.every((n) => n in obj);
    },
    done() {
      if (!errors.length) return;
      const more = errors.length > 12 ? `\n  ...and ${errors.length - 12} more` : "";
      throw new TaktError(`invalid ${label}:\n  ${errors.slice(0, 12).join("\n  ")}${more}`);
    },
  };
}

function header(v, doc, schema) {
  v.check(doc.schema === schema, "$.schema", `"${schema}"`);
  v.check(doc.version === SCHEMA_VERSION, "$.version", `${SCHEMA_VERSION}`);
  v.check(isNum(doc.fps, 1, 240), "$.fps", "a number from 1 to 240");
}

export function validateBeatgrid(doc) {
  const v = validator("beatgrid.json");
  if (v.keys(doc, "$", ["schema", "version", "fps", "source", "tempo", "beats", "downbeats", "impacts"])) {
    header(v, doc, BEATGRID_SCHEMA);
    if (v.keys(doc.source, "$.source", ["file", "sha256", "duration"])) {
      v.check(isStr(doc.source.file) && !/[\\/]/.test(doc.source.file), "$.source.file", "a bare file name");
      v.check(/^[0-9a-f]{64}$/.test(doc.source.sha256), "$.source.sha256", "64 hex digits");
      v.check(isNum(doc.source.duration, 0.001), "$.source.duration", "positive seconds");
    }
    if (v.keys(doc.tempo, "$.tempo", ["bpm", "confidence", "steady", "beatsPerBar", "downbeatConfidence"])) {
      v.check(isNum(doc.tempo.bpm, 20, 400), "$.tempo.bpm", "20 to 400");
      v.check(isNum(doc.tempo.confidence, 0, 1), "$.tempo.confidence", "0 to 1");
      v.check(isNum(doc.tempo.downbeatConfidence, 0, 1), "$.tempo.downbeatConfidence", "0 to 1");
      v.check(typeof doc.tempo.steady === "boolean", "$.tempo.steady", "a boolean");
      v.check(isInt(doc.tempo.beatsPerBar, 1), "$.tempo.beatsPerBar", "an integer of 1 or more");
    }
    const duration = doc.source?.duration;
    const timed = (o, p) => {
      v.check(isNum(o.time, 0, duration), `${p}.time`, "seconds inside the track");
      v.check(o.frame === Math.round(o.time * doc.fps), `${p}.frame`, "round(time * fps)");
    };
    if (v.check(Array.isArray(doc.beats) && doc.beats.length > 1, "$.beats", "at least two beats")) {
      doc.beats.forEach((b, i) => {
        const p = `$.beats[${i}]`;
        if (!v.keys(b, p, ["index", "time", "frame", "strength", "downbeat"])) return;
        timed(b, p);
        v.check(b.index === i, `${p}.index`, `${i}`);
        v.check(i === 0 || b.time > doc.beats[i - 1]?.time, `${p}.time`, "a later time than the previous beat");
        v.check(isNum(b.strength, 0, 1), `${p}.strength`, "0 to 1");
        v.check(typeof b.downbeat === "boolean", `${p}.downbeat`, "a boolean");
      });
      const want = doc.beats.filter((b) => b?.downbeat).map((b) => b.time);
      v.check(JSON.stringify(doc.downbeats) === JSON.stringify(want), "$.downbeats", "the times of beats marked downbeat");
    }
    if (v.check(Array.isArray(doc.impacts), "$.impacts", "an array")) {
      doc.impacts.forEach((m, i) => {
        const p = `$.impacts[${i}]`;
        if (!v.keys(m, p, ["rank", "time", "frame", "score", "beat"])) return;
        timed(m, p);
        v.check(m.rank === i + 1, `${p}.rank`, `${i + 1}`);
        v.check(isNum(m.score, 0, 1), `${p}.score`, "0 to 1");
        v.check(i === 0 || m.score <= doc.impacts[i - 1]?.score, `${p}.score`, "ranked from high to low");
        v.check(m.beat === null || isInt(m.beat), `${p}.beat`, "a beat index or null");
      });
    }
  }
  v.done();
  return doc;
}

export function validatePlan(doc) {
  const v = validator("impact-plan.json");
  const top = ["schema", "version", "fps", "seed", "width", "height", "frames", "music", "clipsDir", "shots", "seams"];
  if (v.keys(doc, "$", top)) {
    header(v, doc, PLAN_SCHEMA);
    v.check(isInt(doc.seed), "$.seed", "an unsigned integer");
    for (const k of ["width", "height"]) v.check(isInt(doc[k], 2) && doc[k] % 2 === 0, `$.${k}`, "an even integer");
    v.check(isInt(doc.frames, 1), "$.frames", "a positive integer");
    v.check(isStr(doc.music), "$.music", "a path");
    v.check(isStr(doc.clipsDir), "$.clipsDir", "a path");
    if (v.check(Array.isArray(doc.shots) && doc.shots.length, "$.shots", "at least one shot")) {
      let at = 0;
      doc.shots.forEach((s, i) => {
        const p = `$.shots[${i}]`;
        if (!v.keys(s, p, ["id", "clip", "sourceStart", "start", "frames", "output", "impact"])) return;
        v.check(/^shot-\d{3,}$/.test(s.id), `${p}.id`, "shot-NNN");
        v.check(isStr(s.clip) && !/[\\/]/.test(s.clip), `${p}.clip`, "a bare file name");
        v.check(isNum(s.sourceStart, 0), `${p}.sourceStart`, "seconds");
        v.check(isInt(s.frames, 1), `${p}.frames`, "a positive integer");
        v.check(s.start === at, `${p}.start`, `${at}, with no gap or overlap`);
        v.check(s.output === `assets/shots/${s.id}.mp4`, `${p}.output`, "assets/shots/<id>.mp4");
        if (s.impact !== null && v.keys(s.impact, `${p}.impact`, ["rank", "score", "frames"]))
          v.check(isInt(s.impact.frames, 1) && s.impact.frames <= s.frames, `${p}.impact.frames`, "1 up to the shot length");
        at += s.frames;
      });
      v.check(at === doc.frames, "$.frames", `${at}, the sum of the shots`);
    }
    if (v.check(Array.isArray(doc.seams) && doc.seams.length === (doc.shots?.length ?? 1) - 1, "$.seams", "one seam per cut")) {
      doc.seams.forEach((s, i) => {
        const p = `$.seams[${i}]`;
        if (!v.keys(s, p, ["from", "to", "cut", "axis", "dir", "frames"])) return;
        v.check(s.from === doc.shots[i]?.id && s.to === doc.shots[i + 1]?.id, p, "neighbouring shots");
        v.check(s.cut === doc.shots[i + 1]?.start, `${p}.cut`, "the start of the incoming shot");
        v.check(["x", "y", "z"].includes(s.axis), `${p}.axis`, "x, y or z");
        v.check(s.dir === 1 || s.dir === -1, `${p}.dir`, "1 or -1");
        v.check(isInt(s.frames, 1), `${p}.frames`, "a positive integer");
      });
    }
  }
  v.done();
  return doc;
}
