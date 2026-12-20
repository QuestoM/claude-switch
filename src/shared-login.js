'use strict';

/**
 * Whose login is in the shared home (~/.claude), read from the credential.
 *
 * Identity is read from the credential, never from a label: a vault id names
 * a slot, nothing more. In route mode nothing else keeps the vault's copy of
 * the shared login current, so this module is the one place that does:
 *
 *   reconcile({now, deps})   read the shared Keychain blob, establish whose it
 *                            is, and file it into the vault slot of THAT
 *                            account (adopting a rotation, following a /login
 *                            done outside claude-switch, or adding a slot for
 *                            an account the vault has never seen).
 *   identify(blob, ...)      the identity step alone (also used by swap.js).
 *   place(v, blob, id, ...)  the vault step alone, on a vault object (pure).
 *
 * Writes: only the vault file (under the vault-refresh lock, re-loaded inside
 * it) and <state dir>/shared-login.json. Never the Keychain, never
 * ~/.claude.json, never a token value in a log, a file other than the vault,
 * argv or a return value. The cache is keyed by a fingerprint of the refresh
 * token (sha256, first 16 hex), so each token generation is asked once.
 */

const crypto = require('crypto');
const path = require('path');
const cfg = require('./config');
const util = require('./util');
const vaultMod = require('./vault');
const creds = require('./creds');
const { profileLabel, uniqueLabel, GENERATION_SLACK_MS } = require('./reconcile');

const MIN = 60 * 1000;
const H = 60 * MIN;
const RENEWAL_MS = H; // a refresh-token end later by more than this is a fresh /login
const ACCESS_SLACK_MS = MIN;
const PROFILE_MIN_INTERVAL_MS = MIN; // the panel's cheap path
const RETRY_MS = 5 * MIN;
const GENERATIONS_CAP = 32;
const EVENT_ACTIONS = new Set(['renewed', 'followed-outside-login', 'added-outside-login']);

const stateFile = () => path.join(cfg.switchHome, 'shared-login.json');

function fingerprint(refreshToken) {
  return crypto.createHash('sha256').update(String(refreshToken)).digest('hex').slice(0, 16);
}

function oauthOf(blob) {
  try {
    const o = JSON.parse(blob);
    const a = o && o[cfg.OAUTH_KEY];
    return a && typeof a === 'object' ? a : null;
  } catch (_) {
    return null;
  }
}

function iso(ms) {
  return typeof ms === 'number' && Number.isFinite(ms) ? new Date(ms).toISOString() : 'unknown';
}

// --- state file ------------------------------------------------------------------------

function emptyState() {
  return { v: 1, generations: {}, current: null, lastResult: null, lastProfileCallAt: null, lastEvent: null };
}

function readState(file = stateFile()) {
  let j = null;
  try {
    j = util.readJsonOrNull(file);
  } catch (_) {
    j = null;
  }
  const s = Object.assign(emptyState(), j && typeof j === 'object' ? j : {});
  if (!s.generations || typeof s.generations !== 'object') s.generations = {};
  return s;
}

function writeState(state, file = stateFile()) {
  const gens = Object.entries(state.generations || {}).sort((a, b) => (b[1].at || 0) - (a[1].at || 0)).slice(0, GENERATIONS_CAP);
  const out = Object.assign({}, state, { generations: Object.fromEntries(gens) });
  try {
    util.writeJsonLocked(file, out);
    return true;
  } catch (_) {
    return false;
  }
}

// --- deps ---------------------------------------------------------------------------------

function defaultGuard() {
  const acc = require('./ui/accounts');
  const d = acc.resolveDeps({});
  return {
    take: (now) => acc.takeRefreshLock(now, d),
    release: () => acc.releaseRefreshLock(),
    otherWriter: () => acc.otherVaultWriter(d),
  };
}

function resolveDeps(deps = {}) {
  if (deps && deps._resolved) return deps;
  return {
    _resolved: true,
    readShared: deps.readShared || (() => creds.readActive()),
    readIdentity: deps.readIdentity || (() => creds.readIdentity()),
    fetchProfile: deps.fetchProfile || creds.fetchProfile,
    vault: deps.vault || vaultMod,
    log: deps.log || util.log,
    guard: deps.guard || null,
    stateFile: deps.stateFile || stateFile(),
    cheap: !!deps.cheap,
    minProfileIntervalMs: typeof deps.minProfileIntervalMs === 'number' ? deps.minProfileIntervalMs : PROFILE_MIN_INTERVAL_MS,
  };
}

