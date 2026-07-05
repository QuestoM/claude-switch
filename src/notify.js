'use strict';

/**
 * Best-effort session notifier.
 *
 * Right after an account swap, live interactive `claude` sessions may be sitting
 * on a rate-limit error banner. This types a short English resume message into
 * each live session so it picks the work back up on the freshly-swapped account.
 *
 * Delivery is best-effort across three terminals, tried in order per session:
 *   tmux (send-keys), iTerm2 (write text), Terminal.app (do script).
 * Nothing here ever throws, and no token or secret value is ever read or typed.
 */

const { spawnSync } = require('child_process');

// Command fragments that mark a `claude` process we must NOT type into: the
// background helpers, one-shot prints, and our own relay invocations.
const EXCLUDE_MARKERS = ['--bg-', ' daemon ', '--print', ' -p ', '--resume-hook', 'statusline'];

/** Run an external command with a short timeout. Returns the spawnSync result. */
function sh(cmd, args, input) {
  return spawnSync(cmd, args, {
    input: input == null ? undefined : input,
    encoding: 'utf8',
    timeout: 5000,
    maxBuffer: 8 * 1024 * 1024,
  });
}

/** Blocking sleep without a busy loop (used between tmux keystroke and Enter). */
function sleepMs(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch (_) {
    /* SharedArrayBuffer unavailable: skip the pause */
  }
}

/** Escape a string for embedding inside an AppleScript double-quoted literal. */
function escapeAppleScript(s) {
  return String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

/** True if a process with this exact name is running (via pgrep -x). */
function isRunning(name) {
  const r = sh('pgrep', ['-x', name]);
  return !!r && !r.error && r.status === 0;
}

/**
 * Parse `ps -axo pid=,tty=,command=` output into the live interactive `claude`
 * sessions we should notify. Pure and side-effect free.
 *
 * Keeps a row only when: it has a real controlling tty (not '??'), the command's
 * argv0 basename is exactly `claude` (a path prefix is fine), the command does
 * not look like a background/one-shot/relay invocation, and the pid is neither
 * excluded nor our own process.
 */
function parseTargets(psOutput, { excludePids = [] } = {}) {
  const exclude = new Set((excludePids || []).map(Number));
  exclude.add(process.pid);
  const targets = [];
  for (const raw of String(psOutput).split(/\r?\n/)) {
    const line = raw.replace(/\s+$/, '');
    if (!line.trim()) continue;
    const m = line.match(/^\s*(\d+)\s+(\S+)\s+(.*)$/);
    if (!m) continue;
    const pid = Number(m[1]);
    const tty = m[2];
    const command = m[3];
    if (tty === '??') continue;
    if (exclude.has(pid)) continue;
    const argv0 = command.trim().split(/\s+/)[0] || '';
    const base = argv0.split('/').pop();
    if (base !== 'claude') continue;
    if (EXCLUDE_MARKERS.some((mk) => command.includes(mk))) continue;
    targets.push({ pid, tty, command });
  }
  return targets;
}

// --- Per-terminal delivery -------------------------------------------------

/** tmux: match the target tty to a pane, type the message, then press Enter. */
function attemptTmux(ttyDev, message) {
  const r = sh('tmux', ['list-panes', '-a', '-F', '#{pane_tty} #{pane_id}']);
  if (!r || r.error || r.status !== 0) return { method: 'tmux', ok: false };
  const match = String(r.stdout || '')
    .split(/\r?\n/)
    .find((ln) => ln.split(' ')[0] === ttyDev);
  if (!match) return { method: 'tmux', ok: false };
  const paneId = match.split(' ')[1];
  const s1 = sh('tmux', ['send-keys', '-t', paneId, '-l', message]);
  if (!s1 || s1.error || s1.status !== 0) return { method: 'tmux', ok: false, detail: 'send failed' };
  sleepMs(150);
  const s2 = sh('tmux', ['send-keys', '-t', paneId, 'Enter']);
  return { method: 'tmux', ok: !!s2 && !s2.error && s2.status === 0 };
}

/** iTerm2: find the session whose tty matches and write the message to it. */
function attemptIterm(ttyDev, message) {
  const msg = escapeAppleScript(message);
  const tty = escapeAppleScript(ttyDev);
  const script = [
    'set didSend to false',
    'tell application "iTerm2"',
    '  repeat with w in windows',
    '    repeat with t in tabs of w',
    '      repeat with s in sessions of t',
    '        if (tty of s) is "' + tty + '" then',
    '          tell s to write text "' + msg + '"',
    '          set didSend to true',
    '        end if',
    '      end repeat',
    '    end repeat',
    '  end repeat',
    'end tell',
    'if didSend then',
    '  return "sent"',
    'else',
    '  return "none"',
    'end if',
  ].join('\n');
  const r = sh('osascript', ['-e', script]);
  const ok = !!r && !r.error && r.status === 0 && /sent/.test(r.stdout || '');
  return { method: 'iterm2', ok };
}

/** Terminal.app: run the message as a command in the tab whose tty matches. */
function attemptTerminal(ttyDev, message) {
  const msg = escapeAppleScript(message);
  const tty = escapeAppleScript(ttyDev);
  const script = [
    'tell application "Terminal"',
    '  repeat with w in windows',
    '    repeat with t in tabs of w',
    '      if (tty of t) is "' + tty + '" then',
    '        do script "' + msg + '" in t',
    '      end if',
    '    end repeat',
    '  end repeat',
    'end tell',
  ].join('\n');
  const r = sh('osascript', ['-e', script]);
  const ok = !!r && !r.error && r.status === 0;
  return { method: 'terminal', ok, detail: 'best-effort' };
}

/**
 * Type `message` into every live interactive `claude` session on this machine.
 * Returns a report array of { pid, tty, method, ok, detail? } and never throws.
 */
function notifySessions(message, { excludePids = [] } = {}) {
  const report = [];
  try {
    const ps = sh('ps', ['-axo', 'pid=,tty=,command=']);
    const targets = parseTargets((ps && ps.stdout) || '', { excludePids });
    const iterm = isRunning('iTerm2');
    const terminal = isRunning('Terminal');
    const seen = new Set();
    for (const t of targets) {
      if (seen.has(t.tty)) continue;
      seen.add(t.tty);
      const ttyDev = '/dev/' + t.tty;

      let result = null;
      const tmuxRes = attemptTmux(ttyDev, message);
      if (tmuxRes.ok) result = tmuxRes;
      if (!result && iterm) {
        const r = attemptIterm(ttyDev, message);
        if (r.ok) result = r;
      }
      if (!result && terminal) {
        const r = attemptTerminal(ttyDev, message);
        if (r.ok) result = r;
      }
      if (!result) result = { method: 'none', ok: false };

      report.push(Object.assign({ pid: t.pid, tty: t.tty }, result));
    }
  } catch (_) {
    /* notification is best-effort and must never break a swap */
  }
  return report;
}

module.exports = {
  notifySessions,
  parseTargets,
  escapeAppleScript,
};
