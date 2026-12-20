'use strict';

/**
 * The two credential operations shared by the CLI and the runner:
 *   captureActive() — snapshot the LIVE blob into the vault slot of the
 *                     account it belongs to (protects against a rotated
 *                     refresh token).
 *   applyAccount()  — make a stored account the live/active one.
 *
 * Whose the live blob is comes from the credential (src/shared-login.js
 * identify: the profile server, cached per refresh-token fingerprint; without
 * it, the identity file only when it names the active slot's account), never
 * from vault.activeId. A blob of another account goes into that account's
 * slot (a new one when it has none); the active slot is then left as it was.
 */

const credsMod = require('./creds');
const vault = require('./vault');
const sharedLogin = require('./shared-login');
const { nowMs, log: utilLog } = require('./util');

function resolve(deps = {}) {
  const creds = deps.creds || credsMod;
  return {
    creds,
    log: deps.log || utilLog,
    stateFile: deps.stateFile || undefined,
    login: {
      readShared: () => creds.readActive(),
      readIdentity: () => creds.readIdentity(),
      fetchProfile: deps.fetchProfile || creds.fetchProfile,
      log: deps.log || utilLog,
    },
  };
}

/**
 * Capture the live blob into the slot of the account it belongs to.
 * -> {captured, action, slot, reason}. With strict, a live blob whose owner
 * cannot be established (and whose identity file does not name the active
 * slot's account) throws before anything is written.
 */
async function captureLive(v, { silent = false, strict = false, refreshIdentity = false, deps = {} } = {}) {
  const d = resolve(deps);
  const now = nowMs();
  let blob;
  try {
    blob = String(d.creds.readActive()).replace(/\n$/, '');
  } catch (e) {
    if (sharedLogin.isNotFound(e)) {
      if (!silent) d.log('capture: there is no live login to capture.');
      return { captured: false, action: 'no-login', slot: null, reason: 'no live login' };
    }
    if (strict) throw new Error(`The live login could not be read (${e.message}); nothing was captured or switched.`);
    d.log(`capture: could not read live creds: ${e.message}`);
    return { captured: false, action: 'unknown', slot: null, reason: e.message };
  }
  credsMod.parseAndValidate(blob); // sanity-check shape before storing
  const active = vault.activeAccount(v);
  if (active && active.credentials === blob && !refreshIdentity) return { captured: true, action: 'none', slot: active.id, reason: null };

  const state = sharedLogin.readState(d.stateFile);
  const idr = await sharedLogin.identify(blob, { now, v, state, deps: d.login });
  if (!idr.ok) {
    sharedLogin.writeState(state, d.stateFile);
    if (idr.kind === 'dead') {
      d.log('capture: the live login was rejected by the server (401/403); nothing captured.');
      return { captured: false, action: 'shared-dead', slot: null, reason: idr.error };
    }
    const msg =
      `Cannot tell whose login is live in the shared home (${idr.error}), and the identity file does not name ` +
      `the account of "${v.activeId || 'none'}"; nothing was captured${strict ? ' or switched' : ''}. Retry when the network is back.`;
    if (strict) throw new Error(msg);
    d.log(`capture: ${msg}`);
    return { captured: false, action: 'unknown', slot: null, reason: idr.error };
  }
  const res = sharedLogin.place(v, blob, idr.id, { now, refreshIdentity });
  if (res.action === 'older-generation') {
    sharedLogin.writeState(state, d.stateFile);
    d.log(`capture: the live login of "${res.slot}" is an older token generation than the stored one; kept the stored one.`);
    return { captured: false, action: res.action, slot: res.slot, reason: 'older generation' };
  }
  if (res.action !== 'none') vault.save(v);
  sharedLogin.setCurrent(state, idr.fp, res, idr.id, now);
  sharedLogin.recordEvent(state, res, { now, log: d.log });
  sharedLogin.writeState(state, d.stateFile);
  return { captured: true, action: res.action, slot: res.slot, reason: null };
}

/** Capture the live blob into its account's slot. Returns true when it is stored. */
async function captureActive(v, opts = {}) {
  const r = await captureLive(v, opts);
  return r.captured;
}

/**
 * Like captureActive, and the slot's identity is refreshed from the profile
 * server. With strict (the `capture` command) an unknown owner throws.
 */
async function captureActiveWithIdentity(v, opts = {}) {
  const r = await captureLive(v, Object.assign({ refreshIdentity: true }, opts));
  return r.captured;
}

/**
 * Switch the live login to stored account `id`.
 *   1. capture the outgoing blob into the slot of the account it belongs to
 *      (throws, before anything is written, when that cannot be told),
 *   2. write account id's stored blob into the live store (verified read-back),
 *   3. update ~/.claude.json identity to match,
 *   4. mark it active.
 */
async function applyAccount(v, id, { deps = {} } = {}) {
  const d = resolve(deps);
  const target = vault.getAccount(v, id);
  if (!target) throw new Error(`No such account: "${id}"`);
  if (!target.credentials) {
    throw new Error(`Account "${id}" has no stored credentials. Run \`claude-switch add ${id}\` while logged in as it.`);
  }
  credsMod.parseAndValidate(target.credentials);

  // 1. Protect the outgoing login's (possibly rotated) refresh token, in its own account's slot.
  await captureLive(v, { silent: true, strict: true, deps });

  // The capture may have filed the live blob into the target's own slot (it was already live).
  const blob = target.credentials;

  // 2. Install target creds live (writeActive verifies the read-back).
  d.creds.writeActive(blob);

  // 3. Make the displayed identity match the live token.
  if (target.identity) d.creds.writeIdentity(target.identity);

  // 4. Record the switch.
  v.activeId = id;
  target.lastActivatedAt = nowMs();
  vault.save(v);

  d.log(`Switched active account -> "${id}" (${credsMod.identityLabel(target.identity)}).`);
  return target;
}

/**
 * `claude-switch add <label>` (the caller has checked --force): store the live
 * blob under `label`. A fresh login is a working login, so an invalid mark on
 * that slot is cleared. -> {account, identity}
 */
async function addFromLive(v, label, { deps = {} } = {}) {
  const d = resolve(deps);
  let blob;
  try {
    blob = d.creds.readActive();
  } catch (e) {
    throw new Error(`Cannot read the live credentials: ${e.message}`);
  }
  credsMod.parseAndValidate(blob);
  // Identity comes from the token itself (profile endpoint) so the label
  // always matches the credentials, even if the identity file is stale.
  const build = d.creds.buildIdentity || credsMod.buildIdentity;
  const identity = (await build(blob)) || d.creds.readIdentity();
  const account = vault.upsertAccount(v, label, {
    credentials: blob,
    identity,
    lastCapturedAt: nowMs(),
    exhaustedUntil: null,
  });
  vault.clearInvalid(account);
  // If this is the account that's currently live, mark it active.
  if (!v.activeId) v.activeId = label;
  vault.save(v);
  return { account, identity };
}

module.exports = { captureActive, captureActiveWithIdentity, captureLive, applyAccount, addFromLive };