/** A Keychain/file read error that is a clean "there is no login", not a failure. */
function isNotFound(e) {
  return /No Claude Code credentials|No credentials file|could not be found/i.test(String((e && e.message) || e));
}

// --- identity ------------------------------------------------------------------------------

function sameAccount(identity, id) {
  if (!identity || !id) return false;
  if (identity.accountUuid) return !!id.accountUuid && identity.accountUuid === id.accountUuid;
  return !!(identity.emailAddress && id.email && String(identity.emailAddress).toLowerCase() === String(id.email).toLowerCase());
}

/**
 * Whose is this blob? -> {ok: true, id: {accountUuid, email, org, source}, fp, cached, offline}
 *                      | {ok: false, kind: 'unknown'|'dead', error, fp}
 * Definite: the profile server for the access token (cached per refresh-token
 * fingerprint). Without the server and without a cached answer: the same
 * account as the active slot only when the identity file (and the blob's own
 * accountUuid, when it has one) say so; anything else is unknown. Mutates
 * `state` (the cache, lastProfileCallAt); the caller writes it.
 */
async function identify(blob, { now, v, state, deps }) {
  const d = resolveDeps(deps || {});
  const oauth = oauthOf(blob);
  if (!oauth || typeof oauth.refreshToken !== 'string' || !oauth.refreshToken) {
    return { ok: false, kind: 'unknown', error: 'the shared login is not readable (no refresh token)', fp: null };
  }
  const fp = fingerprint(oauth.refreshToken);
  const hit = state.generations[fp];
  if (hit && hit.accountUuid) {
    return { ok: true, id: { accountUuid: hit.accountUuid, email: hit.email || null, org: hit.org || null, source: 'profile' }, fp, cached: true, offline: false };
  }
  const accessLive = typeof oauth.accessToken === 'string' && oauth.accessToken && typeof oauth.expiresAt === 'number' && oauth.expiresAt > now + ACCESS_SLACK_MS;
  const throttled = d.cheap && typeof state.lastProfileCallAt === 'number' && now - state.lastProfileCallAt >= 0 && now - state.lastProfileCallAt < d.minProfileIntervalMs;
  let why = null;
  if (!accessLive) why = 'the access token has expired; asked again once the CLI renews it';
  else if (throttled) why = 'a profile call was made less than 60 s ago';
  else {
    state.lastProfileCallAt = now;
    let p = null;
    try {
      p = await d.fetchProfile(oauth.accessToken);
    } catch (_) {
      p = null;
    }
    if (p && p.ok && p.accountUuid) {
      const id = { accountUuid: p.accountUuid, email: p.emailAddress || null, org: p.organizationName || null, source: 'profile' };
      state.generations[fp] = { accountUuid: id.accountUuid, email: id.email, org: id.org, at: now };
      return { ok: true, id, fp, cached: false, offline: false };
    }
    if (p && p.invalid) return { ok: false, kind: 'dead', error: `the server rejected the shared login (${p.status || '401/403'})`, fp };
    why = 'the profile server did not answer';
  }
  // No server answer and nothing cached: only "the same account as the active slot" can be told locally.
  let idf = null;
  try {
    idf = d.readIdentity();
  } catch (_) {
    idf = null;
  }
  const active = v ? vaultMod.activeAccount(v) : null;
  const au = active && active.identity && active.identity.accountUuid;
  const blobU = typeof oauth.accountUuid === 'string' ? oauth.accountUuid : null;
  if (au && idf && idf.accountUuid === au && (!blobU || blobU === au)) {
    return {
      ok: true,
      id: { accountUuid: au, email: idf.emailAddress || active.identity.emailAddress || null, org: idf.organizationName || null, source: 'identity-file' },
      fp,
      cached: false,
      offline: true,
    };
  }
  return { ok: false, kind: 'unknown', error: why, fp };
}

// --- the vault step (pure on a vault object) ---------------------------------------------

function slotRef(a) {
  if (!a) return null;
  const i = a.identity || {};
  return { slot: a.id, email: i.emailAddress || null, accountUuid: i.accountUuid || null };
}

function mergeIdentity(prev, id) {
  return Object.assign({}, prev || {}, { emailAddress: id.email || (prev && prev.emailAddress) || null, accountUuid: id.accountUuid, organizationName: id.org || (prev && prev.organizationName) || null, source: 'token' });
}

