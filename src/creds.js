'use strict';

/**
 * Read/write the ACTIVE credential store that Claude Code itself reads.
 *
 *   macOS         → login Keychain generic-password item
 *   Windows/Linux → <configDir>/.credentials.json (owner-only)
 *
 * We snapshot and restore the ENTIRE blob verbatim (string in = string out),
 * so whatever Claude Code stores (claudeAiOauth, mcpOAuth, …) survives a swap.
 * Every write is verified by reading it back and comparing byte-for-byte.
 */

const fs = require('fs');
const cfg = require('./config');
const { run, writeFileLocked, updateJsonPreserving, readFileOrNull, log } = require('./util');

// --- macOS Keychain --------------------------------------------------------

function keychainRead() {
  // Secret comes back on stdout — NOT on argv. Safe.
  const r = run('security', [
    'find-generic-password',
    '-a', cfg.keychainAccount,
    '-w',
    '-s', cfg.KEYCHAIN_SERVICE,
  ]);
  if (r.status !== 0) {
    if (/could not be found/i.test(r.stderr)) {
      throw new Error(
        `No Claude Code credentials in the Keychain (service "${cfg.KEYCHAIN_SERVICE}", ` +
          `account "${cfg.keychainAccount}"). Log in with \`claude\` first.`
      );
    }
    throw new Error(`Keychain read failed: ${r.stderr.trim() || r.status}`);
  }
  return r.stdout.replace(/\n$/, '');
}

function keychainWrite(blob) {
  // NOTE: `security` provides no size-safe way to pass a multi-KB secret on
  // stdin (it uses an interactive getpass capped by the terminal line length).
  // So the write goes via argv. On a single-user machine the exposure window
  // is a few milliseconds; documented in the README caveats.
  const r = run('security', [
    'add-generic-password',
    '-U', // update if it already exists
    '-a', cfg.keychainAccount,
    '-s', cfg.KEYCHAIN_SERVICE,
    '-w', blob,
  ]);
  if (r.status !== 0) {
    if (/locked|interaction/i.test(r.stderr)) {
      throw new Error(
        `Keychain is locked. Run \`security unlock-keychain\` and retry. (${r.stderr.trim()})`
      );
    }
    throw new Error(`Keychain write failed: ${r.stderr.trim() || r.status}`);
  }
}

// --- Windows / Linux file --------------------------------------------------

function fileRead() {
  const raw = readFileOrNull(cfg.credentialsFile);
  if (raw == null) {
    throw new Error(
      `No credentials file at ${cfg.credentialsFile}. Log in with \`claude\` first.`
    );
  }
  return raw.replace(/\n$/, '');
}

function fileWrite(blob) {
  writeFileLocked(cfg.credentialsFile, blob.endsWith('\n') ? blob : blob + '\n');
}

// --- Public API ------------------------------------------------------------

/** Read the live active credential blob as a raw string. */
function readActive() {
  return cfg.isMac ? keychainRead() : fileRead();
}

/** Write `blob` as the live active credential, then verify the read-back. */
function writeActive(blob) {
  const expected = blob.replace(/\n$/, '');
  if (cfg.isMac) keychainWrite(expected);
  else fileWrite(expected);

  const got = readActive().replace(/\n$/, '');
  if (got !== expected) {
    throw new Error(
      'Credential write verification FAILED (read-back did not match). ' +
        'Aborting to avoid corrupting your login.'
    );
  }
}

/** Basic shape sanity-check on a blob string. Returns parsed object or throws. */
function parseAndValidate(blob) {
  let obj;
  try {
    obj = JSON.parse(blob);
  } catch (e) {
    throw new Error(`Credential blob is not valid JSON: ${e.message}`);
  }
  const oauth = obj[cfg.OAUTH_KEY];
  if (!oauth || typeof oauth !== 'object' || !oauth.refreshToken) {
    throw new Error(
      `Credential blob missing "${cfg.OAUTH_KEY}.refreshToken" — shape may have ` +
        `changed in this Claude Code version. Update src/config.js.`
    );
  }
  return obj;
}

