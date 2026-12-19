'use strict';

/**
 * The machine as the panel sees it: host numbers, AI process families, and
 * orphans (processes that carry the HERDR_PANE_ID of a pane herdr no longer
 * lists). Also the low-level helpers the other ui collectors share: absolute
 * binary resolution, a promise execFile that never throws, and the `ps`
 * parsers.
 *
 * Every function takes an optional `deps` so tests inject fakes:
 *   deps.execFile(file, args, opts, cb)   child_process.execFile shape
 *   deps.now()                            epoch ms
 *   deps.fs, deps.os, deps.home, deps.bins {name: absPath}
 *   deps.selfPid                          the panel's own pid
 *
 * `ps -E` output carries every process's environment, which can hold secrets.
 * It is parsed in memory only: no field of it other than HERDR_PANE_ID,
 * CLAUDE_CONFIG_DIR, PWD and --parent-session-id ever leaves this module, and
 * nothing of it is logged or cached. Commands shown on screen come from the
 * plain `ps` listing, which has no environment.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const childProcess = require('child_process');

const BIN_DIRS = ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'];
const DATA_VOLUME = '/System/Volumes/Data';
const SHELLS = new Set(['zsh', 'bash', 'sh', 'fish', 'dash', 'tcsh', 'csh', 'ksh', '-zsh', '-bash', '-sh']);

// --- shared helpers ----------------------------------------------------------

const binCache = new Map();

/** Absolute path of a binary (a GUI-launched server has no shell PATH). */
function bin(name, deps = {}) {
  if (deps.bins && deps.bins[name]) return deps.bins[name];
  if (binCache.has(name)) return binCache.get(name);
  let found = name;
  for (const d of BIN_DIRS) {
    const p = path.join(d, name);
    try {
      fs.accessSync(p, fs.constants.X_OK);
      found = p;
      break;
    } catch (_) {
      /* next */
    }
  }
  binCache.set(name, found);
  return found;
}

/**
 * execFile as a promise that never rejects:
 *   -> {ok, code, stdout, stderr, error, timedOut}
 * argv array, no shell, bounded by a timeout.
 */
function run(file, args, { timeoutMs = 10000, cwd, deps = {}, maxBuffer = 128 * 1024 * 1024, env } = {}) {
  const ex = deps.execFile || childProcess.execFile;
  return new Promise((resolve) => {
    let done = false;
    const finish = (r) => {
      if (done) return;
      done = true;
      resolve(r);
    };
    try {
      const opts = { timeout: timeoutMs, maxBuffer, encoding: 'utf8', windowsHide: true };
      if (cwd) opts.cwd = cwd;
      if (env) opts.env = env;
      ex(file, args, opts, (err, stdout, stderr) => {
        stdout = stdout == null ? '' : String(stdout);
        stderr = stderr == null ? '' : String(stderr);
        if (!err) return finish({ ok: true, code: 0, stdout, stderr, error: null, timedOut: false });
        const timedOut = !!(err.killed && err.signal) || err.code === 'ETIMEDOUT';
        finish({
          ok: false,
          code: typeof err.code === 'number' ? err.code : null,
          stdout,
          stderr,
          error: timedOut ? `timeout after ${timeoutMs} ms` : String(err.message || err.code || err),
          timedOut,
        });
      });
    } catch (e) {
      finish({ ok: false, code: null, stdout: '', stderr: '', error: String(e.message || e), timedOut: false });
    }
  });
}

function nowOf(deps) {
  return deps && typeof deps.now === 'function' ? deps.now() : Date.now();
}

function homeOf(deps) {
  return (deps && deps.home) || os.homedir();
}

/** Parse "mm:ss" / "hh:mm:ss" / "dd-hh:mm:ss" (ps etime) into ms. */
function etimeToMs(s) {
  const m = String(s || '').trim().match(/^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/);
  if (!m) return null;
  const [, dd, hh, mm, ss] = m;
  return ((Number(dd || 0) * 24 + Number(hh || 0)) * 3600 + Number(mm) * 60 + Number(ss)) * 1000;
}

