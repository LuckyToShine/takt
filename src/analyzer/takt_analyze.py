#!/usr/bin/env python3
"""Beat grid and impact analysis. Prints one beatgrid JSON document on stdout.

Pipeline: FFmpeg PCM pipe -> log-band spectral flux -> autocorrelation tempo ->
dynamic-programming beat tracking -> sample-level onset refinement -> steady-grid fit.
"""
import argparse
import hashlib
import json
import os
import subprocess
import sys

try:
    import numpy as np
except ImportError:
    sys.exit("numpy is missing; install it for this Python (pip install numpy)")

SR = 24000
HOP = 200  # 120 analysis frames per second: half a frame at 60 fps
RATE = SR / HOP
WIN = 1024
LEAD = SR // 10  # silence put before the track, so an onset at time 0 still shows as a rise
BANDS = 40


def fail(message):
    sys.exit(message)


def decode(path):
    cmd = ["ffmpeg", "-nostdin", "-v", "error", "-i", "file:" + path, "-map", "0:a:0",
           "-ac", "1", "-ar", str(SR), "-f", "f32le", "-"]
    try:
        out = subprocess.run(cmd, capture_output=True, check=False)
    except FileNotFoundError:
        fail("ffmpeg not found on PATH")
    if out.returncode:
        fail("cannot decode audio: " + out.stderr.decode(errors="replace").strip()[-300:])
    x = np.frombuffer(out.stdout, dtype="<f4")
    peak = float(np.max(np.abs(x))) if len(x) else 0.0
    if len(x) < SR or peak < 1e-4:
        fail("track is silent or shorter than one second")
    return x / peak


