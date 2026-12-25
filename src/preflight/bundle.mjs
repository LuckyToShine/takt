import { createHash } from "node:crypto";
import { copyFileSync, createReadStream, existsSync, mkdirSync, readdirSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync, realpathSync } from "node:fs";
import { dirname, join, relative, resolve, isAbsolute } from "node:path";
import { TaktError } from "../shared/exec.mjs";
import { auditMedia } from "./audit-media.mjs";
import { checkReferences, walkProject } from "./check-exfat.mjs";
import { lintDeterminism } from "./lint-determinism.mjs";

const REPORT = "PREFLIGHT_REPORT.json";
const ORDER = { error: 0, warning: 1, info: 2 };

/** Runs every audit. `allowUnbaked` lowers shots that still wait for bake-impacts.sh to warnings. */
export function preflight(project, { fps = 60, allowUnbaked = false } = {}) {
  if (!existsSync(project) || !statSync(project).isDirectory()) throw new TaktError(`not a folder: ${project}`);
  const walk = walkProject(project);
  const audit = auditMedia(walk.files, { fps });
  const findings = [...walk.findings, ...checkReferences(walk.files), ...lintDeterminism(walk.files), ...audit.findings]
    .map((f) => (allowUnbaked && f.code === "media_not_baked" ? { ...f, severity: "warning" } : f))
    .sort((a, b) => ORDER[a.severity] - ORDER[b.severity]);
  const count = (s) => findings.filter((f) => f.severity === s).length;
  const report = {
    schema: "takt/preflight-report", version: 1, ok: count("error") === 0, fps,
    errors: count("error"), warnings: count("warning"), findings, media: audit.media, skipped: walk.skipped,
  };
  return { report, files: walk.files };
}

async function sha256(file) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

/**
 * Copies the project with symlinks replaced by their contents, verifies every copy, and writes PREFLIGHT_REPORT.json.
 * Symlinks are the only errors a copy can repair, so any other error stops the bundle.
 */
export async function bundle(project, dest, options = {}) {
  if (!existsSync(project)) throw new TaktError(`not a folder: ${project}`);
  const target = resolve(dest);
  let anchor = target;
  while (!existsSync(anchor)) anchor = dirname(anchor);
  const inside = relative(realpathSync(project), join(realpathSync(anchor), relative(anchor, target)));
  if (!inside.startsWith("..") && !isAbsolute(inside)) throw new TaktError("the bundle folder must be outside the project");
  if (existsSync(target) && (!statSync(target).isDirectory() || readdirSync(target).length))
    throw new TaktError(`${dest} already exists and is not an empty folder`);

  // Build beside the target and rename at the end, so an interrupted copy never looks complete.
  const part = `${target}.partial`;
  if (existsSync(part)) throw new TaktError(`${part} is left from an interrupted run; delete it and try again`);
  const { report, files } = preflight(project, options);
  if (report.findings.some((f) => f.severity === "error" && f.code !== "symlink")) return { report, bundled: false };
  try {
    const manifest = [];
    for (const f of files.filter((x) => x.rel !== REPORT)) {
      const to = join(part, f.rel);
      mkdirSync(dirname(to), { recursive: true });
      copyFileSync(f.path, to);
      const digest = await sha256(to);
      if (digest !== (await sha256(f.path))) throw new TaktError(`copy does not match its source: ${f.rel}`);
      manifest.push({ file: f.rel, bytes: f.size, sha256: digest });
    }
    const final = { ...preflight(part, options).report, skipped: report.skipped,
      dereferenced: report.findings.filter((f) => f.code === "symlink").map(({ file, message }) => ({ file, message })), files: manifest };
    if (!final.ok) return { report: final, bundled: false };
    writeFileSync(join(part, REPORT), `${JSON.stringify(final, null, 2)}\n`);
    if (existsSync(target)) rmdirSync(target);
    renameSync(part, target);
    return { report: final, bundled: true };
  } finally {
    rmSync(part, { recursive: true, force: true });
  }
}