// --- Identity (~/.claude.json → oauthAccount) ------------------------------

/** Read the current signed-in identity object (email / uuid), or null. */
function readIdentity() {
  const obj = require('./util').readJsonOrNull(cfg.identityFile);
  if (!obj) return null;
  return obj.oauthAccount || null;
}

/** Write `oauthAccount` into ~/.claude.json, preserving every other key. */
function writeIdentity(oauthAccount) {
  if (!oauthAccount) return;
  updateJsonPreserving(
    cfg.identityFile,
    (obj) => {
      obj.oauthAccount = oauthAccount;
      return obj;
    },
    { createIfMissing: true }
  );
}

/** Short human label for an identity (for display/logs — email only). */
function identityLabel(identity) {
  if (!identity) return '(unknown account)';
  return identity.emailAddress || identity.email || identity.accountUuid || '(unknown)';
}

// --- Live identity via the OAuth profile endpoint --------------------------

const PROFILE_URL = 'https://api.anthropic.com/api/oauth/profile';
const PROFILE_BETA = 'oauth-2025-04-20';

/**
 * Ask Anthropic who a given access token belongs to.
 *
 * Returns one of three shapes:
 *   { ok:true, status:200, emailAddress, accountUuid, organizationName, raw }
 *     when the token is live and the account resolved,
 *   { ok:false, status, invalid:true }
 *     when the token is rejected (401/403) — the token is dead,
 *   null
 *     when we could not tell (network error, timeout, non-JSON, other status).
 *
 * Never throws and never logs the token.
 */
async function fetchProfile(accessToken) {
  if (!accessToken || typeof accessToken !== 'string') return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  let res;
  try {
    res = await fetch(PROFILE_URL, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'anthropic-beta': PROFILE_BETA,
      },
      signal: controller.signal,
    });
  } catch (_) {
    clearTimeout(timer);
    return null; // network error or timeout (aborted) — unknown
  }
  // The timer stays armed through the body read, so a stalled body is aborted too.
  if (res.status !== 200) {
    clearTimeout(timer);
    try {
      if (res.body && typeof res.body.cancel === 'function') res.body.cancel().catch(() => {});
    } catch (_) {
      /* nothing to release */
    }
  }
  if (res.status === 401 || res.status === 403) {
    return { ok: false, status: res.status, invalid: true };
  }
  if (res.status !== 200) return null; // 5xx / rate-limited / unexpected — unknown

  let json;
  try {
    json = await res.json();
  } catch (_) {
    return null; // 200 but unparseable — treat as unknown
  } finally {
    clearTimeout(timer);
  }
  const account = (json && json.account) || {};
  const organization = (json && json.organization) || {};
  return {
    ok: true,
    status: 200,
    emailAddress: account.email_address || account.emailAddress || account.email || null,
    accountUuid: account.uuid || account.accountUuid || account.account_uuid || null,
    organizationName: organization.name || organization.organizationName || null,
    raw: json,
  };
}

/**
 * Resolve the identity behind a credential blob string.
 *
 * Prefers the live profile endpoint (source 'token'); if that is unknown or the
 * token is dead, falls back to whatever the identity file records (source
 * 'identity-file'). May return null when nothing is available.
 */
async function buildIdentity(blobString) {
  let accessToken = null;
  try {
    const obj = JSON.parse(blobString);
    const oauth = obj[cfg.OAUTH_KEY] || {};
    accessToken = oauth.accessToken || null;
  } catch (_) {
    /* fall through to the identity file */
  }

  if (accessToken) {
    const profile = await fetchProfile(accessToken);
    if (profile && profile.ok) {
      return {
        emailAddress: profile.emailAddress,
        accountUuid: profile.accountUuid,
        organizationName: profile.organizationName,
        source: 'token',
      };
    }
  }

  const fromFile = readIdentity();
  if (fromFile) return Object.assign({}, fromFile, { source: 'identity-file' });
  return null;
}

