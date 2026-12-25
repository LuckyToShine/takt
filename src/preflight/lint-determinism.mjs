import { readFileSync } from "node:fs";
import { blank, htmlTags, lineAt } from "./check-exfat.mjs";

/**
 * Splits JavaScript into two same-length views: `code` with comments, strings and regexes blanked,
 * and `text` with only comments blanked. Offsets match the source, so line numbers stay right.
 */
export function maskJs(src) {
  const code = src.split(""), text = src.split("");
  const wipe = (view, a, b) => { for (let i = a; i < b; i++) if (view[i] !== "\n") view[i] = " "; };
  const templates = []; // brace depth at each open ${ }
  let depth = 0, i = 0;
  const readTemplate = (from) => {
    let j = from;
    while (j < src.length && src[j] !== "`") {
      if (src[j] === "\\") j++;
      else if (src[j] === "$" && src[j + 1] === "{") { wipe(code, from, j); templates.push(depth); return j + 2; }
      j++;
    }
    wipe(code, from, j);
    return j + 1;
  };
  while (i < src.length) {
    const c = src[i], two = src.slice(i, i + 2);
    if (two === "//" || two === "/*") {
      const end = two === "//" ? src.indexOf("\n", i) : src.indexOf("*/", i + 2) + 2;
      const stop = end <= (two === "//" ? -1 : 1) ? src.length : end;
      wipe(code, i, stop); wipe(text, i, stop);
      i = stop;
    } else if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < src.length && src[j] !== c && src[j] !== "\n") j += src[j] === "\\" ? 2 : 1;
      wipe(code, i + 1, Math.min(j, src.length));
      i = j + 1;
    } else if (c === "`") i = readTemplate(i + 1);
    else if (c === "/" && /(^|[(,=:[!&|?{};+\-*%~^<>]|\b(return|typeof|case|in|of|void|delete))$/.test(code.slice(Math.max(0, i - 40), i).join("").trimEnd())) {
      let j = i + 1, inClass = false;
      while (j < src.length && src[j] !== "\n" && (inClass || src[j] !== "/")) {
        if (src[j] === "\\") j++;
        else if (src[j] === "[") inClass = true;
        else if (src[j] === "]") inClass = false;
        j++;
      }
      wipe(code, i, Math.min(j + 1, src.length)); wipe(text, i, Math.min(j + 1, src.length));
      i = j + 1;
    } else {
      if (c === "{") depth++;
      if (c === "}") {
        if (templates.length && templates.at(-1) === depth) { templates.pop(); i = readTemplate(i + 1); continue; }
        depth--;
      }
      i++;
    }
  }
  return { code: code.join(""), text: text.join("") };
}

