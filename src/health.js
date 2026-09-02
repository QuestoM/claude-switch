'use strict';

/**
 * Credential health: is a stored login still usable, and keep dormant ones
 * alive.
 *
 * The scheduler used to look only at rate windows (`exhaustedUntil`). A stored
 * refresh token that had quietly died (elishevap10, dead since 2026-07-08) was
 * therefore installed as the live login again and again, and every session
 * on the machine lost authentication until a manual /login. This module is
 * the missing check:
 *
 *   verifyAccount(account)  → { state: 'ok' | 'invalid' | 'unknown', ... }
 *
 *   - refreshTokenExpiresAt in the past          → invalid, no network needed
 *   - access token still valid for a while       → profile endpoint says ok/invalid
 *   - access token expired / about to expire     → refresh it through Claude
 *                                                  Code's OAuth client; success
 *                                                  rotates the stored blob
 *   - no network / 5xx                           → unknown (never guess)
 *
 * `ensureCandidate()` wraps vault.pickNext with verification: a dead candidate
 * is marked invalid (kept out of rotation until a fresh login is seen) and the
 * next one is tried. `keepDormantAlive()` refreshes idle accounts before their
 * access token lapses, so a swap never lands on a stale token.
 *
 * No token value is ever logged; only states, statuses and timestamps.
 */

const cfg = require('./config');
const vault = require('./vault');
const creds = require('./creds');
const { log, nowMs } = require('./util');

const ACCESS_MARGIN_MS = 5 * 60 * 1000; // refresh when the access token is this close to expiry

/**
 * Pure decision (exported for tests). Inputs are the facts, output is what to
 * do / what the state is:
 *   { meta, now, allowRefresh } → 'invalid-expired-refresh' | 'invalid-no-refresh'
 *                               | 'check-profile' | 'refresh' | 'cannot-refresh'
 */
function plan({ meta, now, allowRefresh = true }) {
  if (!meta || !meta.hasRefresh) return 'invalid-no-refresh';
  if (meta.refreshTokenExpiresAt != null && meta.refreshTokenExpiresAt <= now) {
    return 'invalid-expired-refresh';
  }
  const accessFresh = meta.hasAccess && meta.expiresAt != null && meta.expiresAt - now > ACCESS_MARGIN_MS;
  if (accessFresh) return 'check-profile';
  return allowRefresh ? 'refresh' : 'cannot-refresh';
}

/**
 * Verify one account's stored login. Mutates `account` (credentials on a
 * successful refresh, invalidSince on a dead token) but does NOT save the
 * vault; the caller decides when to persist. Returns
 *   { state, refreshed, reason, action }.
 * Dependencies are injectable for tests.
 */
async function verifyAccount(
  account,
  { now = nowMs(), allowRefresh = true, fetchProfile = creds.fetchProfile, refreshBlob = creds.refreshBlob } = {}
) {
  if (!account || !account.credentials) {
    return { state: 'invalid', refreshed: false, reason: 'no stored credentials', action: 'none' };
  }
  const meta = creds.tokenMeta(account.credentials);
  const action = plan({ meta, now, allowRefresh });
  account.lastVerifiedAt = now;

  if (action === 'invalid-no-refresh' || action === 'invalid-expired-refresh') {
    const reason = action === 'invalid-no-refresh' ? 'no refresh token in blob' : 'refresh token past its expiry';
    vault.markInvalid(account, reason, now);
    return { state: 'invalid', refreshed: false, reason, action };
  }

  if (action === 'check-profile') {
    let token = null;
    try {
      token = JSON.parse(account.credentials)[cfg.OAUTH_KEY].accessToken;
    } catch (_) {}
    const p = await fetchProfile(token);
    if (p && p.ok) {
      vault.clearInvalid(account);
      return { state: 'ok', refreshed: false, reason: 'profile ok', action };
    }
    if (p && p.invalid) {
      // Access token rejected while not yet expired: try the refresh token
      // before giving up (a revoked access token with a live refresh token
      // is recoverable).
      if (!allowRefresh) return { state: 'invalid', refreshed: false, reason: `profile ${p.status}`, action };
      return doRefresh(account, { now, refreshBlob, why: `profile ${p.status}` });
    }
    return { state: 'unknown', refreshed: false, reason: 'profile unreachable', action };
  }

  if (action === 'cannot-refresh') {
    return { state: 'unknown', refreshed: false, reason: 'access token expired and refresh not allowed', action };
  }

  return doRefresh(account, { now, refreshBlob, why: 'access token expired' });
}

