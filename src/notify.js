'use strict';

/**
 * Best-effort session notifier.
 *
 * Right after an account swap, live interactive `claude` sessions may be sitting
 * on a rate-limit banner, or on an auth error from the old login. This types a
 * short English resume message into exactly those sessions so they pick the work
 * back up on the freshly-swapped account. It never types into a pane that is
 * working, that holds a draft in its input box, or that shows a clean prompt.
 *
 * Delivery backends, tried per session:
 *   herdr     — the terminal workspace manager: `herdr agent list` names every
 *               claude pane with its working/idle state, `herdr agent read`
 *               shows its screen, `herdr agent prompt` submits text. Panes run
 *               on herdr's own ptys, so the tty-based backends below can never
 *               reach them; this is the only path that works under herdr.
 *   tmux      — send-keys into the pane whose tty matches the process.
 *   iTerm2    — write text into the session whose tty matches.
 *   Terminal.app — do script in the tab whose tty matches (reports ok only
 *               when a tab actually matched).
 *
 * Remote Control: Claude Code drops RC in every session when the signed-in
 * account changes and shows "/rc failed". `reconnectRemoteControl()` sends
 * `/remote-control` (a slash command; no model turn) into idle herdr panes
 * that show the banner. Verified live: the footer flips back to "/rc".
 *
 * Nothing here ever throws, and no token or secret value is ever read or typed.
 */

const { spawnSync } = require('child_process');
const cfg = require('./config');
const busy = require('./busy');
const { log } = require('./util');

// Command fragments that mark a `claude` process we must NOT type into: the
// background helpers, one-shot prints, and our own relay invocations.
const EXCLUDE_MARKERS = ['--bg-', ' daemon ', '--print', ' -p ', '--resume-hook', 'statusline'];

const RC_COMMAND = '/remote-control';

