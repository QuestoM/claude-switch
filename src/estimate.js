'use strict';

/**
 * The bridge between a live rate sample and durable per-account knowledge.
 *
 * `record()` is called (by the watcher, and by `run`) for the ACTIVE account
 * with its current window state. It appends to that account's cross-session
 * history and refreshes `account.estimate` — a compact snapshot the status line
 * and the scheduler read:
 *
 *   estimate = {
 *     fhPct, sdPct,              // latest 5h / 7d usage %
 *     fhResetsAt, sdResetsAt,    // exact reset epoch ms per window
 *     burnFhPerHour,             // 5h burn rate from the model (null if unsure)
 *     etaCapMs,                  // projected ms until the 5h window hard-blocks
 *     remainingPct,              // 100 - fhPct (headroom left on 5h)
 *     updatedAt
 *   }
 *
 * Only the active account's estimate is ever written, and nothing here clears
 * another account's estimate. So a manual switch away from account A leaves A's
 * last estimate — its reset times and how much was left — intact for later.
 */

const cfg = require('./config');
const history = require('./history');
const predict = require('./predict');

/** Build { five_hour, seven_day } series for detect.decideSwitch. */
function histories(accountId, now = Date.now()) {
  return {
    five_hour: history.series(accountId, 'fh', { now }),
    seven_day: history.series(accountId, 'sd', { now }),
  };
}

function pctOf(w) {
  return w && typeof w.used_percentage === 'number' ? w.used_percentage : null;
}
function resetOf(w) {
  return w && typeof w.resets_at === 'number' ? Math.round(w.resets_at * 1000) : null;
}

/**
 * Record a sample for `account` and refresh account.estimate in place.
 * Returns the fresh estimate. Best-effort; the history write may be throttled.
 */
function record(account, state, now = Date.now()) {
  const c = cfg.config();
  const fh = pctOf(state && state.five_hour);
  const sd = pctOf(state && state.seven_day);
  history.record(account.id, { fh, sd }, { now });

  const fhSeries = history.series(account.id, 'fh', { now });
  const proj = predict.project(fhSeries, {
    now,
    windowMs: c.predictWindowMs,
    capPct: c.switchThresholdPct,
    targetPct: c.switchThresholdPct,
    minPoints: c.predictMinPoints,
    minSpanMs: c.predictMinSpanMs,
  });

  account.estimate = {
    fhPct: fh,
    sdPct: sd,
    fhResetsAt: resetOf(state && state.five_hour),
    sdResetsAt: resetOf(state && state.seven_day),
    burnFhPerHour: proj.confident ? round1(proj.burnPctPerHour) : null,
    etaCapMs: proj.confident ? proj.etaToCapMs : null,
    remainingPct: fh != null ? Math.max(0, 100 - fh) : null,
    updatedAt: now,
  };
  return account.estimate;
}

function round1(x) {
  return Math.round(x * 10) / 10;
}

module.exports = { record, histories };