/** The vault slot of an account: by accountUuid; by email only among slots without one. Live ones first. */
function findSlot(v, id) {
  let list = v.accounts.filter((a) => a && a.identity && a.identity.accountUuid && a.identity.accountUuid === id.accountUuid);
  if (!list.length && id.email) {
    const e = String(id.email).toLowerCase();
    list = v.accounts.filter((a) => a && (!a.identity || !a.identity.accountUuid) && a.identity && a.identity.emailAddress && String(a.identity.emailAddress).toLowerCase() === e);
  }
  if (!list.length) return null;
  return list.slice().sort((a, b) => Number(vaultMod.isInvalid(a)) - Number(vaultMod.isInvalid(b)) || (b.lastCapturedAt || 0) - (a.lastCapturedAt || 0))[0];
}

/**
 * File `blob` (identity `id`) into the vault object `v`. Mutates v; the
 * caller saves. The previously active slot is never touched unless it IS the
 * account. -> {action, slot, from, to, loginEndBefore, loginEndAfter}
 *   none | older-generation | adopted-rotation | renewed | followed-outside-login | added-outside-login
 */
function place(v, blob, id, { now, refreshIdentity = false } = {}) {
  const active = vaultMod.activeAccount(v);
  const from = slotRef(active);
  const live = creds.tokenMeta(blob);
  if (active && sameAccount(active.identity, id)) {
    if (active.credentials === blob) return { action: 'none', slot: active.id, from, to: from, loginEndBefore: live.refreshTokenExpiresAt, loginEndAfter: live.refreshTokenExpiresAt };
    const stored = creds.tokenMeta(active.credentials || '');
    if (live.expiresAt != null && stored.expiresAt != null && live.expiresAt + GENERATION_SLACK_MS < stored.expiresAt) {
      return { action: 'older-generation', slot: active.id, from, to: from, loginEndBefore: stored.refreshTokenExpiresAt, loginEndAfter: live.refreshTokenExpiresAt };
    }
    const renewed = live.refreshTokenExpiresAt != null && stored.refreshTokenExpiresAt != null && live.refreshTokenExpiresAt > stored.refreshTokenExpiresAt + RENEWAL_MS;
    active.credentials = blob;
    active.lastCapturedAt = now;
    if (id.source === 'profile' || renewed) vaultMod.clearInvalid(active);
    if (id.source === 'profile' && (renewed || refreshIdentity)) active.identity = mergeIdentity(active.identity, id);
    const to = slotRef(active);
    return { action: renewed ? 'renewed' : 'adopted-rotation', slot: active.id, from: to, to, loginEndBefore: stored.refreshTokenExpiresAt, loginEndAfter: live.refreshTokenExpiresAt };
  }
  if (id.source !== 'profile') return { action: 'unknown', slot: null, from, to: null, error: 'another account, but not told by the server' };
  const target = findSlot(v, id);
  if (target) {
    const before = creds.tokenMeta(target.credentials || '').refreshTokenExpiresAt;
    if (target.credentials === blob && v.activeId === target.id) return { action: 'none', slot: target.id, from, to: slotRef(target) };
    target.credentials = blob;
    target.identity = mergeIdentity(target.identity, id);
    vaultMod.clearInvalid(target);
    target.lastCapturedAt = now;
    target.lastActivatedAt = now;
    v.activeId = target.id;
    return { action: 'followed-outside-login', slot: target.id, from, to: slotRef(target), loginEndBefore: before, loginEndAfter: live.refreshTokenExpiresAt };
  }
  const label = uniqueLabel(v, profileLabel({ emailAddress: id.email }));
  const a = vaultMod.upsertAccount(v, label, {
    credentials: blob,
    identity: mergeIdentity(null, id),
    lastCapturedAt: now,
    lastActivatedAt: now,
    exhaustedUntil: null,
  });
  v.activeId = label;
  return { action: 'added-outside-login', slot: label, from, to: slotRef(a), loginEndBefore: null, loginEndAfter: live.refreshTokenExpiresAt };
}

/** The one switch.log line of an event, and lastEvent in the state. English; emails, slots and ISO dates only. */
function recordEvent(state, res, { now, log }) {
  if (!EVENT_ACTIONS.has(res.action)) return;
  const f = res.from || {};
  const t = res.to || {};
  const ends = `login end ${iso(res.loginEndBefore)} -> ${iso(res.loginEndAfter)}`;
  const line =
    res.action === 'renewed'
      ? `shared-login: renewed: ${t.email || t.accountUuid || '?'} (slot "${t.slot}") logged in again outside claude-switch; ${ends}`
      : `shared-login: ${res.action}: the shared home now holds ${t.email || t.accountUuid || '?'} (slot "${t.slot}"${res.action === 'added-outside-login' ? ', new' : ''}) instead of ${f.email || f.accountUuid || 'no recorded account'}${f.slot ? ` (slot "${f.slot}", left unchanged)` : ''}; ${ends}`;
  try {
    log(line);
  } catch (_) {
    /* logging never fails the reconcile */
  }
  state.lastEvent = { at: now, action: res.action, from: res.from || null, to: res.to || null, loginEndBefore: res.loginEndBefore != null ? res.loginEndBefore : null, loginEndAfter: res.loginEndAfter != null ? res.loginEndAfter : null };
}