// --- Token refresh (the same OAuth client Claude Code uses) -----------------

/**
 * Non-secret facts about a blob's OAuth tokens: when the access token and the
 * refresh token expire (epoch ms, or null when the blob does not say). Never
 * returns a token value.
 */
function tokenMeta(blobString) {
  try {
    const oauth = JSON.parse(blobString)[cfg.OAUTH_KEY] || {};
    return {
      hasAccess: typeof oauth.accessToken === 'string' && oauth.accessToken.length > 0,
      hasRefresh: typeof oauth.refreshToken === 'string' && oauth.refreshToken.length > 0,
      expiresAt: typeof oauth.expiresAt === 'number' ? oauth.expiresAt : null,
      refreshTokenExpiresAt:
        typeof oauth.refreshTokenExpiresAt === 'number' ? oauth.refreshTokenExpiresAt : null,
    };
  } catch (_) {
    return { hasAccess: false, hasRefresh: false, expiresAt: null, refreshTokenExpiresAt: null };
  }
}

/**
 * Refresh a stored login through Claude Code's OAuth client. Returns one of:
 *   { ok:true, blob }                 a new blob string with the rotated tokens
 *                                     (every other key of the blob preserved),
 *   { ok:false, invalid:true, status } the refresh token is dead (400/401/403),
 *   null                              could not tell (network, 5xx, bad JSON).
 * `fetchImpl` and `now` are injectable for tests. Never logs a token.
 */
async function refreshBlob(blobString, { fetchImpl = fetch, now = Date.now() } = {}) {
  let obj;
  try {
    obj = JSON.parse(blobString);
  } catch (_) {
    return { ok: false, invalid: true, status: 0, reason: 'blob is not JSON' };
  }
  const oauth = obj[cfg.OAUTH_KEY] || {};
  if (!oauth.refreshToken) return { ok: false, invalid: true, status: 0, reason: 'no refresh token' };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);
  let res;
  try {
    res = await fetchImpl(cfg.OAUTH_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        grant_type: 'refresh_token',
        refresh_token: oauth.refreshToken,
        client_id: cfg.OAUTH_CLIENT_ID,
      }),
      signal: controller.signal,
    });
  } catch (_) {
    return null;
  } finally {
    clearTimeout(timer);
  }
  if (res.status === 400 || res.status === 401 || res.status === 403) {
    return { ok: false, invalid: true, status: res.status };
  }
  if (res.status !== 200) return null;
  let json;
  try {
    json = await res.json();
  } catch (_) {
    return null;
  }
  if (!json || typeof json.access_token !== 'string') return null;
  const next = Object.assign({}, oauth, {
    accessToken: json.access_token,
    refreshToken: typeof json.refresh_token === 'string' ? json.refresh_token : oauth.refreshToken,
    expiresAt: now + (typeof json.expires_in === 'number' ? json.expires_in : 3600) * 1000,
  });
  // The refresh token's own expiry: take the server's when it sends one. A
  // rotated refresh token without that field has an unknown expiry, so the
  // original login's instant must not be carried forward as if it were known
  // (health.plan treats a missing expiry as "try the server").
  if (typeof json.refresh_token_expires_in === 'number' && Number.isFinite(json.refresh_token_expires_in)) {
    next.refreshTokenExpiresAt = now + json.refresh_token_expires_in * 1000;
  } else if (typeof json.refresh_token === 'string' && json.refresh_token !== oauth.refreshToken) {
    delete next.refreshTokenExpiresAt;
  }
  if (typeof json.scope === 'string') next.scopes = json.scope.split(/\s+/).filter(Boolean);
  obj[cfg.OAUTH_KEY] = next;
  return { ok: true, blob: JSON.stringify(obj) };
}

module.exports = {
  readActive,
  writeActive,
  parseAndValidate,
  readIdentity,
  writeIdentity,
  identityLabel,
  fetchProfile,
  buildIdentity,
  tokenMeta,
  refreshBlob,
};
