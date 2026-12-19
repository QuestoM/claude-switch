'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { switchHome, logFile } = require('./config');

const isWin = process.platform === 'win32';

// --- Directory / file helpers ----------------------------------------------

/** Ensure a directory exists with owner-only perms (0700 on POSIX). */
function ensureDir(dir, mode = 0o700) {
  fs.mkdirSync(dir, { recursive: true, mode });
  if (!isWin) {
    try {
      fs.chmodSync(dir, mode);
    } catch (_) {
      /* best-effort */
    }
  }
}

/** Ensure claude-switch's home dir exists (0700). */
function ensureSwitchHome() {
  ensureDir(switchHome, 0o700);
}

/**
 * Atomically write `data` to `file` with owner-only permissions (0600 on
 * POSIX; on Windows we rely on the parent dir ACL + %USERPROFILE% being
 * per-user). Writes to a temp file in the same dir, fsyncs, then renames.
 */
function writeFileLocked(file, data) {
  const dir = path.dirname(file);
  ensureDir(dir, 0o700);
  const tmp = path.join(dir, `.${path.basename(file)}.tmp-${process.pid}`);
  const fd = fs.openSync(tmp, 'w', 0o600);
  try {
    fs.writeFileSync(fd, data);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  if (!isWin) {
    try {
      fs.chmodSync(tmp, 0o600);
    } catch (_) {
      /* best-effort */
    }
  }
  fs.renameSync(tmp, file);
}

function readFileOrNull(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
}

function readJsonOrNull(file) {
  const raw = readFileOrNull(file);
  if (raw == null) return null;
  return JSON.parse(raw);
}

function writeJsonLocked(file, obj) {
  writeFileLocked(file, JSON.stringify(obj, null, 2) + '\n');
}

/**
 * Read a JSON file, apply `mutator(obj)` (which may return a new object or
 * mutate in place), and write it back atomically — PRESERVING all other keys.
 * Used for ~/.claude.json and settings.json so we never clobber unrelated
 * config. Preserves the file's existing permission mode when possible.
 */
function updateJsonPreserving(file, mutator, { createIfMissing = false } = {}) {
  let obj = readJsonOrNull(file);
  if (obj == null) {
    if (!createIfMissing) throw new Error(`File not found: ${file}`);
    obj = {};
  }
  const next = mutator(obj) || obj;
  const data = JSON.stringify(next, null, 2) + '\n';
  // Preserve existing mode if the file already exists.
  let mode = 0o600;
  try {
    mode = fs.statSync(file).mode & 0o777;
  } catch (_) {
    /* new file → default 0600 */
  }
  const dir = path.dirname(file);
  const tmp = path.join(dir, `.${path.basename(file)}.tmp-${process.pid}`);
  fs.writeFileSync(tmp, data, { mode });
  if (!isWin) {
    try {
      fs.chmodSync(tmp, mode);
    } catch (_) {}
  }
  fs.renameSync(tmp, file);
  return next;
}

// --- ANSI / text -----------------------------------------------------------

// Strip ANSI escape sequences so text matchers see clean output.
// eslint-disable-next-line no-control-regex
const ANSI = new RegExp('[\\u001B\\u009B][[()#;?]*(?:[0-9]{1,4}(?:;[0-9]{0,4})*)?[0-9A-ORZcf-nqry=><]', 'g');
function stripAnsi(s) {
  return String(s).replace(ANSI, '');
}

// --- Logging (never logs secrets — callers pass non-secret descriptors) ----

function log(msg) {
  const line = `[${new Date().toISOString()}] ${msg}\n`;
  try {
    ensureSwitchHome();
    fs.appendFileSync(logFile, line, { mode: 0o600 });
  } catch (_) {
    /* logging must never crash the tool */
  }
}

// --- Subprocess helpers ----------------------------------------------------

/**
 * Run a command with an args array (NO shell — avoids injection/quoting).
 * Returns { status, stdout, stderr }. `input` (if given) is fed on stdin.
 *
 * SECURITY NOTE: args are visible in the process list (`ps`). Callers MUST NOT
 * pass secrets here EXCEPT where unavoidable and documented (macOS keychain
 * write — see creds.js). For reads, secrets come back on stdout, not argv.
 */
function run(cmd, args, input) {
  const res = spawnSync(cmd, args, {
    input: input == null ? undefined : input,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  });
  return {
    status: res.status,
    signal: res.signal,
    stdout: res.stdout || '',
    stderr: res.stderr || '',
    error: res.error,
  };
}

function nowMs() {
  return Date.now();
}

function fmtWhen(ms) {
  if (ms == null) return 'available';
  if (ms <= Date.now()) return 'available';
  const mins = Math.round((ms - Date.now()) / 60000);
  const d = new Date(ms);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `~${mins}m (at ${hh}:${mm})`;
}

// --- Stable node path --------------------------------------------------------

const STABLE_NODE_CANDIDATES = ['/opt/homebrew/bin/node', '/usr/local/bin/node', '/usr/bin/node'];

/**
 * A node path that survives a package-manager upgrade. process.execPath is the
 * resolved binary (e.g. /opt/homebrew/Cellar/node/26.13.0_2/bin/node), and that
 * directory disappears at the next `brew upgrade`. Returns the first stable
 * candidate that exists and resolves to the same file as execPath, else execPath.
 */
function stableNodePath(execPath = process.execPath, { candidates = STABLE_NODE_CANDIDATES, realpath = fs.realpathSync } = {}) {
  let target;
  try {
    target = realpath(execPath);
  } catch (_) {
    return execPath;
  }
  for (const c of candidates) {
    try {
      if (realpath(c) === target) return c;
    } catch (_) {
      /* missing candidate */
    }
  }
  return execPath;
}

module.exports = {
  isWin,
  stableNodePath,
  STABLE_NODE_CANDIDATES,
  ensureDir,
  ensureSwitchHome,
  writeFileLocked,
  readFileOrNull,
  readJsonOrNull,
  writeJsonLocked,
  updateJsonPreserving,
  stripAnsi,
  log,
  run,
  nowMs,
  fmtWhen,
  homedir: os.homedir(),
};
