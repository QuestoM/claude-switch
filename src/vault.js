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
 * Pick the next account to switch to.
 *   - Excludes `excludeId` (typically the one that just got exhausted / active).
 *   - Considers only currently-available accounts.
 *   - Policy 'earliest-freed' (default): the account whose window freed longest
 *     ago (most likely to have a full window). Tie-break: least-recently
 *     activated.
 *   - Policy 'round-robin': next account in registry order after activeId.
 * Returns the chosen account, or null if none are available.
 */
function pickNext(v, { excludeId, now = nowMs(), policy } = {}) {
  const chosenPolicy = policy || cfg.config().selectionPolicy;
  const candidates = v.accounts.filter(
    (a) => a.id !== excludeId && isAvailable(a, now)
  );
  if (candidates.length === 0) return null;

  if (chosenPolicy === 'round-robin') {
    const order = v.accounts.map((a) => a.id);
    const start = Math.max(0, order.indexOf(v.activeId));
    for (let i = 1; i <= order.length; i++) {
      const id = order[(start + i) % order.length];
      const a = getAccount(v, id);
      if (a && a.id !== excludeId && isAvailable(a, now)) return a;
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
  const pool = v.accounts.filter((a) => a.id !== excludeId);
  if (pool.some((a) => isAvailable(a, now))) return null; // something available now
  let min = null;
  for (const a of pool) {
    if (a.exhaustedUntil != null && (min == null || a.exhaustedUntil < min)) {
      min = a.exhaustedUntil;
    }
  }
  return min;
}

module.exports = {
  VERSION,
  emptyVault,
  load,
  save,
  getAccount,
  activeAccount,
  upsertAccount,
  removeAccount,
  isAvailable,
  pickNext,
  soonestFree,
};
