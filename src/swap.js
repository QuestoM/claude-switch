'use strict';

/**
 * The two credential operations shared by the CLI and the runner:
 *   captureActive() — snapshot the LIVE blob into the active account's vault
 *                     entry (protects against a rotated refresh token).
 *   applyAccount()  — make a stored account the live/active one.
 */

const creds = require('./creds');
const vault = require('./vault');
const { nowMs, log } = require('./util');

/**
 * Capture the currently-live credential blob + identity into the vault entry
 * for `v.activeId`. No-op (with a warning) if there is no known active account.
 * Returns true if something was captured.
 */
function captureActive(v, { silent = false } = {}) {
  const active = vault.activeAccount(v);
  if (!active) {
    if (!silent) log('captureActive: no active account in vault; skipping.');
    return false;
  }
  let blob;
  try {
    blob = creds.readActive();
  } catch (e) {
    log(`captureActive: could not read live creds: ${e.message}`);
    return false;
  }
  creds.parseAndValidate(blob); // sanity-check shape before storing
  active.credentials = blob;
  active.identity = creds.readIdentity() || active.identity;
  active.lastCapturedAt = nowMs();
  vault.save(v);
  return true;
}

/**
 * Like captureActive, but for callers that can await: after snapshotting the
 * live blob it refreshes the active account's identity from the live profile
 * endpoint (falling back to the identity file). Only overwrites the stored
 * identity when buildIdentity returns something; otherwise leaves it as-is.
 * Returns true if a blob was captured.
 */
async function captureActiveWithIdentity(v, { silent = false } = {}) {
  const active = vault.activeAccount(v);
  if (!active) {
    if (!silent) log('captureActiveWithIdentity: no active account in vault; skipping.');
    return false;
  }
  let blob;
  try {
    blob = creds.readActive();
  } catch (e) {
    log(`captureActiveWithIdentity: could not read live creds: ${e.message}`);
    return false;
  }
  creds.parseAndValidate(blob);
  active.credentials = blob;
  const identity = await creds.buildIdentity(blob);
  if (identity) active.identity = identity;
  active.lastCapturedAt = nowMs();
  vault.save(v);
  return true;
}

/**
 * Switch the live login to stored account `id`.
 * Steps (per brief §3.3):
 *   1. capture the outgoing account's freshest blob first,
 *   2. write account id's stored blob into the live store (verified read-back),
 *   3. update ~/.claude.json identity to match,
 *   4. mark it active.
 */
function applyAccount(v, id) {
  const target = vault.getAccount(v, id);
  if (!target) throw new Error(`No such account: "${id}"`);
  if (!target.credentials) {
    throw new Error(`Account "${id}" has no stored credentials. Run \`claude-switch add ${id}\` while logged in as it.`);
  }
  creds.parseAndValidate(target.credentials);

  // 1. Protect the outgoing account's (possibly rotated) refresh token.
  if (v.activeId && v.activeId !== id) captureActive(v, { silent: true });

  // 2. Install target creds live (writeActive verifies the read-back).
  creds.writeActive(target.credentials);

  // 3. Make the displayed identity match the live token.
  if (target.identity) creds.writeIdentity(target.identity);

  // 4. Record the switch.
  v.activeId = id;
  target.lastActivatedAt = nowMs();
  vault.save(v);

  log(`Switched active account -> "${id}" (${creds.identityLabel(target.identity)}).`);
  return target;
}

module.exports = { captureActive, captureActiveWithIdentity, applyAccount };