/** `ps -axww -o pid=,ppid=,pcpu=,rss=,etime=,command=` -> [{pid, ppid, cpuPct, rssBytes, elapsedMs, cmd}] */
function parsePsStats(text) {
  const out = [];
  for (const raw of String(text || '').split('\n')) {
    const m = raw.match(/^\s*(\d+)\s+(\d+)\s+([\d.]+)\s+(\d+)\s+(\S+)\s+(.*)$/);
    if (!m) continue;
    out.push({
      pid: Number(m[1]),
      ppid: Number(m[2]),
      cpuPct: Number(m[3]) || 0,
      rssBytes: (Number(m[4]) || 0) * 1024,
      elapsedMs: etimeToMs(m[5]),
      cmd: m[6].trim(),
    });
  }
  return out;
}

/**
 * `ps -E -axww -o pid=,ppid=,command=` -> [{pid, ppid, argv0, args}] exactly
 * as pane_events._procs: whitespace tokens, environment included.
 */
function parsePsEnv(text) {
  const out = [];
  for (const ln of String(text || '').split('\n')) {
    const parts = ln.trim().split(/\s+/);
    if (parts.length < 3 || !/^\d+$/.test(parts[0]) || !/^\d+$/.test(parts[1])) continue;
    out.push({ pid: Number(parts[0]), ppid: Number(parts[1]), argv0: path.basename(parts[2]), args: parts.slice(2) });
  }
  return out;
}

/** Value of an `--flag value` pair in a token list, or null. */
function flag(args, name) {
  const i = args.indexOf(name);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : null;
}

/** Value of `NAME=value` among the tokens (first hit), or null. */
function envOf(args, name) {
  const pre = name + '=';
  for (const a of args) if (a.startsWith(pre)) return a.slice(pre.length);
  return null;
}

/** Is this command a Claude Code CLI process (not the desktop app)? */
function isClaudeCmd(cmd) {
  const s = String(cmd || '');
  const first = s.split(/\s+/)[0] || '';
  if (path.basename(first) === 'claude') return true;
  // Desktop-bundled CLI lives under ".../Application Support/Claude/claude-code/<ver>/.../claude"
  return /\/claude-code\/[^\s]*\/claude(\s|$)/.test(s) && !/\/Helpers\/disclaimer\b/.test(s);
}

function childrenMap(procs) {
  const kids = new Map();
  for (const p of procs) {
    if (!kids.has(p.ppid)) kids.set(p.ppid, []);
    kids.get(p.ppid).push(p.pid);
  }
  return kids;
}

function below(kids, roots) {
  const seen = new Set();
  const todo = [...roots];
  while (todo.length) {
    const x = todo.pop();
    if (seen.has(x)) continue;
    seen.add(x);
    for (const k of kids.get(x) || []) todo.push(k);
  }
  return seen;
}

/** Both ps listings, concurrently. Either may be null when unreadable. */
async function readPs(deps = {}) {
  const ps = bin('ps', deps);
  const [stats, env] = await Promise.all([
    run(ps, ['-axww', '-o', 'pid=,ppid=,pcpu=,rss=,etime=,command='], { timeoutMs: 8000, deps }),
    run(ps, ['-E', '-axww', '-o', 'pid=,ppid=,command='], { timeoutMs: 8000, deps }),
  ]);
  return {
    statsText: stats.ok && stats.stdout.trim() ? stats.stdout : null,
    envText: env.ok && env.stdout.trim() ? env.stdout : null,
    statsError: stats.ok ? null : stats.error,
    envError: env.ok ? null : env.error,
  };
}

/** herdr JSON call -> parsed `result` or null. */
async function herdr(args, deps = {}, timeoutMs = 4000) {
  const r = await run(bin('herdr', deps), args, { timeoutMs, deps });
  if (!r.ok) return { ok: false, result: null, error: (r.stderr || r.stdout || r.error || '').trim().slice(0, 400) };
  try {
    const j = JSON.parse(r.stdout);
    if (j && j.error) return { ok: false, result: null, error: j.error.message || JSON.stringify(j.error) };
    return { ok: true, result: j ? j.result : null, error: null };
  } catch (e) {
    return { ok: false, result: null, error: 'herdr output is not JSON' };
  }
}

