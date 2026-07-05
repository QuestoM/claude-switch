'use strict';

/**
 * Turn Claude Code's signals into a swap decision.
 *
 * PRIMARY signal: the statusLine rate-limit data that Claude Code feeds to the
 * statusLine command (see statusline.js). Schema (verified in the binary):
 *
 *   rate_limits: {
 *     five_hour: { used_percentage: 0..100, resets_at: <epoch seconds> },
 *     seven_day: { used_percentage: 0..100, resets_at: <epoch seconds> }
 *   }
 *
 * This gives us the EXACT reset time per window — no fuzzy text parsing needed.
 *
 * FALLBACK signal: scrape the limit-reached notification text (only if the
 * rate-limit data is ever unavailable). Wording changes between versions, so
 * patterns are configurable and near-misses are logged.
 */

const { config } = require('./config');
const { log, stripAnsi } = require('./util');

/**
 * Given the parsed rate-limit state our relay wrote, decide whether the active
 * account is out of capacity — considering BOTH the 5-hour window AND the
 * 7-day (weekly) window. The weekly cap is the binding constraint for heavy
 * users: an account maxed on the weekly limit stays blocked for days even
 * after its 5-hour window resets, so we must not route to it until the weekly
 * window frees.
 *
 * An account is "exhausted" if EITHER window is over its threshold. It becomes
 * usable again only when the LATEST blocking window resets, so:
 *   resetsAtMs = max(resets_at of every currently-blocking window)
 *
 * Returns { exhausted, resetsAtMs, usedPct (5h, for display), blockingPct,
 *           reason ('five_hour' | 'seven_day' | 'five_hour+seven_day' | null) }.
 */
function evaluateRateState(state) {
  const c = config();
  const windows = [];
  const consider = (w, threshold, name) => {
    if (!w || typeof w.used_percentage !== 'number') return;
    windows.push({
      name,
      usedPct: w.used_percentage,
      over: w.used_percentage >= threshold,
      resetMs: typeof w.resets_at === 'number' ? Math.round(w.resets_at * 1000) : null,
    });
  };
  consider(state && state.five_hour, c.switchThresholdPct, 'five_hour');
  consider(state && state.seven_day, c.weeklyThresholdPct, 'seven_day');

  const fh = windows.find((w) => w.name === 'five_hour');
  const usedPct = fh ? fh.usedPct : null;

  const blocking = windows.filter((w) => w.over);
  const exhausted = blocking.length > 0;

  let resetsAtMs = null;
  let blockingPct = null;
  if (exhausted) {
    const times = blocking.map((w) => w.resetMs).filter((x) => x != null);
    resetsAtMs = times.length ? Math.max(...times) : null;
    blockingPct = Math.max(...blocking.map((w) => w.usedPct));
  }
  const reason = blocking.map((w) => w.name).join('+') || null;
  return { exhausted, resetsAtMs, usedPct, blockingPct, reason };
}

/** Compile the fallback text matchers once. */
function compileMatchers() {
  const c = config();
  const flags = 'i';
  return {
    limit: c.limitPatterns.map((p) => new RegExp(p, flags)),
    resetAt: c.resetAtPatterns.map((p) => new RegExp(p, flags)),
    resetIn: c.resetInPatterns.map((p) => new RegExp(p, flags)),
  };
}

/**
 * Fallback: scan a chunk of Claude Code output text for a limit notification.
 * Returns { hit: bool, resetsAtMs: number|null } and logs limit-looking lines
 * that don't match so patterns can be tuned.
 */
function scanText(text, matchers) {
  const clean = stripAnsi(text);
  let hit = false;
  for (const re of matchers.limit) {
    if (re.test(clean)) {
      hit = true;
      break;
    }
  }
  if (!hit) {
    // Log near-misses (lines that mention "limit" but didn't match) to help tuning.
    for (const line of clean.split(/\r?\n/)) {
      if (/limit/i.test(line) && line.trim()) {
        log(`near-miss (no pattern matched): ${line.trim().slice(0, 200)}`);
      }
    }
    return { hit: false, resetsAtMs: null };
  }
  return { hit: true, resetsAtMs: parseResetFromText(clean, matchers) };
}

/** Best-effort reset-time extraction from notification text → epoch ms. */
function parseResetFromText(text, matchers) {
  const c = config();
  // relative: "resets in 3h 20m"
  for (const re of matchers.resetIn) {
    const m = text.match(re);
    if (m) {
      const h = parseInt(m[1] || '0', 10);
      const min = parseInt(m[2] || '0', 10);
      if (h || min) return Date.now() + (h * 60 + min) * 60000;
    }
  }
  // absolute clock: "resets at 3:00pm"
  for (const re of matchers.resetAt) {
    const m = text.match(re);
    if (m && m[1]) {
      const t = parseClock(m[1]);
      if (t != null) return t;
    }
  }
  // fallback: now + configured window
  return Date.now() + c.fallbackWindowMs;
}

/** Parse "3:00pm" / "15:00" into the next future epoch-ms of that clock time. */
function parseClock(s) {
  const m = s.trim().match(/^(\d{1,2})(?::(\d{2}))?\s*(am|pm)?$/i);
  if (!m) return null;
  let hour = parseInt(m[1], 10);
  const min = m[2] ? parseInt(m[2], 10) : 0;
  const ap = m[3] ? m[3].toLowerCase() : null;
  if (ap === 'pm' && hour < 12) hour += 12;
  if (ap === 'am' && hour === 12) hour = 0;
  const now = new Date();
  const t = new Date(now);
  t.setHours(hour, min, 0, 0);
  if (t.getTime() <= now.getTime()) t.setDate(t.getDate() + 1); // next occurrence
  return t.getTime();
}

module.exports = {
  evaluateRateState,
  compileMatchers,
  scanText,
  parseResetFromText,
  parseClock,
};
