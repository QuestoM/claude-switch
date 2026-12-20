'use strict';

/**
 * The credential reconciler.
 *
 * Many Claude Code sessions can share one macOS keychain item. When accounts
 * are switched mid-flight, a stale session can write an older token generation
 * back over a fresh login, which shows up as a persistent "Not logged in" loop.
 *
 * The reconciler watches the live keychain against the vault's active account
 * and keeps them honest:
 *   - a token that only rotated (same account) is adopted,
 *   - a manual switch to another known account is followed,
 *   - a brand new login is optionally auto-added,
 *   - a dead live token with a still-good stored one is restored,
 *   - anything it cannot resolve (offline, both dead) is left untouched.
 *
 * It never blocks or refuses swaps just because other sessions are alive, and
 * it never logs token values (booleans and lengths only).
 */

const cfg = require('./config');
const vault = require('./vault');
const creds = require('./creds');
const { log, nowMs } = require('./util');

const PROFILE_CACHE_CAP = 16;

/** Turn an email into a short, filesystem/label-safe account id. */
function profileLabel(profile) {
  const email = profile && profile.emailAddress;
  const local = email && email.includes('@') ? email.split('@')[0] : email || 'account';
  const slug = String(local)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug || 'account';
}

/** Return `base`, or `base-2`, `base-3`, ... — the first id not already taken. */
function uniqueLabel(v, base) {
  if (!vault.getAccount(v, base)) return base;
  for (let i = 2; ; i++) {
    const candidate = `${base}-${i}`;
    if (!vault.getAccount(v, candidate)) return candidate;
  }
}

function accessTokenOf(blobString) {
  try {
    const oauth = JSON.parse(blobString)[cfg.OAUTH_KEY] || {};
    return {
      accessToken: oauth.accessToken || null,
      refreshToken: oauth.refreshToken || null,
      expiresAt: typeof oauth.expiresAt === 'number' ? oauth.expiresAt : null,
    };
  } catch (_) {
    return { accessToken: null, refreshToken: null, expiresAt: null };
  }
}

// A same-account blob whose access token expires this much earlier than the
// stored one is treated as an older token generation, not a fresh rotation.
const GENERATION_SLACK_MS = 60000;

/**
 * Pure decision helper (exported for tests). Given the resolved signals, name
 * the action tick() would take. Kept free of I/O so it can be exercised in
 * isolation.
 *
 *   liveEqualsStored          — the live blob string equals the stored one
 *   liveProfile               — fetchProfile result for the live token
 *                               (ok object | invalid object | null=unknown)
 *   storedProfile             — fetchProfile result for the stored token
 *   liveMatchesVaultAccountId — 'active' | 'other' | null (which vault account
 *                               the live profile's accountUuid matches)
 *   autoAdopt                 — whether a foreign login should be auto-added
 */
function decide({ liveEqualsStored, liveProfile, storedProfile, liveMatchesVaultAccountId, autoAdopt }) {
  if (liveEqualsStored) return 'none';
  if (!liveProfile) return 'skip-unknown';
  if (liveProfile.invalid) {
    if (storedProfile && storedProfile.ok) return 'restored';
    if (!storedProfile) return 'restored'; // stored plausible but unverifiable (offline)
    return 'both-invalid';
  }
  if (liveMatchesVaultAccountId === 'active') return 'adopted-rotation';
  if (liveMatchesVaultAccountId === 'other') return 'followed-manual-switch';
  return autoAdopt ? 'auto-added' : 'skip-foreign';
}

/**
 * Build a reconciler. `getActiveIntent` (optional) lets the caller signal that
 * a swap is in progress so the reconciler defers instead of fighting it; it may
 * return `{ swapping: true }` (or a falsy value when idle).
 */
