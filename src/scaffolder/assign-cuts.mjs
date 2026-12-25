import { TaktError } from "../shared/exec.mjs";
import { hashSeed, mulberry32 } from "../shared/prng.mjs";

export const DIRECTIONS = { left: ["x", -1], right: ["x", 1], up: ["y", -1], down: ["y", 1] };
const MIN_SHOT = 0.2;
const SEAM = 0.34;
const IMPACT_FRAMES = 3;
// The baked pattern flashes at most twice. One second between impacts keeps
// the edit under three flashes a second, the WCAG 2.3.1 photosensitivity limit.
const IMPACT_GAP = 1;

function pickImpacts(grid, total, minShot, limit) {
  const { fps } = grid;
  const picked = [];
  for (const m of grid.impacts) {
    if (picked.length === limit) break;
    if (m.frame < minShot || m.frame > total - minShot) continue;
    if (picked.every((p) => Math.abs(p.frame - m.frame) >= IMPACT_GAP * fps)) picked.push(m);
  }
  return picked.sort((a, b) => a.frame - b.frame);
}

/** Cut frames from 0 to `total`: on beats, denser in loud passages, always on chosen impacts. */
function planBoundaries({ grid, total, every, impacts, minShot, maxShot }) {
  const { beats } = grid;
  const phase = Math.max(0, beats.findIndex((b) => b.downbeat));
  const sorted = beats.map((b) => b.strength).sort((a, b) => a - b);
  const median = sorted[sorted.length >> 1];
  const stepAt = (j) => {
    const span = beats.slice(j, j + every);
    const mean = span.reduce((s, b) => s + b.strength, 0) / span.length;
    if (mean > median * 1.15) return Math.max(1, every / 2);
    return mean < median * 0.85 ? every * 2 : every;
  };
  const cuts = [0];
  for (let cur = 0; cur < total; ) {
    let j = beats.findIndex((b) => b.frame >= cur + minShot);
    let next = total;
    if (j >= 0) {
      const step = stepAt(Math.max(0, j - 1));
      while (j < beats.length && (j - phase) % step !== 0) j++;
      next = beats[j]?.frame ?? total;
    }
    const forced = impacts.find((m) => m.frame > cur)?.frame ?? Infinity;
    if (forced < next + minShot) next = forced;
    if (next > total - minShot) next = total;
    if (next - cur > maxShot) {
      const stop = Math.min(forced, total);
      next = beats.findLast((b) => b.frame >= cur + minShot && b.frame <= cur + maxShot)?.frame ?? cur + maxShot;
      if (stop - next < minShot) next = stop - minShot;
    }
    cuts.push((cur = next));
  }
  return cuts;
}

/**
 * Turns a beat grid and a clip inventory into shots and velocity-matched seams.
 * Same inputs and seed always give the same plan.
 */
export function assignCuts({ grid, clips, seed = 1, every = 4, impactCount, direction = "left", seconds = Infinity }) {
  const { fps } = grid;
  if (!DIRECTIONS[direction]) throw new TaktError(`direction must be one of ${Object.keys(DIRECTIONS).join(", ")}`);
  if (![1, 2, 4, 8, 16].includes(every)) throw new TaktError("every must be 1, 2, 4, 8 or 16 beats");
  const minShot = Math.ceil(MIN_SHOT * fps);
  const total = Math.floor(Math.min(seconds, grid.source.duration) * fps + 1e-6);
  if (!(total >= 2 * minShot)) throw new TaktError("the edit is too short to cut");

  // One source frame of slack: container durations often overstate the last decodable frame.
  const pool = clips
    .map((c) => ({ name: c.name, frames: Math.floor((c.duration - 1 / (c.fps || 30)) * fps), uses: 0 }))
    .filter((c) => c.frames >= 2 * minShot);
  if (!pool.length) throw new TaktError(`every clip is shorter than ${(2 * minShot) / fps} s`);

  const impacts = pickImpacts(grid, total, minShot, impactCount ?? Math.ceil(total / fps / 8));
  const maxShot = Math.max(...pool.map((c) => c.frames));
  const cuts = planBoundaries({ grid, total, every, impacts, minShot, maxShot });

  const seed32 = hashSeed(seed);
  const random = mulberry32(seed32);
  let previous = null;
  const shots = cuts.slice(0, -1).map((start, i) => {
    const frames = cuts[i + 1] - start;
    const fits = pool.filter((c) => c.frames >= frames);
    const others = fits.filter((c) => c !== previous);
    const open = others.length ? others : fits;
    const least = Math.min(...open.map((c) => c.uses));
    const choices = open.filter((c) => c.uses === least);
    const clip = choices[Math.floor(random() * choices.length)];
    clip.uses++;
    previous = clip;
    const hit = impacts.find((m) => m.frame === start);
    const id = `shot-${String(i + 1).padStart(3, "0")}`;
    return {
      id, clip: clip.name, start, frames,
      sourceStart: Math.floor(((random() * (clip.frames - frames)) / fps) * 1000) / 1000,
      output: `assets/shots/${id}.mp4`,
      impact: hit ? { rank: hit.rank, score: hit.score, frames: IMPACT_FRAMES } : null,
    };
  });

  const [axis, dir] = DIRECTIONS[direction];
  const seams = shots.slice(1).map((to, i) => {
    const from = shots[i];
    return {
      from: from.id, to: to.id, cut: to.start,
      // Ordinary cuts ride one direction. Impacts spend the reserved pull-back vector.
      ...(to.impact ? { axis: "z", dir: -1 } : { axis, dir }),
      // Exit and entry share this length, so their mirrored eases meet at the same speed.
      frames: Math.min(Math.round(SEAM * fps), Math.floor(0.45 * Math.min(from.frames, to.frames))),
    };
  });
  return { seed: seed32, frames: total, shots, seams };
}