async function doRefresh(account, { now, refreshBlob, why }) {
  account.lastRefreshAttemptAt = now;
  const r = await refreshBlob(account.credentials, { now });
  if (r && r.ok) {
    account.credentials = r.blob;
    account.lastCapturedAt = now;
    vault.clearInvalid(account);
    return { state: 'ok', refreshed: true, reason: `refreshed (${why})`, action: 'refresh' };
  }
  if (r && r.invalid) {
    const reason = `refresh rejected (${r.status || r.reason || 'invalid'}; ${why})`;
    vault.markInvalid(account, reason, now);
    return { state: 'invalid', refreshed: false, reason, action: 'refresh' };
  }
  return { state: 'unknown', refreshed: false, reason: `refresh endpoint unreachable (${why})`, action: 'refresh' };
}

/**
 * Pick the next account like vault.pickNext, but verify it first. Dead
 * candidates are marked invalid (and the vault saved) and skipped; an
 * unverifiable one (offline) is accepted since the stored blob is all we
 * have. Returns { account, checked: [{ id, state, reason }] }.
 */
async function ensureCandidate(v, { excludeId, now = nowMs(), verify = true, deps } = {}) {
  const checked = [];
  const tried = new Set();
  for (;;) {
    const next = vault.pickNext(v, { excludeId, now });
    if (!next || tried.has(next.id)) return { account: null, checked };
    tried.add(next.id);
    if (!verify) return { account: next, checked };
    const r = await verifyAccount(next, Object.assign({ now }, deps || {}));
    checked.push({ id: next.id, state: r.state, reason: r.reason, refreshed: r.refreshed });
    if (r.state === 'invalid') {
      vault.save(v);
      log(`health: "${next.id}" has dead credentials (${r.reason}); kept out of rotation until a fresh login.`);
      continue;
    }
    if (r.refreshed) {
      vault.save(v);
      log(`health: refreshed the stored token of "${next.id}" before switching to it.`);
    }
    return { account: next, checked };
  }
}

/**
 * Refresh dormant (non-active, not invalid) accounts whose access token is
 * within `dormantRefreshAheadMs` of expiry, at most once per
 * `dormantRefreshMinIntervalMs` each. Saves the vault when something changed.
 * Returns the list of { id, state, reason } it acted on.
 */
async function keepDormantAlive(v, { now = nowMs(), config = cfg.config(), deps } = {}) {
  const acted = [];
  let dirty = false;
  for (const a of v.accounts) {
    if (a.id === v.activeId || vault.isInvalid(a) || !a.credentials) continue;
    const meta = creds.tokenMeta(a.credentials);
    if (!meta.hasRefresh) continue;
    const due = meta.expiresAt == null || meta.expiresAt - now <= config.dormantRefreshAheadMs;
    if (!due) continue;
    if (a.lastRefreshAttemptAt && now - a.lastRefreshAttemptAt < config.dormantRefreshMinIntervalMs) continue;
    if (meta.refreshTokenExpiresAt != null && meta.refreshTokenExpiresAt <= now) {
      vault.markInvalid(a, 'refresh token past its expiry', now);
      acted.push({ id: a.id, state: 'invalid', reason: a.invalidReason, refreshed: false });
      dirty = true;
      log(`health: dormant "${a.id}" has dead credentials (${a.invalidReason}); kept out of rotation.`);
      continue;
    }
    const r = await doRefresh(a, { now, refreshBlob: (deps && deps.refreshBlob) || creds.refreshBlob, why: 'dormant keep-alive' });
    a.lastVerifiedAt = now;
    acted.push({ id: a.id, state: r.state, reason: r.reason, refreshed: r.refreshed });
    dirty = true;
    if (r.state === 'invalid') log(`health: dormant "${a.id}" has dead credentials (${r.reason}); kept out of rotation.`);
    else if (r.refreshed) log(`health: refreshed the dormant token of "${a.id}" (${r.reason}).`);
  }
  if (dirty) vault.save(v);
  return acted;
}

/** Verify every account (used by `claude-switch check`). Saves the vault. */
async function checkAll(v, { now = nowMs(), allowRefresh = true, deps } = {}) {
  const rows = [];
  for (const a of v.accounts) {
    const r = await verifyAccount(a, Object.assign({ now, allowRefresh }, deps || {}));
    const meta = creds.tokenMeta(a.credentials || '');
    rows.push({
      id: a.id,
      active: a.id === v.activeId,
      state: r.state === 'unknown' && vault.isInvalid(a) ? 'invalid' : r.state,
      reason: r.reason,
      refreshed: r.refreshed,
      accessExpiresAt: meta.expiresAt,
      refreshExpiresAt: meta.refreshTokenExpiresAt,
    });
  }
  vault.save(v);
  return rows;
}

module.exports = { plan, verifyAccount, doRefresh, ensureCandidate, keepDormantAlive, checkAll, ACCESS_MARGIN_MS };
