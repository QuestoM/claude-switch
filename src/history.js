'use strict';

/**
 * Per-account, cross-session usage history — the raw material for burn-rate
 * prediction. One append-only JSONL file per account under
 * ~/.claude-switch/history/<safe-id>.jsonl, each line:
 *
 *   { "ts": <epoch ms>, "fh": <5h % | null>, "sd": <7d % | null> }
 *
 * The file persists across sessions and conversations (unlike the per-session
 * rate samples in rate/, which are pruned after minutes), so the predictor sees
 * a continuous trend even as individual `claude` sessions come and go.
 *
 * Writes are throttled and the file is compacted on read so it stays small.
 */

const fs = require('fs');
const path = require('path');
const cfg = require('./config');
const { ensureDir, ensureSwitchHome, log } = require('./util');

function safeId(accountId) {
  return String(accountId).replace(/[^A-Za-z0-9._-]/g, '_');
}

function fileFor(accountId) {
  return path.join(cfg.historyDir, `${safeId(accountId)}.jsonl`);
}

/** Load an account's history as an array of { ts, fh, sd }, oldest→newest. */
function load(accountId, { maxAgeMs, now = Date.now() } = {}) {
  const c = cfg.config();
  const cutoff = now - (maxAgeMs || c.historyMaxAgeMs);
  let raw;
  try {
    raw = fs.readFileSync(fileFor(accountId), 'utf8');
  } catch (_) {
    return [];
  }
  const out = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try {
      const o = JSON.parse(line);
      if (o && typeof o.ts === 'number' && o.ts >= cutoff) out.push(o);
    } catch (_) {
      /* skip a torn line */
    }
  }
  out.sort((a, b) => a.ts - b.ts);
  return out;
}

/** History as a series of { ts, pct } for one window key ('fh' | 'sd'). */
function series(accountId, key, opts) {
  return load(accountId, opts)
    .filter((o) => typeof o[key] === 'number')
    .map((o) => ({ ts: o.ts, pct: o[key] }));
}

/**
 * Append a usage point for `accountId`, throttled: skip if the last point is
 * recent AND usage didn't move (avoids growth on idle 2s renders). Compacts the
 * file (drops aged-out lines, enforces the point cap) opportunistically.
 * Best-effort — never throws. Returns true if a point was written.
 */
function record(accountId, { fh, sd }, { now = Date.now() } = {}) {
  const c = cfg.config();
  try {
    ensureSwitchHome();
    ensureDir(cfg.historyDir, 0o700);
    const existing = load(accountId, { now });
    const last = existing[existing.length - 1];
    if (last && now - last.ts < c.historyMinIntervalMs && last.fh === fh && last.sd === sd) {
      return false; // nothing changed recently
    }
    const point = { ts: now, fh: numOrNull(fh), sd: numOrNull(sd) };
    const kept = [...existing, point].slice(-c.historyMaxPoints);
    // Rewrite compacted (aged-out lines already dropped by load()).
    const file = fileFor(accountId);
    const tmp = `${file}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, kept.map((o) => JSON.stringify(o)).join('\n') + '\n', { mode: 0o600 });
    fs.renameSync(tmp, file);
    return true;
  } catch (e) {
    log(`history: record failed for "${accountId}": ${e.message}`);
    return false;
  }
}

function numOrNull(x) {
  return typeof x === 'number' && isFinite(x) ? x : null;
}

/** Delete an account's history file (used when an account is removed). */
function drop(accountId) {
  try {
    fs.unlinkSync(fileFor(accountId));
  } catch (_) {
    /* already gone */
  }
}

module.exports = { record, load, series, drop, fileFor, safeId };
