'use strict';

/**
 * Rescue: a pane stuck on a usage or Fable limit is moved by the rule.
 *
 * The owner's standing rule (19.12.2026 23:18): switching is automatic. Work
 * goes to the account whose week resets soonest; Fable work to the soonest-
 * resetting account that still has Fable; with no Fable anywhere, Opus 5.5
 * rather than idle. The route (route.json) already encodes that choice for NEW
 * work. This module applies it to RUNNING panes that the limit has stopped,
 * on every home (quds2 and the other Fable envs included), because a running
 * session is bound to the account it started on and never moves by itself.
 *
 * A pane is stuck when it is not working and the last thing on its screen is
 * a limit message. It is moved by:
 *   1. a new pane split beside it in the same tab and cwd;
 *   2. closing the stuck pane (its claude exits; the transcript stays);
 *   3. `claude --resume <its session>` in the new pane, on the target home;
 *   4. answering Claude Code's "session belongs to another account" chooser
 *      with "Copy to <account> and continue" (the copy gets a new session id;
 *      the original stays with the account that started it);
 *   5. one short prompt so the stopped work continues.
 *
 * Never moved: a pane that is working, one whose limit message is not the
 * latest output, one whose session id cannot be read, one moved in the last
 * COOLDOWN_MS, and one whose target is the same account with the same model
 * (moving would not help). At most MAX_PER_TICK moves a tick.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const childProcess = require('child_process');
const cfg = require('./config');
const util = require('./util');

const OPUS = 'claude-opus-5-5[1m]';
const FABLE = 'claude-fable-5-2[1m]';
const CLAUDE_BIN = '/opt/homebrew/bin/claude';
const SHARED_DIR = path.join(os.homedir(), '.claude');
const COOLDOWN_MS = 30 * 60 * 1000;
const MAX_PER_TICK = 3;

// "You've hit your Fable limit · resets Dec 25 at 9pm", "You've hit your limit",
// "5-hour limit reached ∙ resets 3pm", "Claude usage limit reached".
const LIMIT_RE = /(you['’]ve hit your\b[^\n]*\blimit|usage limit reached|\blimit reached\s*[·∙•]\s*resets|weekly limit reached)/i;
const FABLE_RE = /\bfable\b[^\n]*\blimit|\blimit\b[^\n]*\bfable\b/i;
const OTHER_ACCOUNT_RE = /This session belongs to another account/;
const COPY_CONFIRM_RE = /Copy this session to /;
const COPIED_RE = /Copied to .*The original stays/;

function rescueFile() {
  return path.join(cfg.switchHome, 'rescues.json');
}

/** The part of a screen above Claude Code's input box. */
function aboveInput(screen) {
  const lines = String(screen || '').split('\n');
  // The input box is drawn between two rules of '─'; take what is above the
  // upper one. Without a box (a dialog), the whole screen.
  let end = lines.length;
  let rules = 0;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (/^\s*─{20,}/.test(lines[i])) {
      rules++;
      if (rules === 2) {
        end = i;
        break;
      }
    }
  }
  return lines.slice(0, end);
}

/**
 * {kind: 'fable'|'usage', line} when the latest output above the input box is
 * a limit message, else null. "Latest" means: no assistant/tool output after
 * it, only the "/usage-credits" hint, blank lines, update notices or status
 * lines. A limit message further up, followed by real work, is history.
 */
function limitHit(screen) {
  const lines = aboveInput(screen).map((l) => l.replace(/\s+$/, '')).filter((l) => l.trim());
  for (let i = lines.length - 1, seen = 0; i >= 0 && seen < 6; i--, seen++) {
    const l = lines[i];
    if (LIMIT_RE.test(l)) return { kind: FABLE_RE.test(l) ? 'fable' : 'usage', line: l.replace(/^\s*⎿\s*/, '').trim() };
    const t = l.trim();
    const benign = /^\/usage-credits|^\/model to switch|Update available|^\/buddy|^Tip:|^∷ /.test(t) || /usage-credits to finish/.test(t);
    if (!benign) return null;
  }
  return null;
}

function argValue(argv, names) {
  for (let i = 0; i < argv.length; i++) {
    for (const n of names) {
      if (argv[i] === n) return argv[i + 1];
      if (argv[i].startsWith(`${n}=`)) return argv[i].slice(n.length + 1);
    }
  }
  return null;
}

