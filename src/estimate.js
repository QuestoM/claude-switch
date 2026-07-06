'use strict';

/**
 * The bridge between a live rate sample and durable per-account knowledge.
 *
 * `record()` is called (by the watcher, and by `run`) for the ACTIVE account
 * with its current window state. It appends to that account's cross-session
 * history and writes a compact per-account estimate file that the status line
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
 * SCALE: estimates live in their own per-account files under estimates/, NOT in
 * vault.json. So refreshing an estimate every few seconds never rewrites the
 * (potentially huge) credential vault, and the tool scales to thousands of
 * accounts. Only the active account's estimate is written, and nothing here
 * touches another account's file — so a manual switch away from account A
 * leaves A's estimate (reset times, how much was left) intact for later.
 */

const fs = require('fs');
const path = require('path');
const cfg = require('./config');
const history = require('./history');
const predict = require('./predict');
const { ensureSwitchHome, ensureDir, writeJsonLocked, readJsonOrNull } = require('./util');

function safeId(accountId) {
  return String(accountId).replace(/[^A-Za-z0-9._-]/g, '_');
}
function fileFor(accountId) {
  return path.join(cfg.estimatesDir, `${safeId(accountId)}.json`);
}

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
function round1(x) {
  return Math.round(x * 10) / 10;
}

/** Load one account's saved estimate (or null). */
function load(accountId) {
  try {
    return readJsonOrNull(fileFor(accountId));
  } catch (_) {
    return null;
  }
}

/** Load estimates for many account ids at once → { id: estimate|null }. */
function loadMany(ids) {
  const out = {};
  for (const id of ids) out[id] = load(id);
  return out;
}

/** Delete an account's estimate file (used when an account is removed). */
function drop(accountId) {
  try {
    fs.unlinkSync(fileFor(accountId));
  } catch (_) {
    /* already gone */
  }
}

/**
 * Record a sample for `accountId`, refresh its history and estimate file, and
 * return the fresh estimate. Best-effort; the history write may be throttled.
 * Accepts an id or an account-like object with an `id`.
 */
function record(account, state, now = Date.now()) {
  const accountId = typeof account === 'string' ? account : account && account.id;
  if (!accountId) return null;
  const c = cfg.config();
  const fh = pctOf(state && state.five_hour);
  const sd = pctOf(state && state.seven_day);
  history.record(accountId, { fh, sd }, { now });

  const fhSeries = history.series(accountId, 'fh', { now });
  const proj = predict.project(fhSeries, {
    now,
    windowMs: c.predictWindowMs,
    capPct: c.switchThresholdPct,
    targetPct: c.switchThresholdPct,
    minPoints: c.predictMinPoints,
    minSpanMs: c.predictMinSpanMs,
  });

  const est = {
    fhPct: fh,
    sdPct: sd,
    fhResetsAt: resetOf(state && state.five_hour),
    sdResetsAt: resetOf(state && state.seven_day),
    burnFhPerHour: proj.confident ? round1(proj.burnPctPerHour) : null,
    etaCapMs: proj.confident ? proj.etaToCapMs : null,
    remainingPct: fh != null ? Math.max(0, 100 - fh) : null,
    updatedAt: now,
  };
  try {
    ensureSwitchHome();
    ensureDir(cfg.estimatesDir, 0o700);
    writeJsonLocked(fileFor(accountId), est);
  } catch (_) {
    /* estimate persistence is best-effort */
  }
  // Convenience for in-memory callers; not the source of truth.
  if (account && typeof account === 'object') account.estimate = est;
  return est;
}

module.exports = { record, histories, load, loadMany, drop, fileFor };