/** Set of every pane id herdr lists (all panes, not only agent panes), or null. */
async function herdrPaneIds(deps = {}) {
  const r = await herdr(['pane', 'list'], deps);
  if (!r.ok || !r.result || !Array.isArray(r.result.panes)) return null;
  return new Set(r.result.panes.map((p) => String(p.pane_id)));
}

// --- host ------------------------------------------------------------------------

function parseVmStat(text) {
  const t = String(text || '');
  const pm = t.match(/page size of (\d+) bytes/);
  const page = pm ? Number(pm[1]) : 16384;
  const get = (label) => {
    const m = t.match(new RegExp(label + ':\\s+(\\d+)'));
    return m ? Number(m[1]) : 0;
  };
  const active = get('Pages active');
  const wired = get('Pages wired down');
  const compressed = get('Pages occupied by compressor');
  if (!active && !wired) return null;
  return (active + wired + compressed) * page;
}

function pressureFromLevel(n) {
  if (n === 1) return 'normal';
  if (n === 2) return 'warn';
  if (n === 4) return 'critical';
  return 'unknown';
}

function diskOf(p, deps = {}) {
  const f = deps.fs || fs;
  for (const cand of [p, '/']) {
    try {
      const s = f.statfsSync(cand);
      return { path: cand, totalBytes: s.blocks * s.bsize, freeBytes: s.bavail * s.bsize };
    } catch (_) {
      /* next */
    }
  }
  return { path: p, totalBytes: null, freeBytes: null };
}

async function host(deps = {}) {
  const o = deps.os || os;
  const [vm, pr] = await Promise.all([
    run(bin('vm_stat', deps), [], { timeoutMs: 3000, deps }),
    run(bin('sysctl', deps), ['-n', 'kern.memorystatus_vm_pressure_level'], { timeoutMs: 3000, deps }),
  ]);
  const used = vm.ok ? parseVmStat(vm.stdout) : null;
  return {
    cores: (o.cpus() || []).length,
    load: o.loadavg().map((x) => Math.round(x * 100) / 100),
    memTotalBytes: o.totalmem(),
    memUsedBytes: used,
    memPressure: pr.ok ? pressureFromLevel(Number(pr.stdout.trim())) : 'unknown',
    disk: diskOf(deps.volumePath || DATA_VOLUME, deps),
  };
}

// --- families --------------------------------------------------------------------

const FAMILIES = [
  { id: 'claude_code', label: 'סשנים של Claude Code' },
  { id: 'mcp', label: 'שרתי MCP' },
  { id: 'herdr', label: 'herdr' },
  { id: 'codex', label: 'Codex' },
  { id: 'grok', label: 'Grok' },
  { id: 'ollama', label: 'Ollama' },
  { id: 'whisper', label: 'Whisper' },
  { id: 'cofounder', label: 'שירותי COFOUNDER' },
  { id: 'claude_desktop', label: 'אפליקציית Claude' },
  { id: 'other_ai', label: 'AI אחר' },
];

const COFOUNDER_MARK = '/Users/home/Code/COFOUNDER';

