import { readdirSync, readFileSync, readlinkSync, realpathSync, statSync, lstatSync } from "node:fs";
import { join, posix, relative } from "node:path";

/** Never shipped or audited: caches, tooling, renders and files that may hold secrets. */
const SKIP = /^(\.git|node_modules|\.hyperframes|renders|\.DS_Store|Thumbs\.db|\.env.*)$/;
const RESERVED = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\..*)?$/i;

const finding = (severity, code, file, message, line) => ({ severity, code, file, ...(line && { line }), message });

function checkName(name, rel) {
  const out = [];
  const bad = (code, message) => out.push(finding("error", code, rel, message));
  if (/[<>:"\\|?*\u0000-\u001f]/.test(name)) bad("exfat_bad_char", 'name uses a character exFAT forbids: < > : " \\ | ? * or a control character');
  if (/[. ]$/.test(name)) bad("trailing_dot_or_space", "Windows drops a trailing dot or space from names");
  if (RESERVED.test(name)) bad("reserved_name", "Windows reserves this device name");
  if (name.length > 255) bad("name_too_long", "exFAT allows 255 UTF-16 units per name");
  if (name.includes("\ufffd")) bad("invalid_unicode", "name is not valid UTF-8");
  return out;
}

/**
 * Lists every file a transfer would carry, following symlinks, and reports name and symlink hazards.
 * Paths in the result use forward slashes.
 */
export function walkProject(root) {
  const files = [], findings = [], skipped = [];
  const base = realpathSync(root);
  const visit = (dir, rel, ancestors) => {
    const seen = new Map();
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name);
      const at = rel ? `${rel}/${name}` : name;
      if (SKIP.test(name)) { skipped.push(at); continue; }
      findings.push(...checkName(name, at));
      // exFAT compares names without case; macOS may also store them decomposed.
      const key = name.normalize("NFC").toUpperCase();
      if (seen.has(key)) findings.push(finding("error", "case_collision", at, `same name as "${seen.get(key)}" on exFAT`));
      seen.set(key, name);

      let real, stat;
      if (lstatSync(path).isSymbolicLink()) {
        try {
          real = realpathSync(path);
          stat = statSync(path);
        } catch {
          findings.push(finding("error", "broken_symlink", at, `points to a missing target: ${readlinkSync(path)}`));
          continue;
        }
        const inside = !relative(base, real).startsWith("..");
        findings.push(finding("error", "symlink", at, `exFAT cannot store symlinks; target is ${inside ? "inside" : "OUTSIDE"} the project`));
      } else {
        real = realpathSync(path);
        stat = lstatSync(path);
      }
      if (stat.isDirectory()) {
        if (ancestors.includes(real)) findings.push(finding("error", "symlink_cycle", at, "folder contains itself through a symlink"));
        else visit(path, at, [...ancestors, real]);
      } else if (stat.isFile()) files.push({ rel: at, path, size: stat.size });
      else findings.push(finding("error", "special_file", at, "not a regular file or folder"));
    }
  };
  visit(root, "", [base]);
  for (const f of files)
    if (f.rel.length > 200) findings.push(finding("warning", "long_path", f.rel, "paths near 260 characters fail in many Windows programs"));
  return { files, findings, skipped };
}

export const lineAt = (text, index) => text.slice(0, index).split("\n").length;
export const blank = (s) => s.replace(/[^\n]/g, " ");

/** Yields every start tag as { name, attrs, index }. shortcut: regex tokenizer, swap for a parser if templates get exotic. */
export function* htmlTags(html) {
  const text = html
    .replace(/<!--[\s\S]*?-->/g, blank)
    .replace(/(<(script|style)\b[^>]*>)([\s\S]*?)(?=<\/\2\s*>)/gi, (_, open, _n, body) => open + blank(body));
  for (const m of text.matchAll(/<([a-z][\w-]*)((?:\s+[^\s=>"'/]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>"']+))?|\s*\/)*)\s*>/gi)) {
    const attrs = {};
    for (const a of m[2].matchAll(/([^\s=>"'/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>"']+)))?/g))
      attrs[a[1].toLowerCase()] = (a[2] ?? a[3] ?? a[4] ?? "").replaceAll("&amp;", "&");
    yield { name: m[1].toLowerCase(), attrs, index: m.index };
  }
}

function* cssReferences(css, offset = 0) {
  const text = css.replace(/\/\*[\s\S]*?\*\//g, blank);
  for (const m of text.matchAll(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)"'\s]*))\s*\)|@import\s+(?:"([^"]*)"|'([^']*)')/gi))
    yield { ref: m[1] ?? m[2] ?? m[3] ?? m[4] ?? m[5], index: offset + m.index };
}

function* references(rel, text) {
  if (rel.endsWith(".css")) yield* cssReferences(text);
  if (!/\.html?$/.test(rel)) return;
  for (const { name, attrs, index } of htmlTags(text)) {
    if (name === "a") continue;
    for (const key of ["src", "href", "poster", "data-composition-src"])
      if (attrs[key] !== undefined) yield { ref: attrs[key], index };
    if (attrs.style) for (const r of cssReferences(attrs.style)) yield { ref: r.ref, index };
  }
  for (const m of text.matchAll(/(<style\b[^>]*>)([\s\S]*?)<\/style\s*>/gi)) yield* cssReferences(m[2], m.index + m[1].length);
}

/** Every file reference must be relative, stay inside the project, and match the stored name exactly. */
export function checkReferences(files) {
  const findings = [];
  const known = new Set(files.map((f) => f.rel));
  const folded = new Map(files.map((f) => [f.rel.toLowerCase(), f.rel]));
  const planFile = files.find((f) => f.rel === "impact-plan.json");
  let pending = new Set();
  try {
    pending = new Set(planFile && JSON.parse(readFileSync(planFile.path, "utf8")).shots.map((s) => s.output));
  } catch {
    findings.push(finding("error", "invalid_plan", "impact-plan.json", "not readable as a takt plan"));
  }
  const reported = new Set();
  for (const file of files.filter((f) => /\.(html?|css)$/.test(f.rel))) {
    const text = readFileSync(file.path, "utf8");
    for (const { ref, index } of references(file.rel, text)) {
      const add = (code, message) => {
        const key = `${file.rel}\n${code}\n${ref}`;
        if (!reported.has(key)) findings.push(finding("error", code, file.rel, message, lineAt(text, index)));
        reported.add(key);
      };
      if (!ref || /^(#|data:|blob:)/i.test(ref)) continue;
      if (/^(https?:)?\/\//i.test(ref)) { add("remote_reference", `needs the network: ${ref}`); continue; }
      if (/^(\/|file:|[a-z]:)/i.test(ref) || ref.includes("\\")) { add("absolute_path", `not a relative forward-slash path: ${ref}`); continue; }
      let target = ref.replace(/[?#].*$/, "");
      try { target = decodeURIComponent(target); } catch { /* a literal % in the name */ }
      // HyperFrames resolves "assets/..." from the project root in sub-compositions too.
      const options = [posix.join(posix.dirname(file.rel), target), posix.normalize(target)];
      if (options.some((o) => known.has(o))) continue;
      if (options.every((o) => o.startsWith(".."))) { add("path_escapes_project", `points outside the project: ${ref}`); continue; }
      const other = options.map((o) => folded.get(o.toLowerCase())).find(Boolean);
      if (other) add("case_mismatch", `${ref} is stored as ${other}`);
      else if (options.some((o) => pending.has(o))) add("media_not_baked", `${ref} is missing; run bash bake-impacts.sh`);
      else add("missing_file", `not in the project: ${ref}`);
    }
  }
  return findings;
}
