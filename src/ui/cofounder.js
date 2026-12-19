'use strict';

/**
 * Optional feed from COFOUNDER: `python3 -m ops.switch_panel <cmd> ...`.
 *
 * COFOUNDER already measures its logins (shared, quds2, quds1, netanel2)
 * through the usage endpoint and keeps the readings in its own store; the
 * panel reads that instead of measuring a second time. The feed is optional:
 * when the directory or ops/switch_panel.py is missing, `available()` is false
 * and every caller falls back to the native path.
 *
 * The feed speaks epoch seconds; this module converts every time field to
 * epoch milliseconds (field names are kept as the feed spells them).
 */

const fs = require('fs');
const path = require('path');
const childProcess = require('child_process');
const cfg = require('../config');

const DEFAULT_DIR = '/Users/home/Code/COFOUNDER';

// Keys whose numeric value is an epoch instant in seconds.
const TIME_KEYS = new Set([
  'generated_at',
  'measured_at',
  'token_expires_at',
  'login_expires_at',
  'resets_at',
  'reset_at',
  'last_ts',
  'from',
  'to',
  'confirmed_at',
  'window_started_at',
  'windows_measured_at',
  'at',
]);

function userConfig() {
  try {
    return cfg.config() || {};
  } catch (_) {
    return {};
  }
}

/** Absolute COFOUNDER dir, or null when none is configured or present. */
function dir() {
  const c = userConfig();
  const fromCfg = typeof c.cofounderDir === 'string' && c.cofounderDir.trim() ? c.cofounderDir.trim() : null;
  const fromEnv = process.env.COFOUNDER_DIR && process.env.COFOUNDER_DIR.trim() ? process.env.COFOUNDER_DIR.trim() : null;
  const chosen = fromCfg || fromEnv;
  if (chosen) return path.resolve(chosen);
  try {
    if (fs.statSync(DEFAULT_DIR).isDirectory()) return DEFAULT_DIR;
  } catch (_) {
    /* absent */
  }
  return null;
}

/** True when the dir exists and holds ops/switch_panel.py. */
function available() {
  const d = dir();
  if (!d) return false;
  try {
    return fs.statSync(path.join(d, 'ops', 'switch_panel.py')).isFile();
  } catch (_) {
    return false;
  }
}

let pythonPath = null;
/** `/usr/bin/env python3` resolved once to an absolute path. */
function python() {
  if (pythonPath) return pythonPath;
  const seen = new Set();
  const dirs = String(process.env.PATH || '')
    .split(path.delimiter)
    .concat(['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin']);
  for (const d of dirs) {
    if (!d || seen.has(d)) continue;
    seen.add(d);
    const p = path.join(d, 'python3');
    try {
      fs.accessSync(p, fs.constants.X_OK);
      pythonPath = p;
      return p;
    } catch (_) {
      /* next */
    }
  }
  pythonPath = '/usr/bin/python3';
  return pythonPath;
}

/** Deep copy with every known seconds field turned into milliseconds. */
function toMillis(x) {
  if (Array.isArray(x)) return x.map(toMillis);
  if (!x || typeof x !== 'object') return x;
  const out = {};
  for (const [k, v] of Object.entries(x)) {
    if (TIME_KEYS.has(k) && typeof v === 'number' && Number.isFinite(v)) {
      out[k] = v === 0 ? 0 : Math.round(v * 1000);
    } else if (k === 'slip_s' && typeof v === 'number') {
      out[k] = v;
      out.slip_ms = Math.round(v * 1000);
    } else {
      out[k] = toMillis(v);
    }
  }
  return out;
}

/**
 * Run one feed command. Resolves the parsed JSON object (times in ms), or
 * {ok:false, error}. Never rejects. No shell; argv only.
 */
function call(cmd, args = [], { timeoutMs = 15000, deps, env = null } = {}) {
  const d = (deps && deps.dir !== undefined ? deps.dir : null) || dir();
  const execFile = (deps && deps.execFile) || childProcess.execFile;
  return new Promise((resolve) => {
    if (!d) return resolve({ ok: false, error: 'COFOUNDER dir not found' });
    if (!(deps && deps.execFile) && !available()) return resolve({ ok: false, error: 'ops/switch_panel.py not found' });
    const argv = ['-m', 'ops.switch_panel', String(cmd)].concat((args || []).map(String));
    try {
      execFile(
        (deps && deps.python) || python(),
        argv,
        { cwd: d, timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, encoding: 'utf8', env: Object.assign({}, env || process.env) },
        (err, stdout, stderr) => {
          const text = String(stdout || '').trim();
          let parsed = null;
          if (text) {
            try {
              parsed = JSON.parse(text);
            } catch (_) {
              // The feed prints one object; take the last line if logs leaked in.
              const last = text.split('\n').filter(Boolean).pop();
              try {
                parsed = JSON.parse(last);
              } catch (_) {
                parsed = null;
              }
            }
          }
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return resolve(toMillis(parsed));
          let why;
          if (err && err.killed) why = `timed out after ${timeoutMs} ms`;
          else if (err) why = `exit ${err.code != null ? err.code : '?'}: ${String(stderr || err.message || '').trim().split('\n').pop() || 'no output'}`;
          else why = 'feed printed no JSON object';
          resolve({ ok: false, error: why.slice(0, 300) });
        }
      );
    } catch (e) {
      resolve({ ok: false, error: String((e && e.message) || e).slice(0, 300) });
    }
  });
}

module.exports = { available, dir, call, toMillis, python, TIME_KEYS };
