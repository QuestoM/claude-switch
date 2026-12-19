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
function parseOut(stdout) {
  const text = String(stdout || '').trim();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch (_) {
    // The feed prints one object; take the last line if logs leaked in.
    const last = text.split('\n').filter(Boolean).pop();
    try {
      return JSON.parse(last);
    } catch (_) {
      return null;
    }
  }
}

/**
 * The feed in its own process group with pipes we own: on timeout the whole
 * group is killed and the call resolves at once, even when a grandchild still
 * holds the pipe (execFile would wait for the pipe to close). execFile-shaped.
 */
// Process groups started with killGroup that are still running; a CLI that is
// about to exit kills them (killLiveGroups) so nothing outlives the tick.
const liveGroups = new Set();
function killLiveGroups(sig = 'SIGKILL') {
  let n = 0;
  for (const pid of liveGroups) {
    try {
      process.kill(-pid, sig);
      n++;
    } catch (_) {
      /* gone */
    }
  }
  liveGroups.clear();
  return n;
}

function spawnGroup(bin, argv, opts, cb) {
  let out = '';
  let err = '';
  let done = false;
  const child = childProcess.spawn(bin, argv, { cwd: opts.cwd, env: opts.env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  if (child.pid) liveGroups.add(child.pid);
  child.on('exit', () => liveGroups.delete(child.pid));
  const finish = (e) => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    try {
      child.stdout.destroy();
      child.stderr.destroy();
    } catch (_) {
      /* closed */
    }
    child.unref();
    cb(e, out, err);
  };
  const kill = (sig) => {
    try {
      process.kill(-child.pid, sig);
    } catch (_) {
      /* gone */
    }
  };
  const timer = setTimeout(() => {
    kill('SIGTERM');
    setTimeout(() => kill('SIGKILL'), 3000).unref();
    const e = new Error('timed out');
    e.killed = true;
    finish(e);
  }, opts.timeout);
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (x) => (out += x));
  child.stderr.on('data', (x) => (err += x));
  child.on('error', (e) => finish(e));
  child.on('exit', (code) => {
    // let the pipes drain briefly; a grandchild holding them cannot keep us waiting
    setTimeout(() => {
      if (code === 0) return finish(null);
      const e = new Error(`exit ${code}`);
      e.code = code;
      finish(e);
    }, 50).unref();
  });
}

/**
 * Run one feed command. Resolves the parsed JSON object (times in ms), or
 * {ok:false, error}. Never rejects. No shell; argv only. Bounded: it resolves
 * no later than timeoutMs + 2 s whatever the child does. killGroup: the feed
 * runs in its own process group, killed as a whole on timeout (the policy's probe).
 */
function call(cmd, args = [], { timeoutMs = 15000, deps, env = null, killGroup = false } = {}) {
  const d = (deps && deps.dir !== undefined ? deps.dir : null) || dir();
  const injected = deps && deps.execFile;
  const execFile = injected || (killGroup ? spawnGroup : childProcess.execFile);
  return new Promise((resolve) => {
    if (!d) return resolve({ ok: false, error: 'COFOUNDER dir not found' });
    if (!injected && !available()) return resolve({ ok: false, error: 'ops/switch_panel.py not found' });
    const argv = ['-m', 'ops.switch_panel', String(cmd)].concat((args || []).map(String));
    let settled = false;
    let child = null;
    const settle = (v) => {
      if (settled) return;
      settled = true;
      clearTimeout(hard);
      resolve(v);
    };
    // execFile reports only once the pipes close; a grandchild holding them
    // must not hold this call (or the process) for minutes.
    const hard = setTimeout(() => {
      try {
        if (child && child.kill) child.kill('SIGKILL');
      } catch (_) {
        /* gone */
      }
      settle({ ok: false, error: `timed out after ${timeoutMs} ms (no exit)` });
    }, timeoutMs + 2000);
    try {
      child = execFile(
        (deps && deps.python) || python(),
        argv,
        { cwd: d, timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, encoding: 'utf8', env: Object.assign({}, env || process.env) },
        (err, stdout, stderr) => {
          const parsed = parseOut(stdout);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return settle(toMillis(parsed));
          let why;
          if (err && err.killed) why = `timed out after ${timeoutMs} ms`;
          else if (err) why = `exit ${err.code != null ? err.code : '?'}: ${String(stderr || err.message || '').trim().split('\n').pop() || 'no output'}`;
          else why = 'feed printed no JSON object';
          settle({ ok: false, error: why.slice(0, 300) });
        }
      );
      if (child && child.stdin && !killGroup) child.stdin.end();
    } catch (e) {
      settle({ ok: false, error: String((e && e.message) || e).slice(0, 300) });
    }
  });
}

module.exports = { available, dir, call, toMillis, python, TIME_KEYS, liveGroups, killLiveGroups };
