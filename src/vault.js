'use strict';

/**
 * The vault: persistent registry of N accounts + per-account 5-hour reset
 * tracking + the selection scheduler.
 *
 * Stored as a single owner-only (0600) JSON file at ~/.claude-switch/vault.json.
 * It holds long-lived refresh tokens — treat it as secret material. Keep
 * full-disk encryption (FileVault / BitLocker) on.
 *
 * Shape:
 * {
 *   version: 1,
 *   activeId: "work" | null,
 *   installedStatusLine: {...} | undefined,   // backup of user's prior setting
 *   accounts: [
 *     {
 *       id: "work",
 *       credentials: "<raw blob string>",
 *       identity: { emailAddress, accountUuid, ... } | null,
 *       exhaustedUntil: <epoch ms> | null,     // when this window frees; null = available
 *       lastActivatedAt: <epoch ms> | null,
 *       lastCapturedAt: <epoch ms> | null
 *     }
 *   ]
 * }
 */

const cfg = require('./config');
const { readJsonOrNull, writeJsonLocked, ensureSwitchHome, nowMs } = require('./util');

const VERSION = 1;

function emptyVault() {
  return { version: VERSION, activeId: null, accounts: [] };
}

function load() {
  ensureSwitchHome();
  const v = readJsonOrNull(cfg.vaultFile);
  if (!v) return emptyVault();
  if (!Array.isArray(v.accounts)) v.accounts = [];
  if (typeof v.version !== 'number') v.version = VERSION;
  return v;
}

function save(v) {
  ensureSwitchHome();
  writeJsonLocked(cfg.vaultFile, v);
  // Mirror the active id into a tiny pointer file so hot readers (the status
  // line, every frame) don't have to parse the whole vault just to know who's
  // active — this keeps renders O(1) as the account count grows to thousands.
  try {
    writeJsonLocked(cfg.activeFile, { activeId: v.activeId || null, ts: nowMs() });
  } catch (_) {
    /* pointer is an optimization; never fail a save over it */
  }
}

/** Read just the active account id cheaply (pointer file; no vault parse). */
function readActiveId() {
  try {
    const p = readJsonOrNull(cfg.activeFile);
    if (p && typeof p.activeId === 'string') return p.activeId;
  } catch (_) {
    /* fall through */
  }
  return null;
}

function getAccount(v, id) {
  return v.accounts.find((a) => a.id === id) || null;
}

function activeAccount(v) {
  return v.activeId ? getAccount(v, v.activeId) : null;
}

function upsertAccount(v, id, fields) {
  let a = getAccount(v, id);
  if (!a) {
    a = {
      id,
      credentials: null,
      identity: null,
      exhaustedUntil: null,
      lastActivatedAt: null,
      lastCapturedAt: null,
    };
    v.accounts.push(a);
  }
  Object.assign(a, fields);
  return a;
}

function removeAccount(v, id) {
  const i = v.accounts.findIndex((a) => a.id === id);
  if (i === -1) return false;
  v.accounts.splice(i, 1);
  if (v.activeId === id) v.activeId = null;
  return true;
}

/** An account is available if it's not exhausted (or its window has passed). */
function isAvailable(a, now = nowMs()) {
  return a.exhaustedUntil == null || a.exhaustedUntil <= now;
}

/**
 * An account whose stored login was found dead (refresh token rejected, or
 * past its own expiry). It stays out of rotation until a fresh login for it
 * is seen (the reconciler clears the mark), so a dead login is never installed
 * as the live one again.
 */
function isInvalid(a) {
  return !!(a && a.invalidSince);
}

function markInvalid(a, reason, now = nowMs()) {
  if (!a) return;
  if (!a.invalidSince) a.invalidSince = now;
  a.invalidReason = String(reason || 'credentials rejected').slice(0, 200);
  a.lastVerifiedAt = now;
}

function clearInvalid(a) {
  if (!a) return;
  delete a.invalidSince;
  delete a.invalidReason;
}

/**
 * Pick the next account to switch to.
 *   - Excludes `excludeId` (typically the one that just got exhausted / active).
 *   - Considers only currently-available accounts.
 *   - Policy 'earliest-freed' (default): the account whose window freed longest
 *     ago (most likely to have a full window). Tie-break: least-recently
 *     activated.
 *   - Policy 'round-robin': next account in registry order after activeId.
 * Returns the chosen account, or null if none are available.
 */
function pickNext(v, { excludeId, now = nowMs(), policy, includeInvalid = false } = {}) {
  const chosenPolicy = policy || cfg.config().selectionPolicy;
  const usable = (a) => a.id !== excludeId && isAvailable(a, now) && (includeInvalid || !isInvalid(a));
  const candidates = v.accounts.filter(usable);
  if (candidates.length === 0) return null;

  if (chosenPolicy === 'round-robin') {
    const order = v.accounts.map((a) => a.id);
    const start = Math.max(0, order.indexOf(v.activeId));
    for (let i = 1; i <= order.length; i++) {
      const id = order[(start + i) % order.length];
      const a = getAccount(v, id);
      if (a && usable(a)) return a;
    }
    return candidates[0];
  }

  // earliest-freed (default): smallest exhaustedUntil first (null = 0 = freed
  // long ago), then least-recently activated.
  candidates.sort((a, b) => {
    const ea = a.exhaustedUntil == null ? 0 : a.exhaustedUntil;
    const eb = b.exhaustedUntil == null ? 0 : b.exhaustedUntil;
    if (ea !== eb) return ea - eb;
    const la = a.lastActivatedAt == null ? 0 : a.lastActivatedAt;
    const lb = b.lastActivatedAt == null ? 0 : b.lastActivatedAt;
    return la - lb;
  });
  return candidates[0];
}

/** Soonest moment any account's window frees (epoch ms), or null if some are already available. */
function soonestFree(v, { excludeId, now = nowMs() } = {}) {
  const pool = v.accounts.filter((a) => a.id !== excludeId && !isInvalid(a));
  if (pool.some((a) => isAvailable(a, now))) return null; // something available now
  let min = null;
  for (const a of pool) {
    if (a.exhaustedUntil != null && (min == null || a.exhaustedUntil < min)) {
      min = a.exhaustedUntil;
    }
  }
  return min;
}

/**
 * The account whose window frees SOONEST (smallest exhaustedUntil; an available
 * account counts as 0 = already free), excluding `excludeId`. Used as the
 * "least-bad" fallback when nothing is available yet: park on whichever account
 * comes back first so we resume the moment it does. Returns the account or null.
 */
function soonestAccount(v, { excludeId, now = nowMs() } = {}) {
  const pool = v.accounts.filter((a) => a.id !== excludeId && !isInvalid(a));
  let best = null;
  for (const a of pool) {
    const t = isAvailable(a, now) ? 0 : a.exhaustedUntil == null ? 0 : a.exhaustedUntil;
    if (best == null || t < best.t) best = { a, t };
  }
  return best ? best.a : null;
}

module.exports = {
  VERSION,
  emptyVault,
  load,
  save,
  readActiveId,
  getAccount,
  activeAccount,
  upsertAccount,
  removeAccount,
  isAvailable,
  isInvalid,
  markInvalid,
  clearInvalid,
  pickNext,
  soonestFree,
  soonestAccount,
};
