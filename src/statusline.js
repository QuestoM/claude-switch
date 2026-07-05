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

const path = require('path');
const cfg = require('./config');
const {
  writeJsonLocked,
  updateJsonPreserving,
  readJsonOrNull,
  ensureSwitchHome,
  run,
  nowMs,
} = require('./util');
const vault = require('./vault');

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

    // 1. Persist rate-limit state for the runner.
    try {
      const rl = (parsed && parsed.rate_limits) || {};
      ensureSwitchHome();
      writeJsonLocked(cfg.rateFile, {
        ts: nowMs(),
        session_id: parsed && (parsed.session_id || parsed.sessionId),
        five_hour: rl.five_hour || null,
        seven_day: rl.seven_day || null,
      });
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