def band_spectrum(x):
    """Log-compressed energy in BANDS log-spaced bands; frame i is centred on sample i * HOP."""
    padded = np.pad(x, (WIN // 2, WIN // 2))
    frames = np.lib.stride_tricks.sliding_window_view(padded, WIN)[::HOP]
    freqs = np.fft.rfftfreq(WIN, 1 / SR)
    edges = np.geomspace(30, 11000, BANDS + 1)
    bank = np.zeros((len(freqs), BANDS), dtype=np.float32)
    for b in range(BANDS):
        hit = (freqs >= edges[b]) & (freqs < edges[b + 1])
        if not hit.any():  # low bands are narrower than one FFT bin
            hit[np.argmin(np.abs(freqs - np.sqrt(edges[b] * edges[b + 1])))] = True
        bank[hit, b] = 1 / hit.sum()
    window = np.hanning(WIN).astype(np.float32)
    chunks = [np.abs(np.fft.rfft(frames[i:i + 2048] * window, axis=1)).astype(np.float32) @ bank
              for i in range(0, len(frames), 2048)]
    return np.log1p(10 * np.concatenate(chunks)), edges[:-1] < 150


def smooth(v, n):
    return np.convolve(np.pad(v, (n // 2, n - 1 - n // 2), mode="edge"), np.ones(n) / n, "valid")


def onset_envelope(bands):
    flux = np.zeros_like(bands)
    flux[2:] = np.maximum(0, bands[2:] - bands[:-2])
    env = flux.mean(axis=1)
    return np.maximum(0, env - smooth(env, int(RATE * 0.5) | 1))


def unit(v):
    return v / max(float(v.max()), 1e-9)


def local_peaks(env, radius):
    pad = np.pad(env, radius, constant_values=-1)
    top = np.lib.stride_tricks.sliding_window_view(pad, 2 * radius + 1).max(axis=1)
    return np.flatnonzero((env == top) & (env > 0.1))


def estimate_tempo(env, lo, hi):
    e = env - env.mean()
    n = len(e)
    size = 1 << int(np.ceil(np.log2(2 * n)))
    spec = np.fft.rfft(e, size)
    ac = np.fft.irfft(spec * np.conj(spec), size)[:n] / np.arange(n, 0, -1)
    if ac[0] <= 0:
        fail("no rhythmic onsets found")
    ac = ac / ac[0]
    bpms = np.arange(lo, hi + 0.01, 0.1)
    lags = 60 * RATE / bpms
    score = np.zeros(len(bpms))
    weight = np.zeros(len(bpms))
    for k in range(1, 5):  # multiples of the beat reinforce the true period
        ok = lags * k < n * 0.75
        score[ok] += np.interp(lags[ok] * k, np.arange(n), ac) / k
        weight[ok] += 1 / k
    if not weight.any():
        fail("track is too short for the requested tempo range")
    score = np.where(weight > 0, score / np.maximum(weight, 1e-9), -1)
    prior = np.exp(-0.5 * (np.log2(bpms / 120) / 0.9) ** 2)
    best = int(np.argmax(np.maximum(score, 0) * prior))
    return bpms[best], float(np.clip(score[best], 0, 1))


def track_beats(env, period):
    """Ellis-style dynamic programming: strong onsets spaced close to `period` frames."""
    n = len(env)
    lo, hi = int(round(period * 0.5)), int(round(period * 2))
    lags = np.arange(lo, hi + 1)
    penalty = -4.0 * np.log(lags / period) ** 2 * 4
    total = env.copy()
    back = np.full(n, -1)
    for t in range(lo, n):
        k = min(t, hi) - lo + 1
        cand = total[t - lags[:k]] + penalty[:k]
        j = int(np.argmax(cand))
        if cand[j] > 0:
            total[t] += cand[j]
            back[t] = t - lags[j]
    tail = max(0, n - int(period) - 1)
    t = tail + int(np.argmax(total[tail:]))
    beats = []
    while t >= 0:
        beats.append(t)
        t = back[t]
    return np.array(beats[::-1])


def refine(x, t, reach=0.025):
    """Move an onset estimate to the steepest energy rise within `reach` seconds."""
    step = SR // 1000
    a = max(0, int((t - reach) * SR) - 8 * step)
    seg = np.abs(x[a:int((t + reach) * SR) + 4 * step])
    cells = seg[: len(seg) // step * step].reshape(-1, step).mean(axis=1)
    if len(cells) < 13:
        return t
    c = np.concatenate([[0], np.cumsum(cells)])
    i = np.arange(8, len(cells) - 3)
    rise = np.log(1e-3 + (c[i + 4] - c[i]) / 4) - np.log(1e-3 + (c[i] - c[i - 8]) / 8)
    best = int(np.argmax(rise))
    return (a + i[best] * step) / SR if rise[best] > 0.2 else t


def fit_grid(times, weights):
    """Robust line fit time = a + b * k. Returns (a, b, share of beats within 25 ms)."""
    k = np.arange(len(times), dtype=float)
    w = weights + 1e-3
    for _ in range(12):
        km, tm = np.average(k, weights=w), np.average(times, weights=w)
        b = np.sum(w * (k - km) * (times - tm)) / np.sum(w * (k - km) ** 2)
        a = tm - b * km
        res = np.abs(times - a - b * k)
        w = (weights + 1e-3) / (1 + (res / 0.01) ** 2)
    strong = weights >= np.median(weights)
    return a, b, float(np.mean(res[strong] < 0.025))


def at(v, frames, radius):
    """Largest value of v within `radius` frames of each index."""
    idx = np.clip(frames[:, None] + np.arange(-radius, radius + 1), 0, len(v) - 1)
    return v[idx].max(axis=1)


def find_downbeats(frames, per_bar, onset, low, bands):
    if per_bar == 1 or len(frames) < per_bar:
        return 0, 0.0
    means = np.array([s.mean(axis=0) for s in np.split(bands, frames)[1:]])
    change = np.concatenate([[0], np.abs(np.diff(means, axis=0)).mean(axis=1)])
    accent = at(onset, frames, 3) + 1.5 * at(low, frames, 3) + 0.5 * unit(change)
    score = np.array([accent[p::per_bar].mean() for p in range(per_bar)])
    order = np.argsort(-score, kind="stable")
    gap = (score[order[0]] - score[order[1]]) / (score[order[0]] + 1e-9)
    return int(order[0]), float(np.clip(gap, 0, 1))


def find_impacts(x, onset, low, beat_times, downbeats, limit):
    peaks = local_peaks(onset, int(RATE * 0.1))
    if not len(peaks):
        return []
    level = 10 * np.log10(1e-6 + np.add.reduceat(x ** 2, np.arange(0, len(x), HOP)) / HOP)
    c = np.concatenate([[0], np.cumsum(level)])
    span = int(RATE * 0.4)

    def mean(a, b):
        a, b = np.clip(a, 0, len(level)), np.clip(b, 0, len(level))
        return (c[b] - c[a]) / np.maximum(1, b - a)

    jump = np.clip(mean(peaks, peaks + span) - mean(peaks - span, peaks), 0, 12) / 12
    times = np.array([refine(x, p / RATE) for p in peaks])
    near = np.abs(times[:, None] - beat_times[None, :])
    beat, dist = near.argmin(axis=1), near.min(axis=1)
    on_down = (dist < 0.05) & np.isin(beat, downbeats)
    score = 0.45 * onset[peaks] + 0.25 * at(low, peaks, 3) + 0.2 * jump + 0.1 * on_down
    kept = []
    for i in np.argsort(-score, kind="stable"):
        if all(abs(times[i] - times[j]) >= 0.4 for j in kept):
            kept.append(i)
        if len(kept) == limit:
            break
    return [(times[i], score[i], int(beat[i]) if dist[i] < 0.05 else None) for i in kept]


def main():
    p = argparse.ArgumentParser()
    p.add_argument("audio")
    p.add_argument("--fps", type=float, default=60)
    p.add_argument("--min-bpm", type=float, default=70)
    p.add_argument("--max-bpm", type=float, default=190)
    p.add_argument("--beats-per-bar", type=int, default=4)
    p.add_argument("--max-impacts", type=int, default=32)
    a = p.parse_args()

    x = decode(a.audio)
    duration = len(x) / SR
    lead = LEAD / SR
    x = np.concatenate([np.zeros(LEAD, dtype=x.dtype), x])
    bands, is_low = band_spectrum(x)
    env = onset_envelope(bands)
    onset = unit(env)
    # Linear bass energy: log compression would hide the difference between a soft and a hard kick.
    bass = np.expm1(bands[:, is_low]).mean(axis=1)
    low = unit(np.maximum(0, np.diff(bass, prepend=0)))
    if len(local_peaks(onset, int(RATE * 0.1))) < 4:
        fail("no rhythmic onsets found")

    bpm, confidence = estimate_tempo(onset, a.min_bpm, a.max_bpm)
    raw = track_beats(onset, 60 * RATE / bpm)
    if len(raw) < 3:
        fail("no stable beat found")
    times = np.array([refine(x, f / RATE) for f in raw])
    start, period, steady_share = fit_grid(times, onset[raw])
    steady = steady_share >= 0.8
    if steady:
        first = int(np.ceil((lead - start - 0.02) / period))
        last = int(np.floor((lead + duration - 0.02 - start) / period))
        times = np.maximum(lead, start + period * np.arange(first, last + 1))
    else:
        times = np.maximum.accumulate(times)
        times = times[np.concatenate([[True], np.diff(times) > 0.1])]
        period = float(np.median(np.diff(times)))

    frames = np.minimum(np.round(times * RATE).astype(int), len(onset) - 1)
    phase, down_conf = find_downbeats(frames, a.beats_per_bar, onset, low, bands)
    downbeats = np.arange(phase, len(times), a.beats_per_bar)
    impacts = find_impacts(x, onset, low, times, downbeats, a.max_impacts)

    def stamp(t):
        # Same rounding as JavaScript Math.round, so both sides agree on the frame.
        t = round(float(min(max(t - lead, 0), duration)), 6)
        return {"time": t, "frame": int(np.floor(t * a.fps + 0.5))}

    strength = at(onset, frames, 3)
    beats = [{"index": i, **stamp(t), "strength": round(float(strength[i]), 4),
              "downbeat": i % a.beats_per_bar == phase} for i, t in enumerate(times)]
    with open(a.audio, "rb") as fh:
        digest = hashlib.file_digest(fh, "sha256").hexdigest()
    json.dump({
        "schema": "takt/beatgrid",
        "version": 1,
        "fps": a.fps if a.fps % 1 else int(a.fps),
        "source": {"file": os.path.basename(a.audio), "sha256": digest, "duration": round(duration, 6)},
        "tempo": {"bpm": round(60 / float(period), 3), "confidence": round(confidence, 4), "steady": bool(steady),
                  "beatsPerBar": a.beats_per_bar, "downbeatConfidence": round(down_conf, 4)},
        "beats": beats,
        "downbeats": [b["time"] for b in beats if b["downbeat"]],
        "impacts": [{"rank": r + 1, **stamp(t), "score": round(float(min(s, 1)), 4), "beat": b}
                    for r, (t, s, b) in enumerate(impacts)],
    }, sys.stdout, indent=2)
    print()


if __name__ == "__main__":
    main()
