# takt

*Beat-grid & impact-frame auto-cutter for HyperFrames: turns a folder of clips and a music track into a beat-synced project.*

It has three parts:

- `analyze` finds the tempo, beats, bars and strongest hits in a track.
- `scaffold` turns that into a 60 fps composition plus an FFmpeg script that slices the clips and bakes black-and-white impact frames.
- `preflight` checks a HyperFrames project before you copy it to an exFAT USB drive, and can pack the copy.

takt never renders a video and never runs the FFmpeg script for you.

## Requirements

- Node 22 or newer
- Python 3.11 or newer, with numpy
- FFmpeg with libx264, and FFprobe

## Quick start

```bash
git clone https://github.com/LuckyToShine/takt.git
cd takt
npm install
node bin/takt.mjs doctor
```

`doctor` lists anything missing. Set `TAKT_PYTHON` to use a Python other than `python3`.

Then point takt at a folder of clips and a music track:

```bash
node bin/takt.mjs all --clips ~/footage --music ~/song.wav --out ~/edit
bash ~/edit/bake-impacts.sh
```

`~/edit` now holds a HyperFrames project, ready to check and preview. See [Workflow](#workflow) for the next steps.

To type `takt` instead of `node bin/takt.mjs`, run `npm link` once in this folder. The examples below assume you did.

## Install with Nix

With flakes enabled, run takt without cloning, or install it:

```bash
nix run github:LuckyToShine/takt -- doctor
nix profile install github:LuckyToShine/takt
```

The package brings its own Node, Python with numpy, and FFmpeg. `bake-impacts.sh` runs outside it, so you still need `bash` and `ffmpeg` on your `PATH` for that step.

## Install the agent skill

`skills/takt/SKILL.md` teaches a coding agent to run takt:

```bash
npx skills add LuckyToShine/takt
```

Or copy it by hand from your clone, for example for Claude Code:

```bash
mkdir -p ~/.claude/skills && cp -r skills/takt ~/.claude/skills/
```

The skill holds instructions only. You still need a clone of this repository, because the agent runs `bin/takt.mjs` from it.

## Commands

| Command | What it does |
| --- | --- |
| `takt analyze <audio>` | Writes the beat grid to `beatgrid.json`, or to the file given with `-o` |
| `takt scaffold --beatgrid <json> --clips <dir> --music <audio> --out <dir>` | Builds the project from a beat grid |
| `takt preflight <project>` | Checks a project; `--bundle <dir>` also packs a copy, `--json` prints the report as JSON |
| `takt all --clips <dir> --music <audio> --out <dir>` | Runs analyze, scaffold and preflight in one go |
| `takt doctor` | Checks that the required tools are installed |
| `takt help` | Lists every option |

## Workflow

```bash
takt all --clips footage --music song.wav --out edit      # analyze, scaffold, preflight
bash edit/bake-impacts.sh                                 # slice the clips
cd edit
npx hyperframes check                                     # browser checks
npx hyperframes preview                                   # look, then render when happy
takt preflight . --bundle /media/usb/edit                 # verified portable copy
```

The project shows black until `bake-impacts.sh` has run, because the shots do not exist yet. To bake on another computer, run `CLIPS_DIR=/path/to/footage bash bake-impacts.sh`.

## Options

These options of `takt all` change an edit most. Run `takt help` for the full list.

| Option | Effect | Default |
| --- | --- | --- |
| `--every 1\|2\|4\|8\|16` | Beats per shot; halved in loud passages, doubled in quiet ones | 4 |
| `--impacts <n>` | Number of impact frames | one per 8 s |
| `--direction left\|right\|up\|down` | Direction every ordinary cut travels | left |
| `--size 1080x1920` | Output size; clips are cropped to fill it | 1920x1080 |
| `--seconds <n>` | Stop the edit early | full track |
| `--seed <text>` | Same inputs and seed give byte-identical files | 1 |
| `--min-bpm`, `--max-bpm` | Tempo range; raise the minimum if a fast track is read at half speed | 70, 190 |
| `--force` | Overwrites the generated files of an existing project, including your edits to them | off |

Exit codes: 0 done, 1 failed or preflight found errors, 2 wrong usage.

## Generated project

| File | Purpose |
| --- | --- |
| `index.html`, `styles.css`, `timeline.js` | The composition. One paused GSAP timeline on `window.__timelines["main"]` |
| `impact-plan.json` | The edit: shots, source offsets, impacts and seams |
| `ledger.json` | Vector ledger for the `motion-doctrine` Seam Gate verifier |
| `bake-impacts.sh` | Slices any source FFmpeg can read, AV1 included, to H.264, CFR, `yuv420p`, `-crf 16` |
| `assets/` | Music, GSAP, and `shots/` once baked |

Ordinary cuts use cut-the-curve: 12% travel, `power4.in` out and `power4.out` in, equal lengths. Impact cuts use the inverse zoom at full opacity, so the baked frames hit at full strength. Exactly one shot is visible on every frame.

**Flashing.** An impact is three frames: black and white, its negative, black and white. Impacts are always at least one second apart, which keeps the edit under three flashes a second. Warn viewers anyway if you publish a flash-heavy edit.

## Preflight checks

- **Names:** forbidden characters, trailing dots or spaces, Windows device names, names that differ only by case, symlinks and symlink loops.
- **Paths:** absolute, remote, missing, wrong-case, or pointing outside the project.
- **Determinism:** wall clock, unseeded random, `requestAnimationFrame`, network calls, infinite repeats, media control, and unpaused or unregistered timelines. Timers and CSS transitions are warnings.
- **Media:** H.264, `yuv420p`, constant 60 fps (`--fps` changes the target). Keyframes more than 2 s apart and unusual sample rates are warnings.

`--bundle` replaces symlinks with their contents, compares SHA-256 for every copied file, and writes `PREFLIGHT_REPORT.json`. A symlink to a file outside the project is copied in, and the report lists it. It skips `.git`, `node_modules`, `.hyperframes`, `renders` and `.env*`. It refuses to write into a folder that is not empty, and stops on any error other than a symlink.

Preflight does not replace `hyperframes check`, which runs the composition in a browser.

## JSON formats

Both files are version 1. Validators reject unknown and missing keys. `frame` is always `round(time * fps)`.

`beatgrid.json`

```json
{
  "schema": "takt/beatgrid",
  "version": 1,
  "fps": 60,
  "source": { "file": "song.wav", "sha256": "<64 hex digits>", "duration": 180.0 },
  "tempo": { "bpm": 124.0, "confidence": 0.72, "steady": true, "beatsPerBar": 4, "downbeatConfidence": 0.44 },
  "beats": [{ "index": 0, "time": 0.3, "frame": 18, "strength": 0.81, "downbeat": true }],
  "downbeats": [0.3],
  "impacts": [{ "rank": 1, "time": 7.64, "frame": 458, "score": 0.98, "beat": 16 }]
}
```

`steady` is true when one fixed tempo fits the whole track. `impacts[].beat` is null when a hit falls between beats.

`impact-plan.json`

```json
{
  "schema": "takt/impact-plan",
  "version": 1,
  "fps": 60,
  "seed": 873244444,
  "width": 1920,
  "height": 1080,
  "frames": 720,
  "music": "assets/music.wav",
  "clipsDir": "../footage",
  "shots": [{ "id": "shot-001", "clip": "a.mp4", "sourceStart": 1.2, "start": 0, "frames": 120,
              "output": "assets/shots/shot-001.mp4", "impact": null }],
  "seams": [{ "from": "shot-001", "to": "shot-002", "cut": 120, "axis": "x", "dir": -1, "frames": 20 }]
}
```

`start`, `cut` and `frames` count output frames. An impact shot has `"impact": { "rank": 1, "score": 0.98, "frames": 3 }`.

## Limits

- Tempo tracking follows drift of about 7% either way. Beyond that it can add or miss beats, and `analyze` warns when the beat is weak.
- The time signature is not detected. Use `--beats-per-bar 3` for a waltz.
- HDR clips are not tone-mapped; `scaffold` warns about them.
- Clip sound is dropped. The music is the only audio track.

## Tests

`npm test` builds synthetic audio and tiny clips, and runs everything end to end. It aims for 10 seconds and prints a warning, not a failure, if a slower machine takes longer.

## License

GSAP is an npm dependency under its own license and is copied into each project. The rest is original code, released under the [MIT License](LICENSE).