/** Run an external command with a short timeout. Returns the spawnSync result. */
function sh(cmd, args, input, timeout = 5000) {
  try {
    return spawnSync(cmd, args, {
      input: input == null ? undefined : input,
      encoding: 'utf8',
      timeout,
      maxBuffer: 8 * 1024 * 1024,
    });
  } catch (e) {
    return { error: e, status: -1, stdout: '', stderr: '' };
  }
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
 * The resume message must be a real sentence. Returns the trimmed message, or
 * null when it is empty, shorter than `minLength`, or made only of
 * punctuation/whitespace (so a degraded "..." can never be typed anywhere).
 */
function sanitizeMessage(message, minLength = cfg.config().notifyMinMessageLength || 8) {
  const m = String(message == null ? '' : message).replace(/\s+/g, ' ').trim();
  if (m.length < minLength) return null;
  if (!/[A-Za-z0-9֐-׿]/.test(m)) return null; // needs at least one letter/digit
  return m;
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

// --- Screen classification (pure) --------------------------------------------

function compile(patterns) {
  return (patterns || []).map((p) => {
    try {
      return new RegExp(p, 'i');
    } catch (_) {
      return new RegExp(String(p).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    }
  });
}

/**
 * What a claude pane's visible screen says. Pure; exported for tests.
 *   limitBanner    a rate-limit notice (config.limitPatterns)
 *   authError      the session errored on the old login (config.authErrorPatterns)
 *                  Both are looked for only in the region AFTER the last
 *                  submitted prompt (the "❯ text" echo above the live box), so
 *                  an error that scrolled past hours ago never triggers a
 *                  resume turn in a pane that has long since moved on.
 *   rcState        'failed' | 'active' | 'reconnecting' | 'none', read from the
 *                  "/rc ..." marker Claude Code appends to the status line
 *                  (the LAST such line; older banner text in the scrollback
 *                  does not count, a repaired pane keeps the old banner visible)
 *   rcDisconnected rcState === 'failed'
 *   draft          the live input box holds unsent text
 *   spinner        Claude Code's activity line is on screen ("✻ Thinking… (12s · ↓ 1k tokens)",
 *                  "⏺ Running 2 shell commands…", "esc to interrupt"): the turn
 *                  is in progress whatever herdr's momentary status says
 *   promptVisible  a prompt box was found at all
 */
function classifyScreen(text, config = cfg.config()) {
  const t = String(text || '');
  const any = (patterns) => compile(patterns).some((re) => re.test(t));
  // The live input box is the LAST line starting with the prompt glyph; earlier
  // "❯ ..." lines are echoes of already-submitted prompts in the scrollback.
  const promptLines = t.split('\n').filter((l) => /^\s*❯/.test(l));
  const last = promptLines.length ? promptLines[promptLines.length - 1] : null;
  const draft = !!(last && last.replace(/^\s*❯/, '').trim().length > 0);
  const rcState = readRcState(t);
  const recent = recentRegion(t);
  const anyRecent = (patterns) => compile(patterns).some((re) => re.test(recent));
  return {
    limitBanner: anyRecent(config.limitPatterns),
    authError: anyRecent(config.authErrorPatterns),
    rcState,
    rcDisconnected: rcState === 'failed',
    draft,
    spinner: hasSpinner(t),
    promptVisible: !!last,
  };
}

/**
 * Is Claude Code's activity line on screen? While a turn runs the TUI shows a
 * glyph + gerund + ellipsis + elapsed time ("✻ Seasoning… (1m 23s · ↓ 1.8k tokens)"),
 * or "⏺ Running N shell commands…", or "esc to interrupt". A finished turn's
 * summary ("✻ Baked for 55m · done 1:23 PM") has no "(" after the ellipsis.
 */
function hasSpinner(text) {
  const t = String(text || '');
  if (/esc to interrupt/i.test(t)) return true;
  if (/^\s*[✻✽✶✳✢⏺·]\s+\S[^\n]*…\s*\(/m.test(t)) return true;
  if (/^\s*⏺\s+Running\b[^\n]*…\s*$/m.test(t)) return true;
  return false;
}

/**
 * The part of the screen that belongs to the LAST turn: everything after the
 * last prompt echo ("❯ text" lines above the live input box). With fewer than
 * two prompt lines visible the whole screen is used.
 */
function recentRegion(text) {
  const lines = String(text || '').split('\n');
  const idx = [];
  lines.forEach((l, i) => {
    if (/^\s*❯/.test(l)) idx.push(i);
  });
  if (idx.length < 2) return lines.join('\n');
  const from = idx[idx.length - 2];
  return lines.slice(from).join('\n');
}

/** The "/rc", "/rc failed", "/rc reconnecting" marker on the last line that carries one. */
function readRcState(text) {
  const lines = String(text || '').split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = lines[i].match(/\/rc(?:\s+(failed|reconnecting))?\s*$/);
    if (m) return m[1] || 'active';
  }
  return 'none';
}

/**
 * Decide what to do with one pane. Pure; exported for tests.
 *   { action: 'resume' | 'rc' | 'skip', reason }
 */
function planPane({ status, screen, turnOpen = false }, { wantResume = true, wantRc = true } = {}) {
  if (status === 'working') return { action: 'skip', reason: 'working' };
  if (status !== 'idle' && status !== 'done') return { action: 'skip', reason: `status ${status}` };
  if (screen.spinner) return { action: 'skip', reason: 'working (activity line on screen)' };
  if (turnOpen) return { action: 'skip', reason: 'working (open turn in transcript)' };
  if (screen.draft) return { action: 'skip', reason: 'draft in input box' };
  if (wantResume && (screen.limitBanner || screen.authError)) {
    return { action: 'resume', reason: screen.limitBanner ? 'rate-limit banner' : 'auth error' };
  }
  if (wantRc && screen.rcDisconnected) return { action: 'rc', reason: 'remote control disconnected' };
  return { action: 'skip', reason: 'clean idle pane' };
}

// --- herdr backend ------------------------------------------------------------

function herdrRead(pane, config) {
  const r = sh(config.herdrCommand || 'herdr', ['agent', 'read', pane, '--source', 'visible', '--lines', '80']);
  if (!r || r.error || r.status !== 0) return null;
  return r.stdout || '';
}

/** { status, seq } from `herdr agent get`, or null. */
function herdrGet(pane, config) {
  const r = sh(config.herdrCommand || 'herdr', ['agent', 'get', pane]);
  if (!r || r.error || r.status !== 0) return null;
  try {
    const a = JSON.parse(r.stdout).result.agent;
    return { status: a.agent_status || 'unknown', seq: a.state_change_seq };
  } catch (_) {
    return null;
  }
}

/**
 * herdr's status is read off the screen and can flip to "idle" for an
 * instant between two tool calls of one turn (seen live: /remote-control
 * landed in two working panes). So before typing anything, confirm the pane
 * is STILL idle with the same state sequence after a short pause, and that
 * the session's transcript does not show an open turn.
 */
function confirmIdle(pane, config, { pauseMs = 1500 } = {}) {
  const a = herdrGet(pane, config);
  if (!a || (a.status !== 'idle' && a.status !== 'done')) return { ok: false, reason: 'not idle on re-check' };
  sleepMs(pauseMs);
  const b = herdrGet(pane, config);
  if (!b || (b.status !== 'idle' && b.status !== 'done')) return { ok: false, reason: 'became busy' };
  if (a.seq !== b.seq) return { ok: false, reason: 'state changing' };
  const sid = paneSession(pane, config);
  if (sid) {
    const t = busy.transcriptState(sid);
    if (t.state === 'working') return { ok: false, reason: 'open turn in transcript' };
  }
  return { ok: true, reason: 'stable idle' };
}

/**
 * Session id behind a pane: the pane's foreground process group leader is the
 * `claude` pid, and the status line relay records that pid (ppid) in the
 * session's rate sample. Null when unknown.
 */
function paneSession(pane, config) {
  const r = sh(config.herdrCommand || 'herdr', ['pane', 'process-info', '--pane', pane]);
  if (!r || r.error || r.status !== 0) return null;
  let pid = null;
  try {
    pid = JSON.parse(r.stdout).result.process_info.foreground_process_group_id;
  } catch (_) {
    return null;
  }
  if (!pid) return null;
  for (const s of busy.liveSessions(cfg.rateDir, Date.now(), 10 * 60 * 1000)) {
    if (s.ppid === pid) return s.sessionId;
  }
  return null;
}

function herdrPrompt(pane, text, config) {
  // No --wait: a slash command produces no agent state change and would
  // report "stalled" even though it was delivered.
  const r = sh(config.herdrCommand || 'herdr', ['agent', 'prompt', pane, text], undefined, 8000);
  const ok = !!r && !r.error && r.status === 0 && !/"error"/.test(r.stdout || '');
  return { ok, detail: ok ? 'sent' : ((r && (r.stdout || r.stderr)) || '').trim().slice(0, 160) };
}

/**
 * Walk every claude pane under herdr and act per `planPane`. Returns
 * [{ method:'herdr', pane, name, action, reason, ok, detail }]. `dryRun`
 * plans without sending. `rcGate(pane)` (optional) can veto an RC resend
 * (the watcher uses it for per-pane backoff).
 */
function notifyHerdr(
  message,
  { config = cfg.config(), dryRun = false, wantResume = true, wantRc = true, rcGate, deps = {} } = {}
) {
  // Every side effect is injectable so the flow can be tested without herdr.
  const listAgents = deps.agents ? () => deps.agents : () => busy.herdrAgents(config);
  const read = deps.read || ((pane) => herdrRead(pane, config));
  const prompt = deps.prompt || ((pane, text) => herdrPrompt(pane, text, config));
  const confirm = deps.confirmIdle || ((pane) => confirmIdle(pane, config));
  const pause = deps.sleep || sleepMs;
  const verifyDelayMs = config.rcVerifyDelayMs == null ? 6000 : config.rcVerifyDelayMs;

  const agents = listAgents();
  if (!agents) return null; // herdr not available
  const report = [];
  for (const a of agents) {
    if (a.agent !== 'claude') continue;
    const text = read(a.pane);
    if (text == null) {
      report.push({ method: 'herdr', pane: a.pane, name: a.name, action: 'skip', reason: 'read failed', ok: false });
      continue;
    }
    const screen = classifyScreen(text, config);
    const plan = planPane({ status: a.status, screen }, { wantResume: wantResume && !!message, wantRc });
    if (plan.action === 'rc' && typeof rcGate === 'function' && !rcGate(a.pane)) {
      report.push({ method: 'herdr', pane: a.pane, name: a.name, action: 'skip', reason: 'rc backoff', ok: true });
      continue;
    }
    const row = { method: 'herdr', pane: a.pane, name: a.name, action: plan.action, reason: plan.reason, ok: true };
    if (plan.action !== 'skip' && !dryRun) {
      const idle = confirm(a.pane);
      if (!idle.ok) {
        report.push(Object.assign(row, { action: 'skip', reason: idle.reason }));
        continue;
      }
      const text2 = plan.action === 'rc' ? RC_COMMAND : message;
      const sent = prompt(a.pane, text2);
      row.ok = sent.ok;
      row.detail = sent.detail;
      if (plan.action === 'rc' && sent.ok && verifyDelayMs > 0) {
        // Did it work? A session whose Remote Control cannot be re-established
        // under this login (seen live) keeps showing "/rc failed"; report that
        // so the caller stops retrying instead of typing into it every minute.
        pause(verifyDelayMs);
        const after = readRcState(read(a.pane) || '');
        row.rcAfter = after;
        if (after === 'failed') {
          row.ok = false;
          row.detail = 'still failed after ' + RC_COMMAND;
        }
      }
    } else if (plan.action !== 'skip') {
      row.detail = 'dry run';
    }
    report.push(row);
  }
  return report;
}

/**
 * Re-establish Remote Control in idle herdr panes that show the disconnect
 * banner. Returns the herdr report (or null without herdr).
 */
function reconnectRemoteControl({ config = cfg.config(), dryRun = false, rcGate, deps } = {}) {
  if (!config.remoteControlReconnect) return [];
  return notifyHerdr(null, { config, dryRun, wantResume: false, wantRc: true, rcGate, deps });
}

// --- tty-based backends (tmux / iTerm2 / Terminal.app) -------------------------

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

/** Interpret Terminal.app's osascript result: ok only when a tab matched. Pure. */
function terminalResultOk(r) {
  return !!r && !r.error && r.status === 0 && /sent/.test(r.stdout || '');
}

/**
 * Terminal.app: run the message as a command in the tab whose tty matches.
 * Reports ok only when a tab actually matched: the old version returned ok on
 * any clean osascript exit, which is how "notified 11/11" was logged while
 * nothing had been typed (every claude ran on a herdr pty, no tab matched).
 */
function attemptTerminal(ttyDev, message) {
  const msg = escapeAppleScript(message);
  const tty = escapeAppleScript(ttyDev);
  const script = [
    'set didSend to false',
    'tell application "Terminal"',
    '  repeat with w in windows',
    '    repeat with t in tabs of w',
    '      if (tty of t) is "' + tty + '" then',
    '        do script "' + msg + '" in t',
    '        set didSend to true',
    '      end if',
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
  return { method: 'terminal', ok: terminalResultOk(r) };
}

/**
 * Type `message` into live interactive `claude` sessions that need it.
 * Under herdr only banner/errored idle panes are touched; elsewhere the
 * tty-matched backends type into every live session (their screens cannot be
 * read). Returns a report array and never throws. `dryRun` plans only.
 */
function notifySessions(message, { excludePids = [], config = cfg.config(), dryRun = false, rcGate } = {}) {
  const report = [];
  const clean = sanitizeMessage(message, config.notifyMinMessageLength);
  if (!clean) {
    log(`notify: refused to send a degenerate resume message (${JSON.stringify(String(message).slice(0, 20))}).`);
    return report;
  }
  try {
    const herdr = notifyHerdr(clean, { config, dryRun, wantResume: true, wantRc: !!config.remoteControlReconnect, rcGate });
    if (herdr) return herdr; // herdr owns every pane on this machine

    const ps = sh('ps', ['-axo', 'pid=,tty=,command=']);
    const targets = parseTargets((ps && ps.stdout) || '', { excludePids });
    const iterm = isRunning('iTerm2');
    const terminal = isRunning('Terminal');
    const seen = new Set();
    for (const t of targets) {
      if (seen.has(t.tty)) continue;
      seen.add(t.tty);
      const ttyDev = '/dev/' + t.tty;
      if (dryRun) {
        report.push({ pid: t.pid, tty: t.tty, method: 'tty', ok: true, action: 'resume', detail: 'dry run' });
        continue;
      }
      let result = null;
      const tmuxRes = attemptTmux(ttyDev, clean);
      if (tmuxRes.ok) result = tmuxRes;
      if (!result && iterm) {
        const r = attemptIterm(ttyDev, clean);
        if (r.ok) result = r;
      }
      if (!result && terminal) {
        const r = attemptTerminal(ttyDev, clean);
        if (r.ok) result = r;
      }
      if (!result) result = { method: 'none', ok: false };
      report.push(Object.assign({ pid: t.pid, tty: t.tty, action: 'resume' }, result));
    }
  } catch (_) {
    /* notification is best-effort and must never break a swap */
  }
  return report;
}

/** One-line summary of a report for logs. */
function summarize(report) {
  if (!report) return 'no backend';
  const sent = report.filter((r) => r.action !== 'skip' && r.ok);
  const resumed = sent.filter((r) => r.action === 'resume').length;
  const rc = sent.filter((r) => r.action === 'rc').length;
  const skipped = report.filter((r) => r.action === 'skip').length;
  const failed = report.filter((r) => r.action !== 'skip' && !r.ok).length;
  return `resumed ${resumed}, rc ${rc}, skipped ${skipped}, failed ${failed} of ${report.length}`;
}

module.exports = {
  notifySessions,
  notifyHerdr,
  reconnectRemoteControl,
  summarize,
  parseTargets,
  escapeAppleScript,
  // pure, for tests
  sanitizeMessage,
  classifyScreen,
  readRcState,
  recentRegion,
  hasSpinner,
  confirmIdle,
  paneSession,
  planPane,
  terminalResultOk,
  RC_COMMAND,
};
