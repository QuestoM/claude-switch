'use strict';

/**
 * statusLine relay + installer + renderer.
 *
 * Claude Code invokes a configured `statusLine` command once per render and
 * feeds it a JSON object on stdin that includes `rate_limits.five_hour` /
 * `.seven_day` with `used_percentage` and `resets_at`. We relay that: write
 * the rate-limit state to a per-session file under ~/.claude-switch/rate/
 * (which the runner/watcher read), then render a status line.
 *
 * Rendering has three view modes (compact | detail | full — see view.js),
 * cycled by clicking the line: the text is wrapped in an OSC 8 hyperlink to a
 * loopback click server (clickserver.js) that advances the mode. Claude Code
 * re-runs us every `refreshInterval` seconds, so the new mode shows within ~2s.
 *
 * If the user had their own statusLine before install, we chain to it: its
 * output stays as the first line(s), our extra detail lines render beneath.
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
const view = require('./view');
const clickserver = require('./clickserver');
const estimate = require('./estimate');

const PRUNE_MIN_INTERVAL_MS = 60 * 1000; // prune at most once a minute
const SAMPLE_MAX_AGE_MS = 10 * 60 * 1000; // delete samples older than 10 minutes
// `.<name>.json.tmp-<pid>`: left when a superseded relay is killed mid-write
const TMP_LEFTOVER_RE = /^\..+\.json\.tmp-\d+$/;
const REFRESH_INTERVAL_SEC = 2; // re-render cadence so clicks show fast
const MAX_ACCOUNTS_SHOWN = 6; // cap the full-view account list (scales to 1000s)

const BIN = path.resolve(__dirname, '..', 'bin', 'claude-switch.js');

function relayCommand() {
  // Absolute node + script path so it works no matter the cwd/PATH.
  return `${JSON.stringify(require('./util').stableNodePath())} ${JSON.stringify(BIN)} statusline`;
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
      obj.statusLine = {
        type: 'command',
        command: relayCommand(),
        padding: 0,
        refreshInterval: REFRESH_INTERVAL_SEC,
      };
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
 * The home this relay runs in (SPEC 12.1 item 8): "shared" when
 * CLAUDE_CONFIG_DIR is unset or is ~/.claude, else the basename of that dir.
 * A sample from another home describes another login: consumers that act for
 * the active vault account skip it.
 */
function homeOf(env = process.env, homeDir = cfg.home) {
  const raw = env && env.CLAUDE_CONFIG_DIR ? String(env.CLAUDE_CONFIG_DIR).trim() : '';
  if (!raw) return 'shared';
  const dir = path.resolve(raw);
  if (dir === path.join(homeDir, '.claude')) return 'shared';
  return path.basename(dir) || 'shared';
}

/** The per-session sample the relay writes. Pure; exported for tests. */
function sampleOf(parsed, { now, ppid, home }) {
  const rl = (parsed && parsed.rate_limits) || {};
  const sessionId = parsed && (parsed.session_id || parsed.sessionId);
  return {
    ts: now,
    session_id: sessionId || null,
    ppid,
    home,
    five_hour: rl.five_hour || null,
    seven_day: rl.seven_day || null,
  };
}

/**
 * The relay itself. Reads all of stdin, writes rate state, renders.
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
    let home = 'shared';
    try {
      home = homeOf();
    } catch (_) {}

    // 1. Persist this session's rate-limit state for the runner. Each session
    //    writes its own file so concurrent sessions never clobber each other.
    try {
      const sample = sampleOf(parsed, { now: nowMs(), ppid: process.ppid, home });
      ensureSwitchHome();
      ensureDir(cfg.rateDir, 0o700);
      const name = sample.session_id ? String(sample.session_id) : `pid-${process.ppid}`;
      const safeName = name.replace(/[^A-Za-z0-9._-]/g, '_');
      writeJsonLocked(path.join(cfg.rateDir, `${safeName}.json`), sample);
      pruneSamples();
    } catch (_) {
      /* never block the status line on our bookkeeping */
    }

    // 2. Chain to the user's prior statusLine if any, then render our lines.
    let chained = null;
    try {
      const v = vault.load();
      const backup = v.installedStatusLine && v.installedStatusLine.backup;
      if (backup && typeof backup.command === 'string' && backup.command) {
        const r = run(process.env.SHELL || '/bin/sh', ['-c', backup.command], input);
        chained = (r.stdout || '').replace(/\n+$/, '') || null;
      }
    } catch (_) {
      /* fall through to our own render */
    }

    let out;
    try {
      out = render(parsed, buildContext(home), chained);
    } catch (_) {
      out = chained || defaultLine(parsed);
    }
    process.stdout.write(out);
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
      // samples, and the relay's own leftover atomic-write temp files
      if (!n.endsWith('.json') && !TMP_LEFTOVER_RE.test(n)) continue;
      const p = path.join(cfg.rateDir, n);
      try {
        if (fs.statSync(p).mtimeMs < cutoff) fs.unlinkSync(p);
      } catch (_) {}
    }
  } catch (_) {
    /* pruning is best-effort */
  }
}

