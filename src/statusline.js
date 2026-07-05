'use strict';

/**
 * statusLine relay + installer.
 *
 * Claude Code invokes a configured `statusLine` command once per render and
 * feeds it a JSON object on stdin that includes `rate_limits.five_hour` with
 * `used_percentage` and `resets_at`. We relay that: write the rate-limit state
 * to ~/.claude-switch/ratelimit.json (which the runner watches), then either
 * chain to the user's previous statusLine command or print a minimal default
 * line so the user still sees a status bar.
 *
 * Install/uninstall patch ~/.claude/settings.json reversibly (the previous
 * value is backed up in the vault and restored on `run` exit / uninstall).
 */

const fs = require('fs');
const path = require('path');
const cfg = require('./config');
const {
  writeJsonLocked,
  updateJsonPreserving,
  readJsonOrNull,
  ensureSwitchHome,
  ensureDir,
  run,
  nowMs,
} = require('./util');
const vault = require('./vault');

const PRUNE_MIN_INTERVAL_MS = 60 * 1000; // prune at most once a minute
const SAMPLE_MAX_AGE_MS = 10 * 60 * 1000; // delete samples older than 10 minutes

const BIN = path.resolve(__dirname, '..', 'bin', 'claude-switch.js');

function relayCommand() {
  // Absolute node + script path so it works no matter the cwd/PATH.
  return `${JSON.stringify(process.execPath)} ${JSON.stringify(BIN)} statusline`;
}

function isOurs(sl) {
  return !!(sl && typeof sl.command === 'string' && sl.command.includes('claude-switch.js'));
}

/** Install our relay into settings.json, backing up any prior statusLine. */
function install() {
  const v = vault.load();
  const settings = readJsonOrNull(cfg.settingsFile) || {};
  const prior = settings.statusLine || null;

  if (!isOurs(prior)) {
    // Save whatever was there (including null) so we can restore exactly.
    v.installedStatusLine = { backup: prior === undefined ? null : prior };
    vault.save(v);
  }

  updateJsonPreserving(
    cfg.settingsFile,
    (obj) => {
      obj.statusLine = { type: 'command', command: relayCommand(), padding: 0 };
      return obj;
    },
    { createIfMissing: true }
  );
  return true;
}

/** Restore the user's prior statusLine (or remove ours). Idempotent. */
function uninstall() {
  const v = vault.load();
  const backup = v.installedStatusLine ? v.installedStatusLine.backup : undefined;
  updateJsonPreserving(
    cfg.settingsFile,
    (obj) => {
      if (backup && !isOurs(backup)) obj.statusLine = backup;
      else delete obj.statusLine;
      return obj;
    },
    { createIfMissing: true }
  );
  if (v.installedStatusLine) {
    delete v.installedStatusLine;
    vault.save(v);
  }
  return true;
}

function status() {
  const settings = readJsonOrNull(cfg.settingsFile) || {};
  return { installed: isOurs(settings.statusLine), current: settings.statusLine || null };
}

/**
 * The relay itself. Reads all of stdin, writes rate state, chains/print.
 * MUST NOT throw — a crashing statusLine command clutters the TUI.
 */
function runRelay() {
  let input = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (d) => (input += d));
  process.stdin.on('end', () => {
    let parsed = null;
    try {
      parsed = JSON.parse(input);
    } catch (_) {
      /* ignore malformed input */
    }

    // 1. Persist this session's rate-limit state for the runner. Each session
    //    writes its own file so concurrent sessions never clobber each other.
    try {
      const rl = (parsed && parsed.rate_limits) || {};
      const sessionId = parsed && (parsed.session_id || parsed.sessionId);
      ensureSwitchHome();
      ensureDir(cfg.rateDir, 0o700);
      const name = sessionId ? String(sessionId) : `pid-${process.ppid}`;
      const safeName = name.replace(/[^A-Za-z0-9._-]/g, '_');
      writeJsonLocked(path.join(cfg.rateDir, `${safeName}.json`), {
        ts: nowMs(),
        session_id: sessionId || null,
        ppid: process.ppid,
        five_hour: rl.five_hour || null,
        seven_day: rl.seven_day || null,
      });
      pruneSamples();
    } catch (_) {
      /* never block the status line on our bookkeeping */
    }

    // 2. Chain to the user's prior statusLine, or print a default.
    try {
      const v = vault.load();
      const backup = v.installedStatusLine && v.installedStatusLine.backup;
      if (backup && typeof backup.command === 'string' && backup.command) {
        const r = run(process.env.SHELL || '/bin/sh', ['-c', backup.command], input);
        process.stdout.write(r.stdout || defaultLine(parsed));
        return;
      }
    } catch (_) {
      /* fall through to default */
    }
    process.stdout.write(defaultLine(parsed));
  });
}

/**
 * Delete stale per-session samples. Rate-limited to once per minute via the
 * mtime of a marker file so we do not stat the whole directory on every render.
 * Swallows all errors — pruning must never disturb the status line.
 */
function pruneSamples() {
  try {
    const marker = path.join(cfg.rateDir, '.last-prune');
    try {
      const st = fs.statSync(marker);
      if (nowMs() - st.mtimeMs < PRUNE_MIN_INTERVAL_MS) return;
    } catch (_) {
      /* no marker yet — proceed to prune */
    }
    try {
      fs.writeFileSync(marker, '', { mode: 0o600 });
    } catch (_) {}
    const cutoff = nowMs() - SAMPLE_MAX_AGE_MS;
    let names = [];
    try {
      names = fs.readdirSync(cfg.rateDir);
    } catch (_) {
      return;
    }
    for (const n of names) {
      if (!n.endsWith('.json')) continue;
      const p = path.join(cfg.rateDir, n);
      try {
        if (fs.statSync(p).mtimeMs < cutoff) fs.unlinkSync(p);
      } catch (_) {}
    }
  } catch (_) {
    /* pruning is best-effort */
  }
}

/** Minimal status line when the user had none: model + 5h usage. */
function defaultLine(parsed) {
  try {
    const model =
      (parsed && parsed.model && (parsed.model.display_name || parsed.model.id)) || 'claude';
    const fh = parsed && parsed.rate_limits && parsed.rate_limits.five_hour;
    const pct =
      fh && typeof fh.used_percentage === 'number' ? ` · 5h ${Math.round(fh.used_percentage)}%` : '';
    return `⏻ ${model}${pct}`;
  } catch (_) {
    return 'claude-switch';
  }
}

module.exports = { install, uninstall, status, runRelay, relayCommand, isOurs };
