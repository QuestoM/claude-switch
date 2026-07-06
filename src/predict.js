'use strict';

/**
 * Burn-rate prediction over a rate-usage time series.
 *
 * Pure functions only — no I/O, no clock reads except the `now` you pass in —
 * so every branch is unit-testable. A "series" is an array of
 * `{ ts: <epoch ms>, pct: 0..100 }` samples in any order.
 *
 * The model is deliberately simple and robust: a least-squares line over the
 * samples inside a trailing window gives a burn rate in %/hour. From the burn
 * rate and the latest sample we project when usage crosses a target percentage.
 * We never extrapolate from too few or too-spread-out points — a low-confidence
 * series returns nulls so callers fall back to the static threshold.
 */

const HOUR_MS = 3600 * 1000;

/** Samples within `windowMs` of the newest one, sorted oldest→newest. */
function windowed(series, windowMs, now) {
  if (!Array.isArray(series) || series.length === 0) return [];
  const clean = series
    .filter((s) => s && typeof s.ts === 'number' && typeof s.pct === 'number')
    .sort((a, b) => a.ts - b.ts);
  if (clean.length === 0) return [];
  const newest = Math.max(clean[clean.length - 1].ts, now || 0);
  return clean.filter((s) => newest - s.ts <= windowMs);
}

/**
 * Least-squares slope of pct over time, in %/hour, plus the fit's span.
 * Returns { burnPctPerHour, spanMs, points, latest } or null if < 2 usable,
 * time-distinct points. A negative slope (usage went down — a window reset)
 * is clamped to 0: we never predict "unburning".
 */
function burnRate(series, { windowMs = 90 * 60 * 1000, now = 0 } = {}) {
  const pts = windowed(series, windowMs, now);
  if (pts.length < 2) return null;
  const t0 = pts[0].ts;
  // Regress pct against hours-since-t0.
  let sx = 0, sy = 0, sxx = 0, sxy = 0;
  for (const p of pts) {
    const x = (p.ts - t0) / HOUR_MS;
    sx += x;
    sy += p.pct;
    sxx += x * x;
    sxy += x * p.pct;
  }
  const n = pts.length;
  const denom = n * sxx - sx * sx;
  if (denom === 0) return null; // all samples at the same instant
  const slope = (n * sxy - sx * sy) / denom;
  const latest = pts[pts.length - 1];
  return {
    burnPctPerHour: slope > 0 ? slope : 0,
    spanMs: latest.ts - t0,
    points: n,
    latest,
  };
}

/**
 * Project the epoch-ms at which usage reaches `targetPct`, or null when it is
 * unknowable (not enough signal, not currently burning, or already past). The
 * projection is anchored at the latest sample, so `now` only bounds the window.
 */
function timeToPct(series, targetPct, opts = {}) {
  const br = burnRate(series, opts);
  if (!br) return null;
  const { burnPctPerHour, latest } = br;
  if (latest.pct >= targetPct) return latest.ts; // already there
  if (burnPctPerHour <= 0) return null; // flat — never reaches target
  const hours = (targetPct - latest.pct) / burnPctPerHour;
  return Math.round(latest.ts + hours * HOUR_MS);
}

/**
 * Confidence-gated view used by the decision layer and the status line.
 * Returns { burnPctPerHour, etaToCapMs, etaToTargetMs, remainingPct, confident }.
 * `confident` requires enough points spanning enough time and a real burn.
 */
function project(series, { windowMs = 90 * 60 * 1000, now = 0, capPct = 100, targetPct = 100, minPoints = 3, minSpanMs = 4 * 60 * 1000 } = {}) {
  const br = burnRate(series, { windowMs, now });
  if (!br) {
    return { burnPctPerHour: null, etaToCapMs: null, etaToTargetMs: null, remainingPct: null, confident: false };
  }
  const confident = br.points >= minPoints && br.spanMs >= minSpanMs && br.burnPctPerHour > 0;
  const capAt = timeToPct(series, capPct, { windowMs, now });
  const targetAt = timeToPct(series, targetPct, { windowMs, now });
  const anchor = now || br.latest.ts;
  return {
    burnPctPerHour: br.burnPctPerHour,
    etaToCapMs: capAt != null ? Math.max(0, capAt - anchor) : null,
    etaToTargetMs: targetAt != null ? Math.max(0, targetAt - anchor) : null,
    remainingPct: Math.max(0, capPct - br.latest.pct),
    latestPct: br.latest.pct,
    confident,
  };
}

module.exports = { burnRate, timeToPct, project, windowed, HOUR_MS };