/** Family of one process by its own command, ignoring the tree (null = not AI). */
function familyByCmd(cmd) {
  const s = String(cmd || '');
  const base = path.basename(s.split(/\s+/)[0] || '');
  if (isClaudeCmd(s)) return 'claude_code';
  if (/whisper/i.test(s)) return 'whisper';
  if (/^ollama/.test(base) || /\/Ollama\.app\//.test(s)) return 'ollama';
  if (base === 'herdr') return 'herdr';
  if (base === 'codex' || /\/codex-cli\//.test(s) || /\/\.codex\//.test(s)) return 'codex';
  if (base === 'grok' || /\/\.grok\//.test(s)) return 'grok';
  if (s.startsWith('/Applications/Claude.app/')) return 'claude_desktop';
  if (s.includes(COFOUNDER_MARK)) return 'cofounder';
  if (/\b(gemini|aider|opencode|cursor-agent|lm-studio|LM Studio|llama-server|llama\.cpp|mlx_lm|vllm|ChatGPT\.app|copilot-language-server)\b/i.test(s)) {
    return 'other_ai';
  }
  return null;
}

/**
 * Assign every process to at most one family. MCP servers are the non-shell
 * children of a Claude Code process and everything below them.
 */
function classify(stats) {
  const kids = childrenMap(stats);
  const by = new Map(stats.map((p) => [p.pid, p]));
  const fam = new Map();
  const claude = stats.filter((p) => isClaudeCmd(p.cmd));
  for (const p of claude) fam.set(p.pid, 'claude_code');
  for (const c of claude) {
    for (const k of kids.get(c.pid) || []) {
      const kp = by.get(k);
      if (!kp || fam.has(k)) continue;
      const base = path.basename((kp.cmd.split(/\s+/)[0] || ''));
      if (SHELLS.has(base) || /shell-snapshots/.test(kp.cmd)) continue;
      for (const x of below(kids, [k])) if (!fam.has(x)) fam.set(x, 'mcp');
    }
  }
  for (const p of stats) {
    if (fam.has(p.pid)) continue;
    const f = familyByCmd(p.cmd);
    if (f) fam.set(p.pid, f);
  }
  return fam;
}

const HIDDEN = '<הוסתר>';
const SECRET_FLAG = /^(--?[A-Za-z-]*(token|key|secret|password|passwd|auth|bearer|credential)[A-Za-z-]*)$/i;
const SECRET_NAME = /(token|key|secret|password|passwd|auth|bearer|credential)/i;
const SECRET_VALUE = /^(sk-|ghp_|gho_|github_pat_|xox[abp]-|AKIA|eyJ)[A-Za-z0-9_\-.]{12,}/;

/**
 * Redact a command line before it leaves this process for the page or a cache:
 * the argument after a secret-named flag, the value of a secret-named
 * name=value, token-shaped arguments, everything after "Authorization:" or
 * "Bearer"; a headless `claude -p` prompt is cut to 60 characters.
 */
function redactCmd(cmd) {
  const toks = String(cmd || '').split(/\s+/).filter(Boolean);
  const out = [];
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    if (/^authorization:?$/i.test(t) || /^bearer$/i.test(t) || /^"?authorization:/i.test(t)) {
      out.push(t.replace(/:.*$/, ':'), HIDDEN);
      break;
    }
    if (SECRET_FLAG.test(t)) {
      out.push(t);
      if (i + 1 < toks.length) {
        out.push(HIDDEN);
        i++;
      }
      continue;
    }
    const eq = t.indexOf('=');
    if (eq > 0 && SECRET_NAME.test(t.slice(0, eq).replace(/^-+/, ''))) {
      out.push(t.slice(0, eq + 1) + HIDDEN);
      continue;
    }
    if (SECRET_VALUE.test(t)) {
      out.push(HIDDEN);
      continue;
    }
    out.push(t);
  }
  if (isClaudeCmd(cmd)) {
    const k = out.findIndex((x) => x === '-p' || x === '--print');
    if (k >= 0) {
      const head = out.slice(0, k + 1).join(' ');
      const rest = out.slice(k + 1).join(' ');
      return rest.length > 60 ? `${head} ${rest.slice(0, 60)}…` : `${head} ${rest}`.trim();
    }
  }
  return out.join(' ');
}

function shortCmd(cmd, n = 300) {
  const s = redactCmd(cmd);
  return s.length > n ? s.slice(0, n) + '…' : s;
}

function buildFamilies(stats, envProcs, topN = 8) {
  const fam = classify(stats);
  const pwd = new Map((envProcs || []).map((p) => [p.pid, envOf(p.args, 'PWD')]));
  const out = FAMILIES.map((f) => ({ id: f.id, label: f.label, count: 0, cpuPct: 0, rssBytes: 0, top: [] }));
  const idx = new Map(out.map((f) => [f.id, f]));
  for (const p of stats) {
    const f = idx.get(fam.get(p.pid));
    if (!f) continue;
    f.count++;
    f.cpuPct += p.cpuPct;
    f.rssBytes += p.rssBytes;
    f.top.push({ pid: p.pid, cpuPct: p.cpuPct, rssBytes: p.rssBytes, elapsedMs: p.elapsedMs, cmd: shortCmd(p.cmd), cwd: pwd.get(p.pid) || null });
  }
  for (const f of out) {
    f.cpuPct = Math.round(f.cpuPct * 10) / 10;
    f.top.sort((a, b) => b.cpuPct - a.cpuPct || b.rssBytes - a.rssBytes);
    f.top = f.top.slice(0, topN);
  }
  return out;
}

// --- orphans (read-only information) -----------------------------------------------

function selfChain(procs, selfPid) {
  const by = new Map(procs.map((p) => [p.pid, p]));
  const chain = new Set([selfPid]);
  let x = by.get(selfPid);
  while (x && x.ppid && !chain.has(x.ppid)) {
    chain.add(x.ppid);
    x = by.get(x.ppid);
  }
  return chain;
}

/**
 * Does any token of this process (argv or environment value) or its PWD touch
 * a protected path? Tokens are `NAME=value` or plain argv words; only the
 * absolute-path parts are checked, lexically and through symlinks.
 */
function touchesProtected(args, isProtected) {
  if (!isProtected) return false;
  for (const a of args || []) {
    const eq = a.indexOf('=');
    const vals = [a, eq > 0 ? a.slice(eq + 1) : null];
    for (const v of vals) {
      if (!v) continue;
      for (const part of v.split(':')) {
        if (part.startsWith('/') && isProtected(part)) return true;
      }
    }
  }
  return false;
}

/**
 * Pure: processes that carry the HERDR_PANE_ID of a pane herdr no longer lists.
 * `paneIds` null (herdr unavailable) -> no orphans (never "all of them").
 * -> {orphans: flat list (50 largest), groups: per dead pane}
 */
function findOrphans({ stats, envProcs, paneIds, now, selfPid = process.pid, isProtected, flatCap = 50 }) {
  if (!paneIds || !envProcs || !stats) return { orphans: [], groups: [] };
  const st = new Map(stats.map((p) => [p.pid, p]));
  const chain = selfChain(envProcs, selfPid);
  const all = [];
  const byPane = new Map();
  for (const p of envProcs) {
    const pane = envOf(p.args, 'HERDR_PANE_ID');
    if (!pane || paneIds.has(pane)) continue;
    if (p.argv0 === 'ps' || chain.has(p.pid)) continue; // our own listing / ourselves
    const s = st.get(p.pid);
    if (!s) continue; // exited between the two listings
    const cwd = envOf(p.args, 'PWD');
    const o = {
      pid: p.pid,
      cmd: shortCmd(s.cmd),
      paneId: pane,
      cpuPct: s.cpuPct,
      rssBytes: s.rssBytes,
      startedAt: s.elapsedMs == null ? null : now - s.elapsedMs,
      cwd: cwd || null,
      protected: touchesProtected(p.args, isProtected),
    };
    all.push(o);
    if (!byPane.has(pane)) byPane.set(pane, []);
    byPane.get(pane).push(o);
  }
  const groups = [];
  for (const [paneId, list] of byPane) {
    const prot = list.some((o) => o.protected);
    for (const o of list) o.protected = prot; // protection is by pane group
    list.sort((a, b) => b.rssBytes - a.rssBytes);
    const cwds = [];
    for (const o of list) if (o.cwd && !cwds.includes(o.cwd) && cwds.length < 3) cwds.push(o.cwd);
    groups.push({
      paneId,
      count: list.length,
      cpuPct: Math.round(list.reduce((a, o) => a + o.cpuPct, 0) * 10) / 10,
      rssBytes: list.reduce((a, o) => a + o.rssBytes, 0),
      protected: prot,
      cwds,
      top: list.slice(0, 5).map((o) => ({ pid: o.pid, cmd: o.cmd, cpuPct: o.cpuPct, rssBytes: o.rssBytes, startedAt: o.startedAt, cwd: o.cwd })),
    });
  }
  groups.sort((a, b) => b.rssBytes - a.rssBytes);
  all.sort((a, b) => b.rssBytes - a.rssBytes);
  return { orphans: all.slice(0, flatCap), groups, total: all.length };
}

function freeMod() {
  return require('./free');
}

/** [{pid, argv0, cmd}] from the plain ps listing (no environment). */
function commandsOf(stats) {
  return (stats || []).map((p) => ({ pid: p.pid, argv0: path.basename(p.cmd.split(/\s+/)[0] || ''), cmd: p.cmd }));
}

/**
 * "Is this path inside a protected tree?" with a per-call memo (ps -E carries
 * thousands of path tokens). Inside only: an ancestor such as HOME=/Users/home
 * does not make a process protected.
 */
function memoProtected(deps) {
  const memo = new Map();
  return (x) => {
    if (!memo.has(x)) memo.set(x, freeMod().protectedRelation(x, { deps }) === 'inside');
    return memo.get(x);
  };
}

/** -> MachineData (never throws). */
async function collect({ now, deps = {} } = {}) {
  if (now != null && !deps.now) deps = Object.assign({}, deps, { now: () => now });
  const errors = [];
  let h = null;
  try {
    h = await host(deps);
  } catch (e) {
    errors.push('host: ' + e.message);
  }
  let families = [];
  let orphans = [];
  let orphanGroups = [];
  let orphanCount = 0;
  let occupied = null;
  let commands = null;
  try {
    const [ps, paneIds] = await Promise.all([readPs(deps), herdrPaneIds(deps)]);
    const stats = ps.statsText ? parsePsStats(ps.statsText) : null;
    const envProcs = ps.envText ? parsePsEnv(ps.envText) : null;
    commands = stats ? commandsOf(stats) : null;
    if (stats) families = buildFamilies(stats, envProcs);
    else errors.push('ps: ' + (ps.statsError || 'unreadable'));
    if (!paneIds) errors.push('herdr: unavailable, orphans not computed');
    const o = findOrphans({
      stats,
      envProcs,
      paneIds,
      now: nowOf(deps),
      selfPid: deps.selfPid || process.pid,
      isProtected: memoProtected(deps),
    });
    orphans = o.orphans;
    orphanGroups = o.groups;
    // folders live processes stand in (PWD only), for the free catalog's occupancy rule
    const seen = new Set();
    for (const p of envProcs || []) {
      const v = envOf(p.args, 'PWD');
      if (v && v.startsWith('/') && !seen.has(v) && seen.size < 5000) seen.add(v);
    }
    occupied = envProcs ? [...seen] : null;
    orphanCount = o.total || 0;
  } catch (e) {
    errors.push('processes: ' + e.message);
  }
  const out = { host: h, families, orphans, orphanGroups, orphanCount, occupiedCwds: occupied, error: errors.length ? errors.join('; ') : null };
  // the full command list feeds free.catalog's in-use rules; non-enumerable, so it is never
  // serialised to the page or the section cache (a cached section offers no cache/regen items)
  Object.defineProperty(out, 'commands', { value: commands, enumerable: false });
  return out;
}

function appendAction(entry, deps = {}) {
  try {
    const cfg = require('../config');
    const dir = deps.switchHome || cfg.switchHome;
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.appendFileSync(path.join(dir, 'ui-actions.jsonl'), JSON.stringify(entry) + '\n', { mode: 0o600 });
  } catch (_) {
    /* the log must never break an action */
  }
}

module.exports = {
  collect,
  // shared helpers for the other ui collectors
  bin,
  run,
  readPs,
  herdr,
  herdrPaneIds,
  parsePsStats,
  parsePsEnv,
  flag,
  envOf,
  isClaudeCmd,
  childrenMap,
  below,
  etimeToMs,
  appendAction,
  nowOf,
  homeOf,
  DATA_VOLUME,
  SHELLS,
  // pure, for tests
  parseVmStat,
  pressureFromLevel,
  classify,
  buildFamilies,
  findOrphans,
  familyByCmd,
  FAMILIES,
  touchesProtected,
  commandsOf,
  redactCmd,
  shortCmd,
  memoProtected,
};