function setCurrent(state, fp, res, id, now) {
  if (!id || !id.accountUuid) return;
  state.current = { fp, accountUuid: id.accountUuid, email: id.email || null, slot: (res && res.slot) || null, source: id.source, at: now };
}

// --- reconcile -----------------------------------------------------------------------------

/**
 * Bring the vault in line with the shared login. Never throws. -> {action, ...}
 *   unknown (read failed or identity not established), no-login, shared-dead,
 *   none, older-generation, busy (lock or another vault writer), adopted-rotation,
 *   renewed, followed-outside-login, added-outside-login
 */
async function reconcile({ now = Date.now(), deps = {} } = {}) {
  const d = resolveDeps(deps);
  const state = readState(d.stateFile);
  const done = (res) => {
    state.lastResult = { at: now, action: res.action, error: res.error || null, nextTryAt: res.action === 'unknown' || res.action === 'busy' ? now + RETRY_MS : null };
    writeState(state, d.stateFile);
    return res;
  };
  let blob;
  try {
    blob = String(d.readShared()).replace(/\n$/, '');
  } catch (e) {
    if (isNotFound(e)) return done({ action: 'no-login' });
    return done({ action: 'unknown', error: `the shared login could not be read: ${String((e && e.message) || e).slice(0, 160)}` });
  }
  let v0;
  try {
    v0 = d.vault.load();
  } catch (e) {
    return done({ action: 'unknown', error: `the vault could not be read: ${String((e && e.message) || e).slice(0, 160)}` });
  }
  const oauth = oauthOf(blob);
  const fp = oauth && oauth.refreshToken ? fingerprint(oauth.refreshToken) : null;
  const active0 = vaultMod.activeAccount(v0);
  if (active0 && active0.credentials === blob) {
    const hit = fp && state.generations[fp];
    if (hit) setCurrent(state, fp, { slot: active0.id }, { accountUuid: hit.accountUuid, email: hit.email, source: 'profile' }, now);
    return done({ action: 'none', slot: active0.id });
  }
  const idr = await identify(blob, { now, v: v0, state, deps: d });
  if (!idr.ok) return done({ action: idr.kind === 'dead' ? 'shared-dead' : 'unknown', error: idr.error });

  // Plan on a copy first: most calls find nothing to write and never take the lock.
  const plan = place(JSON.parse(JSON.stringify(v0)), blob, idr.id, { now });
  if (plan.action === 'none' || plan.action === 'older-generation' || plan.action === 'unknown') {
    if (plan.action !== 'unknown') setCurrent(state, idr.fp, plan, idr.id, now);
    return done(plan);
  }

  const guard = d.guard || defaultGuard();
  const lk = guard.take(now);
  if (!lk || !lk.ok) return done({ action: 'busy', error: lk && lk.pid ? `the vault is locked by pid ${lk.pid}` : `the vault lock could not be taken (${(lk && lk.error) || 'unknown'})` });
  let res;
  try {
    const other = guard.otherWriter ? await guard.otherWriter() : null;
    if (other) {
      res = { action: 'busy', error: other.pid ? `another claude-switch vault writer runs (pid ${other.pid})` : `the process list could not be read (${other.error})` };
    } else {
      const v = d.vault.load(); // re-loaded inside the lock: a concurrent update is never lost
      res = place(v, blob, idr.id, { now });
      if (res.action !== 'none' && res.action !== 'older-generation' && res.action !== 'unknown') d.vault.save(v);
    }
  } catch (e) {
    res = { action: 'unknown', error: `the vault write failed: ${String((e && e.message) || e).slice(0, 160)}` };
  } finally {
    try {
      guard.release();
    } catch (_) {
      /* a stale lock is taken over after 60 s */
    }
  }
  if (res.action !== 'unknown' && res.action !== 'busy') setCurrent(state, idr.fp, res, idr.id, now);
  recordEvent(state, res, { now, log: d.log });
  return done(res);
}

module.exports = {
  reconcile,
  identify,
  place,
  recordEvent,
  setCurrent,
  readState,
  writeState,
  stateFile,
  fingerprint,
  isNotFound,
  sameAccount,
  EVENT_ACTIONS,
};