// --- rendering ---------------------------------------------------------------

/**
 * Everything render() needs beyond the stdin JSON. Each piece is best-effort:
 * a failure yields nulls and render degrades to what it has.
 */
function buildContext(home = 'shared') {
  const ctx = {
    mode: view.DEFAULT_MODE,
    url: null,
    home,
    activeId: null,
    accounts: [],
    moreAccounts: 0,
    estimate: null,
    watcher: null,
    now: nowMs(),
  };
  try {
    ctx.mode = view.readMode();
  } catch (_) {}
  try {
    ctx.url = clickserver.toggleUrl();
  } catch (_) {}
  // Cheap on every frame: the active id from the pointer file (O(1)), and the
  // active account's estimate from its own small file — no vault parse.
  try {
    ctx.activeId = vault.readActiveId();
  } catch (_) {}
  try {
    // Another home's session is not on the active vault account: no estimate of it.
    if (ctx.activeId && home === 'shared') ctx.estimate = estimate.load(ctx.activeId);
  } catch (_) {}

  // Only the full view needs the account roster; parse the vault only then, and
  // show a capped slice (active + soonest-freeing) so 1000s of accounts don't
  // flood the status bar.
  if (ctx.mode === 'full') {
    try {
      const v = vault.load();
      if (!ctx.activeId) ctx.activeId = v.activeId || null;
      const all = v.accounts.map((a) => ({
        id: a.id,
        active: a.id === v.activeId,
        available: vault.isAvailable(a, ctx.now),
        exhaustedUntil: a.exhaustedUntil,
      }));
      const ranked = rankAccounts(all);
      ctx.accounts = ranked.slice(0, MAX_ACCOUNTS_SHOWN);
      ctx.moreAccounts = Math.max(0, ranked.length - ctx.accounts.length);
    } catch (_) {}
    try {
      ctx.watcher = watcherState();
    } catch (_) {}
  }
  return ctx;
}

/** Active first, then available, then exhausted by soonest reset. */
function rankAccounts(accts) {
  return accts.slice().sort((a, b) => {
    if (a.active !== b.active) return a.active ? -1 : 1;
    if (a.available !== b.available) return a.available ? -1 : 1;
    const ea = a.exhaustedUntil == null ? Infinity : a.exhaustedUntil;
    const eb = b.exhaustedUntil == null ? Infinity : b.exhaustedUntil;
    return ea - eb;
  });
}

/** launchd watcher state for the full view: 'running' | 'loaded' | 'off'. */
function watcherState() {
  if (process.platform !== 'darwin') return null;
  const r = run('launchctl', ['print', `gui/${process.getuid()}/com.claude-switch.watch`]);
  if (r.status !== 0) return 'off';
  return /pid\s*=\s*\d+/.test(r.stdout) ? 'running' : 'loaded';
}

/** Wrap text in an OSC 8 hyperlink (clickable in the Claude Code TUI). */
function osc8(text, url) {
  if (!url) return text;
  return `\u001b]8;;${url}\u0007${text}\u001b]8;;\u0007`;
}

/** 8-cell usage bar: bar(41) → '▮▮▮▯▯▯▯▯' */
function bar(pct) {
  const cells = 8;
  const filled = Math.max(0, Math.min(cells, Math.round((pct / 100) * cells)));
  return '▮'.repeat(filled) + '▯'.repeat(cells - filled);
}

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/** Reset clock: 'HH:MM' if within 24h of now, else 'Tue HH:MM'. */
function fmtReset(epochSec, now) {
  if (typeof epochSec !== 'number') return null;
  const ms = Math.round(epochSec * 1000);
  const d = new Date(ms);
  const hhmm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  return ms - now < 24 * 3600 * 1000 ? hhmm : `${DAYS[d.getDay()]} ${hhmm}`;
}