/** claude argv without the flags a move replaces. */
function keptArgs(argv) {
  const out = [];
  const withValue = ['--resume', '-r', '--model', '--settings', '--session-id'];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (withValue.includes(a)) {
      const v = argv[i + 1];
      // --resume / -r may stand alone (picker); --settings/--model always take one
      if (v != null && !v.startsWith('-')) i++;
      continue;
    }
    if (withValue.some((n) => a.startsWith(`${n}=`))) continue;
    if (a === '--continue' || a === '-c') continue;
    out.push(a);
  }
  return out;
}

const isFable = (m) => !!m && /fable/i.test(String(m));

function sameDir(a, b) {
  const n = (d) => (d == null ? SHARED_DIR : String(d).replace(/\/+$/, ''));
  return n(a) === n(b);
}

/** {home, accountKey} of a config dir according to the route's candidates. */
function accountOfDir(route, dir) {
  const cands = (route && route.candidates) || [];
  if (dir == null || sameDir(dir, SHARED_DIR)) {
    const c = cands.find((x) => (x.sameAccount || []).includes('shared') || x.home === 'shared');
    return { home: 'shared', accountKey: c ? c.accountKey : null };
  }
  const c = cands.find((x) => x.dir && sameDir(x.dir, dir));
  return { home: c ? c.home : path.basename(String(dir)), accountKey: c ? c.accountKey : null };
}

/**
 * Where a stuck pane goes, from the route alone (pure).
 *   pane: {dir|null, model|null, hit: {kind}}
 * Returns {home, dir|null, model, need, accountKey} or {skip: reason}.
 */
function planMove(pane, route) {
  if (!route || !route.main) return { skip: 'no route' };
  const from = accountOfDir(route, pane.dir);
  const fableWork = pane.hit.kind === 'fable' || isFable(pane.model);
  let entry;
  let model;
  let need;
  if (fableWork && route.fable) {
    entry = route.fable;
    model = isFable(pane.model) ? pane.model : FABLE;
    need = 'fable';
  } else if (fableWork) {
    // no account has Fable left: Opus 5.5 on the main account rather than idle
    entry = route.main;
    model = OPUS;
    need = 'opus-fallback';
  } else {
    entry = route.main;
    model = pane.model || null;
    need = 'main';
  }
  const toDir = entry.home === 'shared' ? null : entry.dir;
  const sameAccount = (from.accountKey && entry.accountKey && from.accountKey === entry.accountKey) || sameDir(pane.dir, toDir);
  if (sameAccount && (model || '') === (pane.model || '')) {
    return { skip: `the rule's account for this work (${entry.home}) is the one that hit the limit` };
  }
  return { home: entry.home, dir: toDir, model, need, accountKey: entry.accountKey || null, from: from.home, sameAccount: !!sameAccount };
}