function createReconciler({ getActiveIntent } = {}) {
  let lastTickAt = 0;
  // token -> { at, result }; caps out at PROFILE_CACHE_CAP entries so a churn
  // of tokens cannot grow it without bound.
  const profileCache = new Map();

  async function getProfile(token, now, minIntervalMs) {
    if (!token) return creds.fetchProfile(token); // resolves to null quickly
    const hit = profileCache.get(token);
    if (hit && now - hit.at < minIntervalMs) return hit.result;
    const result = await creds.fetchProfile(token);
    profileCache.set(token, { at: now, result });
    if (profileCache.size > PROFILE_CACHE_CAP) {
      const oldest = profileCache.keys().next().value;
      profileCache.delete(oldest);
    }
    return result;
  }

  async function tick(now = nowMs()) {
    const c = cfg.config();
    if (now - lastTickAt < c.reconcileIntervalMs) return { action: 'throttled' };
    lastTickAt = now;

    if (typeof getActiveIntent === 'function') {
      let intent = null;
      try {
        intent = getActiveIntent();
      } catch (_) {}
      if (intent && intent.swapping) return { action: 'skip-swapping' };
    }

    let liveBlob;
    try {
      liveBlob = creds.readActive();
    } catch (e) {
      log(`reconcile: could not read the live credentials: ${e.message}`);
      return { action: 'skip-read-failed' };
    }

    const v = vault.load();
    const active = vault.activeAccount(v);
    if (!active) return { action: 'skip-no-active' };

    if (active.credentials && liveBlob === active.credentials) return { action: 'none' };

    const liveTok = accessTokenOf(liveBlob);
    const liveProfile = await getProfile(liveTok.accessToken, now, c.profileCheckMinIntervalMs);

    // Offline / unknown: never write anything on a guess.
    if (!liveProfile) return { action: 'skip-unknown' };

    if (liveProfile.invalid) {
      // The live keychain holds a dead token. Only restore if the stored blob
      // is still plausible (verified good, or has a refresh token we could not
      // verify because we are offline).
      const storedTok = accessTokenOf(active.credentials || '');
      const storedProfile = await getProfile(storedTok.accessToken, now, c.profileCheckMinIntervalMs);
      const storedPlausible =
        (storedProfile && storedProfile.ok) || (storedProfile == null && !!storedTok.refreshToken);
      if (storedPlausible) {
        try {
          creds.writeActive(active.credentials);
          log(`reconcile: live token was rejected; restored the stored login for "${active.id}".`);
          return { action: 'restored' };
        } catch (e) {
          log(`reconcile: restore write failed: ${e.message}`);
          return { action: 'both-invalid' };
        }
      }
      log('reconcile: both the live and stored active credentials are invalid; leaving them untouched.');
      return { action: 'both-invalid' };
    }

    // Live token is valid. Figure out whose it is.
    const liveUuid = liveProfile.accountUuid;

    if (liveUuid && active.identity && active.identity.accountUuid === liveUuid) {
      // Same account. Decide by token generation: a stale session can write an
      // older (still valid) blob over a fresh login, and adopting that would
      // keep a consumed refresh token. The access token's expiry timestamp
      // orders generations, newer logins expire later.
      const liveExp = liveTok.expiresAt;
      const storedExp = accessTokenOf(active.credentials || '').expiresAt;
      if (liveExp != null && storedExp != null && liveExp + GENERATION_SLACK_MS < storedExp) {
        try {
          creds.writeActive(active.credentials);
          log(
            `reconcile: an older same-account token was written over a newer login; restored the newer one for "${active.id}".`
          );
          return { action: 'restored-newer' };
        } catch (e) {
          log(`reconcile: restore of the newer token failed: ${e.message}`);
          return { action: 'skip-restore-failed' };
        }
      }
      // Newer (or same-age) token: a legitimate rotation by another session.
      active.credentials = liveBlob;
      active.lastCapturedAt = now;
      vault.clearInvalid(active);
      vault.save(v);
      log(`reconcile: adopted a token rotation for the active account "${active.id}".`);
      return { action: 'adopted-rotation' };
    }

    const other = v.accounts.find(
      (a) =>
        a.id !== active.id &&
        a.identity &&
        a.identity.accountUuid &&
        liveUuid &&
        a.identity.accountUuid === liveUuid
    );
    if (other) {
      // The user manually switched to another registered account. A fresh
      // login also clears any "dead credentials" mark on it.
      v.activeId = other.id;
      other.credentials = liveBlob;
      other.lastCapturedAt = now;
      other.lastActivatedAt = now;
      vault.clearInvalid(other);
      vault.save(v);
      log(`reconcile: followed a manual switch to account "${other.id}".`);
      return { action: 'followed-manual-switch' };
    }

    // A valid login the vault has never seen.
    if (!c.autoAdoptNewLogins) {
      log('reconcile: a foreign login is live but auto-adopt is off; leaving the vault unchanged.');
      return { action: 'skip-foreign' };
    }
    const label = uniqueLabel(v, profileLabel(liveProfile));
    vault.upsertAccount(v, label, {
      credentials: liveBlob,
      identity: {
        emailAddress: liveProfile.emailAddress,
        accountUuid: liveProfile.accountUuid,
        organizationName: liveProfile.organizationName,
        source: 'token',
      },
      lastCapturedAt: now,
      lastActivatedAt: now,
      exhaustedUntil: null,
    });
    v.activeId = label;
    vault.save(v);
    log(`reconcile: auto-added a new login as account "${label}".`);
    return { action: 'auto-added' };
  }

  return { tick };
}

module.exports = { createReconciler, decide, profileLabel, uniqueLabel, GENERATION_SLACK_MS };