function windowInfo(parsed, key) {
  const w = parsed && parsed.rate_limits && parsed.rate_limits[key];
  if (!w || typeof w.used_percentage !== 'number') return null;
  return { pct: Math.round(w.used_percentage), resetsAt: w.resets_at };
}

function modelName(parsed) {
  return (parsed && parsed.model && (parsed.model.display_name || parsed.model.id)) || 'claude';
}

/**
 * Render the status line(s) for the current view mode. Pure given its inputs
 * (parsed stdin JSON, context, optional chained prior-statusline output);
 * exported for tests. Returns text without a trailing newline.
 */
function render(parsed, ctx, chained) {
  const fh = windowInfo(parsed, 'five_hour');
  const sd = windowInfo(parsed, 'seven_day');
  const label = ctx.home && ctx.home !== 'shared' ? ctx.home : ctx.activeId;
  const account = label ? ` · ${label}` : '';

  let header;
  if (ctx.mode === 'compact') {
    const fhTxt = fh ? ` · 5h ${fh.pct}%` : '';
    const sdTxt = sd ? ` · 7d ${sd.pct}%` : '';
    header = `⏻ ${modelName(parsed)}${account}${fhTxt}${sdTxt}`;
  } else {
    const cw = parsed && parsed.context_window;
    const ctxTxt =
      ctx.mode === 'full' && cw && typeof cw.used_percentage === 'number'
        ? ` · ctx ${Math.round(cw.used_percentage)}%`
        : '';
    header = `⏻ ${modelName(parsed)}${account}${ctxTxt}`;
  }

  const lines = [];
  if (chained) {
    // The user's own statusline stays on top; our header only adds value when
    // it carries data of its own (compact percentages / full ctx), so keep it.
    const chainLines = chained.split('\n');
    chainLines[0] = osc8(chainLines[0], ctx.url);
    lines.push(...chainLines, header);
  } else {
    lines.push(osc8(header, ctx.url));
  }

  if (ctx.mode !== 'compact') {
    if (fh) {
      const reset = fmtReset(fh.resetsAt, ctx.now);
      lines.push(`5h ${bar(fh.pct)} ${fh.pct}%${reset ? ` · resets ${reset}` : ''}`);
    }
    if (sd) {
      const reset = fmtReset(sd.resetsAt, ctx.now);
      lines.push(`7d ${bar(sd.pct)} ${sd.pct}%${reset ? ` · resets ${reset}` : ''}`);
    }
  }

  if (ctx.mode === 'full') {
    const est = ctx.estimate;
    if (est && (est.burnFhPerHour != null || est.etaCapMs != null)) {
      const parts = [];
      if (est.burnFhPerHour != null) parts.push(`burn ${est.burnFhPerHour}%/h`);
      if (est.etaCapMs != null) parts.push(`~${Math.round(est.etaCapMs / 60000)}m to cap`);
      if (est.remainingPct != null) parts.push(`${Math.round(est.remainingPct)}% left`);
      if (parts.length) lines.push(`⤳ ${parts.join(' · ')}`);
    }
    if (ctx.accounts.length) {
      const parts = ctx.accounts.map((a) => {
        const mark = a.active ? '➤' : ' ';
        if (a.available) return `${mark}${a.id} ✓`;
        const frees = fmtReset(a.exhaustedUntil / 1000, ctx.now);
        return `${mark}${a.id} ✗ frees ${frees || '?'}`;
      });
      let line = parts.join(' · ').replace(/\s+·/g, ' ·').trim();
      if (ctx.moreAccounts > 0) line += ` · +${ctx.moreAccounts} more`;
      lines.push(line);
    }
    if (ctx.watcher) lines.push(`watcher: ${ctx.watcher}`);
  }

  return lines.join('\n');
}

/** Last-resort single line when rendering itself fails. */
function defaultLine(parsed) {
  try {
    const fh = parsed && parsed.rate_limits && parsed.rate_limits.five_hour;
    const pct =
      fh && typeof fh.used_percentage === 'number' ? ` · 5h ${Math.round(fh.used_percentage)}%` : '';
    return `⏻ ${modelName(parsed)}${pct}`;
  } catch (_) {
    return 'claude-switch';
  }
}

module.exports = {
  install,
  uninstall,
  status,
  runRelay,
  relayCommand,
  isOurs,
  // exported for tests
  render,
  homeOf,
  sampleOf,
  buildContext,
  bar,
  fmtReset,
  osc8,
  REFRESH_INTERVAL_SEC,
  pruneSamples,
};