function shq(s) {
  return /^[A-Za-z0-9_\/.:=@%+-]+$/.test(s) ? s : `'${String(s).replace(/'/g, `'\\''`)}'`;
}

/** The line typed into the new pane (pure). */
function launchLine({ cwd, dir, bin, args, model, sessionId }) {
  const pin = dir ? `CLAUDE_CONFIG_DIR=${shq(dir)}` : '-u CLAUDE_CONFIG_DIR';
  const overlay = dir && fs.existsSync(path.join(dir, 'overlay-settings.json')) ? ['--settings', path.join(dir, 'overlay-settings.json')] : [];
  const argv = [...overlay, ...args, ...(model ? ['--model', model] : []), '--resume', sessionId];
  return `cd ${shq(cwd)} && exec env ${pin} CLAUDE_SWITCH_ACTIVE=1 ${shq(bin || CLAUDE_BIN)} ${argv.map(shq).join(' ')}`;
}

// --- effects -----------------------------------------------------------------------

function sh(cmd, args, timeout = 8000) {
  try {
    return childProcess.spawnSync(cmd, args, { encoding: 'utf8', timeout, maxBuffer: 16 * 1024 * 1024 });
  } catch (e) {
    return { error: e, status: -1, stdout: '', stderr: '' };
  }
}

function defaultHerdr() {
  const bin = cfg.config().herdrCommand || 'herdr';
  const j = (args) => {
    const r = sh(bin, args);
    if (r.error || r.status !== 0) throw new Error(`herdr ${args.slice(0, 2).join(' ')}: ${(r.stderr || (r.error && r.error.message) || '').trim().slice(0, 200)}`);
    try {
      return JSON.parse(r.stdout);
    } catch (_) {
      return { raw: r.stdout };
    }
  };
  return {
    agents: () => (((j(['agent', 'list']).result) || {}).agents || []),
    status: (pane) => ((j(['agent', 'get', pane]).result || {}).agent || {}).agent_status,
    screen: (pane) => {
      const r = sh(bin, ['agent', 'read', pane, '--source', 'visible']); // the whole screen: --lines counts blank rows too
      return r.status === 0 ? String(r.stdout || '') : '';
    },
    proc: (pane) => (((j(['pane', 'process-info', '--pane', pane]).result || {}).process_info || {}).foreground_processes || [])[0] || null,
    split: (pane, cwd) => ((j(['pane', 'split', pane, '--direction', 'down', '--cwd', cwd, '--no-focus']).result || {}).pane || {}).pane_id,
    close: (pane) => j(['pane', 'close', pane]),
    run: (pane, line) => j(['pane', 'run', pane, line]),
    keys: (pane, ...keys) => j(['pane', 'send-keys', pane, ...keys]),
    prompt: (pane, text) => sh(bin, ['agent', 'prompt', pane, text], 15000),
  };
}

function defaultEnvDir(pid) {
  const r = sh('ps', ['-E', '-ww', '-o', 'command=', '-p', String(pid)]);
  if (r.status !== 0) return { ok: false };
  const all = [...String(r.stdout).matchAll(/(?:^|\s)CLAUDE_CONFIG_DIR=(\S+)/g)];
  return { ok: true, dir: all.length ? all[all.length - 1][1] : null };
}

function defaultSessionId(dir, pid) {
  const f = path.join(dir || SHARED_DIR, 'sessions', `${pid}.json`);
  try {
    const j = JSON.parse(fs.readFileSync(f, 'utf8'));
    return typeof j.sessionId === 'string' && /^[0-9a-f-]{36}$/.test(j.sessionId) ? j.sessionId : null;
  } catch (_) {
    return null;
  }
}

function readRescues() {
  try {
    const j = JSON.parse(fs.readFileSync(rescueFile(), 'utf8'));
    return j && typeof j === 'object' && j.sessions ? j : { sessions: {}, log: [] };
  } catch (_) {
    return { sessions: {}, log: [] };
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Wait until fn() returns truthy, polling; returns its value or null. */
async function until(fn, { timeoutMs, everyMs = 1000, wait = sleep }) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() >= end) return null;
    await wait(everyMs);
  }
}

/** Answer the cross-account chooser in `pane`; true once the session runs. */
async function passChooser(h, pane, { wait, timeoutMs = 45000 }) {
  const first = await until(() => {
    const s = h.screen(pane);
    if (OTHER_ACCOUNT_RE.test(s)) return 'chooser';
    if (COPIED_RE.test(s)) return 'copied';
    if (/^\s*❯\s*$/m.test(s) && /─{20,}/.test(s) && !/Resume Session|Loading/.test(s)) return 'ready';
    return null;
  }, { timeoutMs, wait });
  if (!first) return { ok: false, why: 'the resumed session showed neither the chooser nor a prompt' };
  if (first !== 'chooser') return { ok: true, copied: first === 'copied' };
  // options: Exit, Change login, Copy to <account> and continue
  h.keys(pane, 'down', 'down');
  await wait(400);
  const s1 = h.screen(pane);
  if (!/❯\s*Copy to /.test(s1)) return { ok: false, why: 'could not select "Copy to ... and continue"' };
  h.keys(pane, 'enter');
  const conf = await until(() => COPY_CONFIRM_RE.test(h.screen(pane)) || COPIED_RE.test(h.screen(pane)), { timeoutMs: 15000, wait, everyMs: 500 });
  if (!conf) return { ok: false, why: 'no copy confirmation appeared' };
  if (!COPIED_RE.test(h.screen(pane))) {
    // Continue / Go Back, default on Go Back
    h.keys(pane, 'up');
    await wait(400);
    if (!/❯\s*Continue/.test(h.screen(pane))) return { ok: false, why: 'could not select Continue' };
    h.keys(pane, 'enter');
  }
  const done = await until(() => COPIED_RE.test(h.screen(pane)), { timeoutMs: 20000, wait });
  return done ? { ok: true, copied: true } : { ok: false, why: 'the copy did not finish' };
}

/**
 * Find stuck panes and move them. `route` is the route just written.
 * deps: herdr, envDir(pid), sessionId(dir, pid), now, wait, dryRun, log, fs-free state via readState/writeState.
 * Returns {checked, stuck: [...], moved: [...], skipped: [...], errors: [...]}.
 */
async function rescue(route, deps = {}) {
  const out = { checked: 0, stuck: [], moved: [], skipped: [], errors: [] };
  const h = deps.herdr || defaultHerdr();
  const envDir = deps.envDir || defaultEnvDir;
  const sessionIdOf = deps.sessionId || defaultSessionId;
  const now = deps.now != null ? deps.now : Date.now();
  const wait = deps.wait || sleep;
  const log = deps.log || util.log;
  const state = deps.readState ? deps.readState() : readRescues();
  const writeState = deps.writeState || ((s) => util.writeJsonLocked(rescueFile(), s));

  let agents;
  try {
    agents = h.agents();
  } catch (e) {
    out.errors.push(String(e.message || e));
    return out;
  }
  for (const a of agents) {
    if (a.agent !== 'claude' || !a.pane_id) continue;
    out.checked++;
    if (a.agent_status === 'working') continue;
    const hit = limitHit(h.screen(a.pane_id));
    if (!hit) continue;
    const p = { pane: a.pane_id, tab: a.tab_id, hit };
    out.stuck.push(p);
    try {
      const proc = h.proc(a.pane_id);
      if (!proc || !proc.pid || !/(^|\/)claude$/.test(String(proc.argv0 || (proc.argv || [])[0] || ''))) {
        out.skipped.push(Object.assign(p, { why: 'the pane does not run claude directly' }));
        continue;
      }
      const ed = envDir(proc.pid);
      if (!ed.ok) {
        out.skipped.push(Object.assign(p, { why: 'cannot read its environment' }));
        continue;
      }
      const argv = (proc.argv || []).slice(1);
      const pane = { dir: ed.dir, model: argValue(argv, ['--model']), hit };
      const sid = sessionIdOf(ed.dir, proc.pid);
      if (!sid) {
        out.skipped.push(Object.assign(p, { why: 'its session id is not readable' }));
        continue;
      }
      p.session = sid;
      const prevMove = state.sessions[sid];
      if (prevMove && now - prevMove.at < COOLDOWN_MS) {
        out.skipped.push(Object.assign(p, { why: `moved ${Math.round((now - prevMove.at) / 60000)} min ago` }));
        continue;
      }
      const plan = planMove(pane, route);
      if (plan.skip) {
        out.skipped.push(Object.assign(p, { why: plan.skip }));
        continue;
      }
      Object.assign(p, { from: plan.from, to: plan.home, model: plan.model, need: plan.need });
      if (out.moved.length >= MAX_PER_TICK) {
        out.skipped.push(Object.assign(p, { why: 'move limit for this tick' }));
        continue;
      }
      const cwd = proc.cwd || a.cwd;
      const line = launchLine({ cwd, dir: plan.dir, bin: proc.argv && proc.argv[0], args: keptArgs(argv), model: plan.model, sessionId: sid });
      p.line = line;
      if (deps.dryRun) {
        out.moved.push(Object.assign(p, { dryRun: true }));
        continue;
      }
      // remembered before acting: a move that breaks half way is not retried at once
      state.sessions[sid] = { at: now, from: plan.from, to: plan.home, model: plan.model, pane: a.pane_id };
      writeState(state);
      const np = h.split(a.pane_id, cwd);
      if (!np) throw new Error('split returned no pane');
      h.close(a.pane_id);
      await wait(1500);
      h.run(np, line);
      const ch = await passChooser(h, np, { wait });
      p.newPane = np;
      if (!ch.ok) {
        out.errors.push(`${a.pane_id} -> ${np}: ${ch.why}`);
        state.sessions[sid].error = ch.why;
        writeState(state);
        continue;
      }
      await wait(1500);
      const nudge = `[claude-switch] This session stopped on "${hit.line}" on ${plan.from}. By the switching rule it now runs on ${plan.home} (${plan.model || 'its model'}). Continue where you left off; if you had cron/heartbeat jobs, check them with CronList.`;
      h.prompt(np, nudge);
      p.moved = true;
      out.moved.push(p);
      state.sessions[sid].newPane = np;
      state.log = [...(state.log || []), { at: now, session: sid, from: plan.from, to: plan.home, model: plan.model, pane: a.pane_id, newPane: np, hit: hit.line }].slice(-50);
      writeState(state);
      log(`rescue: ${a.pane_id} (${plan.from}, "${hit.line}") -> ${np} on ${plan.home} with ${plan.model}`);
    } catch (e) {
      out.errors.push(`${a.pane_id}: ${String(e.message || e)}`);
    }
  }
  return out;
}

module.exports = { limitHit, aboveInput, planMove, keptArgs, launchLine, accountOfDir, rescue, passChooser, OPUS, FABLE, COOLDOWN_MS, rescueFile };