const JS_RULES = [
  ["wall_clock", /\bDate\s*\.\s*now\b|\bnew\s+Date\s*(?:\(\s*\)|(?![\s\w(]))|\bperformance\s*\.\s*now\b/g, "reads the wall clock; use timeline time"],
  ["unseeded_random", /\bMath\s*\.\s*random\b|\bcrypto\s*\.\s*(?:getRandomValues|randomUUID)\b|\bgsap\s*\.\s*utils\s*\.\s*(?:random|shuffle)\b/g, "unseeded randomness; use a seeded generator such as mulberry32"],
  ["animation_frame_loop", /\brequestAnimationFrame\b/g, "runs on the wall clock; put the motion on the timeline"],
  ["network_access", /\bfetch\s*\(|\bXMLHttpRequest\b|\bWebSocket\b|\bEventSource\b|\bsendBeacon\b/g, "renders must not use the network"],
  ["infinite_repeat", /\brepeat\s*:\s*(?:-\s*1\b|Infinity\b)/g, "timelines must be finite; compute a repeat count"],
  ["media_control", /\.\s*(?:play|pause)\s*\(|\.\s*currentTime\s*=(?!=)/g, "HyperFrames owns playback and seeking"],
];

function lintJs(src, add, offset = 0) {
  const { code, text } = maskJs(src);
  for (const [rule, re, message] of JS_RULES)
    for (const m of code.matchAll(re)) add("error", rule, message, offset + m.index);
  for (const m of code.matchAll(/\bset(?:Timeout|Interval)\s*\(/g))
    add("warning", "timer", "timers drift from the timeline; use tl.call or tweens", offset + m.index);
  for (const m of text.matchAll(/["'`]random\(/g))
    add("error", "unseeded_random", 'GSAP "random()" strings are unseeded', offset + m.index);
  return { code, text };
}

function lintCss(css, add, offset = 0) {
  const text = css.replace(/\/\*[\s\S]*?\*\//g, blank);
  for (const m of text.matchAll(/\btransition(?:-duration)?\s*:\s*([^;}]+)/gi))
    if (/(?:^|[\s,])\d*\.?\d*[1-9]\d*m?s\b/i.test(m[1])) add("warning", "css_transition", "runs on the browser clock; animate on the timeline", offset + m.index);
  for (const m of text.matchAll(/\banimation(?:-iteration-count)?\s*:[^;}]*\binfinite\b/gi))
    add("error", "infinite_repeat", "CSS animations must be finite", offset + m.index);
}

/** Static check of the HyperFrames render contract. Complements `hyperframes check`, which also runs a browser. */
export function lintDeterminism(files) {
  const findings = [];
  const ids = new Set(), keys = [];
  let paused = false, noTimeline = false, root = null;
  const adder = (file, text) => (severity, code, message, index = 0) =>
    findings.push({ severity, code, file, line: lineAt(text, index), message });

  const scan = (views, add, offset) => {
    if (/\bpaused\s*:\s*true\b/.test(views.code)) paused = true;
    for (const m of views.text.matchAll(/__timelines\s*(?:\[\s*["'`]([^"'`]+)["'`]\s*\]|\.\s*(\w+))\s*=(?!=)/g))
      keys.push({ key: m[1] ?? m[2], add, index: offset + m.index });
  };

  for (const file of files) {
    if (/\.min\.m?js$/.test(file.rel)) {
      findings.push({ severity: "info", code: "vendored_script", file: file.rel, message: "minified library, not linted" });
      continue;
    }
    if (!/\.(html?|css|m?js)$/.test(file.rel)) continue;
    const text = readFileSync(file.path, "utf8");
    const add = adder(file.rel, text);
    if (file.rel.endsWith(".css")) lintCss(text, add);
    else if (/js$/.test(file.rel)) scan(lintJs(text, add), add, 0);
    else {
      const visible = text.replace(/<!--[\s\S]*?-->/g, blank);
      for (const m of visible.matchAll(/(<(script|style)\b([^>]*)>)([\s\S]*?)<\/\2\s*>/gi)) {
        const at = m.index + m[1].length;
        if (m[2].toLowerCase() === "style") lintCss(m[4], add, at);
        else if (!/type\s*=\s*["']?(?!module|text\/javascript|application\/javascript)[\w/+-]+/i.test(m[3])) scan(lintJs(m[4], add, at), add, at);
      }
      for (const { name, attrs, index } of htmlTags(text)) {
        if (attrs["data-composition-id"]) ids.add(attrs["data-composition-id"]);
        if ("data-no-timeline" in attrs) noTimeline = true;
        if (file.rel === "index.html" && attrs["data-composition-id"] && !root) {
          root = attrs;
          for (const key of ["data-width", "data-height", "data-duration"])
            if (!(Number(attrs[key]) > 0)) add("error", "root_attribute", `composition root needs a positive ${key}`, index);
        }
        if ((name === "video" || name === "audio") && "data-start" in attrs) {
          if (!attrs.id) add("error", "media_missing_id", `<${name}> without an id is left out of the render`, index);
          if ("crossorigin" in attrs) add("error", "media_crossorigin", "crossorigin breaks media in preview", index);
          if ("autoplay" in attrs || "loop" in attrs) add("error", "media_control", "HyperFrames owns playback; drop autoplay and loop", index);
          if (name === "video" && !("muted" in attrs) && attrs["data-has-audio"] !== "true")
            add("error", "video_audio_undeclared", 'mark the video muted or data-has-audio="true"', index);
        }
      }
    }
  }
  const project = (code, message) => findings.push({ severity: "error", code, file: "index.html", message });
  if (!files.some((f) => f.rel === "index.html")) project("missing_index", "not a HyperFrames project: no index.html");
  else {
    if (!root) project("missing_root", "no element with data-composition-id");
    if (!keys.length && !noTimeline) project("timeline_not_registered", "no timeline assigned to window.__timelines");
    if (keys.length && !paused) project("timeline_not_paused", "create timelines with { paused: true }");
    for (const { key, add, index } of keys)
      if (!ids.has(key)) add("error", "timeline_id_mismatch", `timeline "${key}" has no element with that data-composition-id`, index);
  }
  return findings;
}
