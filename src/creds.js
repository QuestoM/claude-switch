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

module.exports = {
  readActive,
  writeActive,
  parseAndValidate,
  readIdentity,
  writeIdentity,
  identityLabel,
};
