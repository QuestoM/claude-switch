'use strict';

/**
 * Every open session on the machine: herdr panes joined with Claude Code's
 * per-process `sessions/<pid>.json` files (shared config dir and each env),
 * plus sessions outside herdr (headless `claude -p`, the desktop app's, any
 * other live sessions file). CPU and memory are sums over each session's
 * process tree; context and dollars come from the COFOUNDER sensor when it is
 * reachable, else from the transcript tail.
 *
 * closeCheck is the pane-close gate of SPEC section 6, pure; closePane
 * re-collects fresh, re-checks, then closes (the workspace when the pane is
 * alone in it, as COFOUNDER's herd.close does).
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const cfg = require('../config');
const machine = require('./machine');

const { herdr, readPs, parsePsStats, parsePsEnv, flag, envOf, isClaudeCmd, childrenMap, below, nowOf } = machine;

const TAIL_BYTES = 512 * 1024;
const STATUSES = new Set(['working', 'idle', 'done', 'blocked']);

function freeMod() {
  return require('./free');
}

function homeOf(deps) {
  return (deps && deps.home) || os.homedir();
}

function configDirs(deps = {}) {
  const f = deps.fs || fs;
  const home = homeOf(deps);
  const out = [{ dir: path.join(home, '.claude'), env: null }];
  try {
    for (const e of f.readdirSync(path.join(home, '.claude-envs')).sort()) {
      const d = path.join(home, '.claude-envs', e);
      try {
        if (f.statSync(d).isDirectory()) out.push({ dir: d, env: e });
      } catch (_) {
        /* skip */
      }
    }
  } catch (_) {
    /* no envs */
  }
  return out;
}

/** Live sessions files: [{pid, sessionId, cwd, ..., configDir, env}] (alive filter when given). */
function readSessionFiles(deps = {}, alivePids = null) {
  const f = deps.fs || fs;
  const out = [];
  for (const c of configDirs(deps)) {
    const sd = path.join(c.dir, 'sessions');
    let names = [];
    try {
      names = f.readdirSync(sd);
    } catch (_) {
      continue;
    }
    for (const n of names) {
      if (!/^\d+\.json$/.test(n)) continue;
      try {
        const j = JSON.parse(f.readFileSync(path.join(sd, n), 'utf8'));
        if (!j || !Number.isInteger(j.pid)) continue;
        if (alivePids && !alivePids.has(j.pid)) continue;
        out.push(Object.assign({}, j, { configDir: c.dir, env: c.env }));
      } catch (_) {
        /* torn or foreign file */
      }
    }
  }
  return out;
}

// --- team and jobs (port of pane_events.team_and_jobs) ------------------------------

/**
 * (teammates, jobs) of one pane off one `ps -E -axww -o pid=,ppid=,command=`
 * listing. Pure.
 */
function teamAndJobs(paneId, sessionIds, psText) {
  const procs = parsePsEnv(psText);
  const byPid = new Map(procs.map((p) => [p.pid, p]));
  const tag = `HERDR_PANE_ID=${paneId}`;
  const sids = new Set((sessionIds || []).filter(Boolean).map(String));
  const kids = childrenMap(procs);
  const mine = procs.filter((p) => p.args.includes(tag));
  const team = procs
    .filter((p) => {
      const ps = flag(p.args, '--parent-session-id');
      return (ps != null && sids.has(ps)) || (p.args.includes(tag) && ps);
    })
    .map((p) => p.pid)
    .sort((a, b) => a - b);
  const leads = mine.filter((p) => p.argv0 === 'claude' && !flag(p.args, '--parent-session-id')).map((p) => p.pid);
  const skip = new Set([...below(kids, team), ...leads]);
  for (const lead of leads) {
    let x = (byPid.get(lead) || {}).ppid;
    while (x && byPid.has(x) && !skip.has(x)) {
      skip.add(x);
      x = byPid.get(x).ppid;
    }
    for (const k of kids.get(lead) || []) {
      if (!byPid.get(k).args.some((a) => a.includes('shell-snapshots'))) for (const y of below(kids, [k])) skip.add(y);
    }
  }
  const jobs = mine
    .filter((p) => !skip.has(p.pid) && p.argv0 !== 'ps')
    .map((p) => p.pid)
    .sort((a, b) => a - b);
  return { team, jobs };
}

// --- close gate ------------------------------------------------------------------------

/**
 * SPEC section 6, "A pane may be closed only when". Pure.
 *   ctx.selfPane      pane id the panel runs in
 *   ctx.confirmLimit  undefined: for display (a limit hold only sets
 *                     needsLimitConfirm); false: acting without the second
 *                     confirmation (refused); true: confirmed.
 */
function closeCheck(session, ctx = {}) {
  const s = session || {};
  const reasons = [];
  const holds = s.holds || { team: 0, jobs: 0, limit: null, known: false };
  if (s.kind !== 'herdr') reasons.push('לא חלונית herdr: אפשר לסגור רק חלונית');
  if (s.status === 'working') reasons.push('הסשן עובד עכשיו');
  else if (s.status === 'blocked') reasons.push('ממתין לתשובה על שאלת הרשאה');
  else if (s.status !== 'idle' && s.status !== 'done') reasons.push('מצב הסשן לא ידוע');
  if (!holds.known) reasons.push(holds.reason || 'רשימת התהליכים לא נקראה: לא ידוע אם רצות תחתיו עבודות');
  if (holds.team > 0) reasons.push(`מוביל צוות של ${holds.team}`);
  if (holds.jobs > 0) reasons.push(`${holds.jobs} עבודות רקע רצות תחתיו`);
  if (s.protected) reasons.push('התיקייה בתוך neocortex - מוגן');
  if (s.self || (ctx.selfPane && s.id === ctx.selfPane)) reasons.push('זו החלונית שהפאנל עצמו רץ בה');
  const needsLimitConfirm = !!holds.limit;
  if (needsLimitConfirm && ctx.confirmLimit === false) reasons.push(`ממתין לאיפוס מכסה (${holds.limit}): נדרש אישור שני`);
  return { allowed: reasons.length === 0, reasons, needsLimitConfirm };
}

// --- context from the transcript ---------------------------------------------------------

const transcriptCache = new Map();

function projectKey(cwd) {
  return String(cwd || '').replace(/[^a-zA-Z0-9]/g, '-');
}

function transcriptPath(sessionId, cwd, configDir, deps = {}) {
  const f = deps.fs || fs;
  if (!sessionId) return null;
  const ck = configDir + '|' + sessionId;
  if (transcriptCache.has(ck)) {
    const hit = transcriptCache.get(ck);
    if (hit && f.existsSync(hit)) return hit;
  }
  const projects = path.join(configDir, 'projects');
  if (cwd) {
    const p = path.join(projects, projectKey(cwd), `${sessionId}.jsonl`);
    if (f.existsSync(p)) {
      transcriptCache.set(ck, p);
      return p;
    }
  }
  let dirs = [];
  try {
    dirs = f.readdirSync(projects);
  } catch (_) {
    return null;
  }
  for (const d of dirs) {
    const p = path.join(projects, d, `${sessionId}.jsonl`);
    if (f.existsSync(p)) {
      transcriptCache.set(ck, p);
      return p;
    }
  }
  transcriptCache.set(ck, null);
  return null;
}

function readTail(file, bytes, f) {
  const fd = f.openSync(file, 'r');
  try {
    const size = f.fstatSync(fd).size;
    const len = Math.min(size, bytes);
    const buf = Buffer.alloc(len);
    f.readSync(fd, buf, 0, len, size - len);
    let text = buf.toString('utf8');
    if (len < size) text = text.slice(text.indexOf('\n') + 1);
    return text;
  } finally {
    f.closeSync(fd);
  }
}

/** Context window as an inference: 1M when the model says [1m] or tokens exceed 200k. */
function windowFor(model, tokens) {
  if ((model && /\[1m\]$/i.test(model)) || tokens > 200000) return 1000000;
  return 200000;
}

/** Last assistant usage in a transcript tail -> {tokens, model, at, mtime} or null. Pure on text. */
function contextFromText(text) {
  const lines = String(text || '').split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const ln = lines[i];
    if (!ln.includes('"assistant"') || !ln.includes('"usage"')) continue;
    let r;
    try {
      r = JSON.parse(ln);
    } catch (_) {
      continue;
    }
    if (!r || r.type !== 'assistant' || !r.message || !r.message.usage) continue;
    if (r.message.model === '<synthetic>') continue;
    const u = r.message.usage;
    const tokens = (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
    const at = r.timestamp ? Date.parse(r.timestamp) : null;
    return { tokens, model: r.message.model || null, at: Number.isFinite(at) ? at : null };
  }
  return null;
}

function transcriptContext(file, deps = {}) {
  const f = deps.fs || fs;
  try {
    const st = f.statSync(file);
    const c = contextFromText(readTail(file, TAIL_BYTES, f));
    return c ? Object.assign(c, { mtime: st.mtimeMs }) : { tokens: null, model: null, at: null, mtime: st.mtimeMs };
  } catch (_) {
    return null;
  }
}

// --- sensor ------------------------------------------------------------------------------

function cofounderOf(deps) {
  if (deps && deps.cofounder !== undefined) return deps.cofounder;
  try {
    return require('./cofounder');
  } catch (_) {
    return null;
  }
}

async function sensorPanes(deps = {}) {
  const cf = cofounderOf(deps);
  if (!cf || typeof cf.call !== 'function') return { panes: null, error: null };
  try {
    if (typeof cf.available === 'function' && !cf.available()) return { panes: null, error: null };
    const r = await cf.call('sessions', [], { timeoutMs: deps.sensorTimeoutMs || 4000, deps });
    if (!r || r.ok === false || !Array.isArray(r.panes)) return { panes: null, error: (r && r.error) || 'sensor feed failed' };
    return { panes: new Map(r.panes.map((p) => [String(p.pane), p])), error: null };
  } catch (e) {
    return { panes: null, error: String(e.message || e) };
  }
}

// --- helpers --------------------------------------------------------------------------------

function activeLabel(deps = {}) {
  const f = deps.fs || fs;
  try {
    const j = JSON.parse(f.readFileSync(deps.activeFile || cfg.activeFile, 'utf8'));
    return (j && (j.activeId || j.id)) || null;
  } catch (_) {
    return null;
  }
}

function loginOf({ sensor, envArgs, file, home, shared }) {
  if (sensor && sensor.env) {
    const e = String(sensor.env);
    return e === 'shared' ? { id: 'shared', label: shared || 'shared', provenance: 'sensor' } : { id: `env:${e}`, label: e, provenance: 'sensor' };
  }
  if (envArgs) {
    const d = envOf(envArgs, 'CLAUDE_CONFIG_DIR');
    if (d) {
      const m = path.resolve(d).match(new RegExp('^' + home.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '/\\.claude-envs/([^/]+)$'));
      if (m) return { id: `env:${m[1]}`, label: m[1], provenance: 'process_env' };
      if (path.resolve(d) === path.join(home, '.claude')) return { id: 'shared', label: shared || 'shared', provenance: 'process_env' };
      return { id: `dir:${d}`, label: path.basename(d), provenance: 'process_env' };
    }
    return { id: 'shared', label: shared || 'shared', provenance: 'default' };
  }
  if (file && file.env) return { id: `env:${file.env}`, label: file.env, provenance: 'process_env' };
  if (file) return { id: 'shared', label: shared || 'shared', provenance: 'default' };
  return { id: null, label: null, provenance: 'unknown' };
}

function projectOf(cwd, deps = {}) {
  if (!cwd) return null;
  const free = freeMod();
  if (free.isProtected(cwd, { deps })) return 'neocortex';
  const f = deps.fs || fs;
  const home = homeOf(deps);
  let d = path.resolve(cwd);
  while (d && d !== '/' && d.startsWith(home + '/')) {
    try {
      f.lstatSync(path.join(d, '.git'));
      return path.basename(d);
    } catch (_) {
      d = path.dirname(d);
    }
  }
  return path.basename(path.resolve(cwd));
}

function sidsFromArgs(args) {
  const out = [];
  for (const k of ['--resume', '--session-id', '-r']) {
    const v = flag(args || [], k);
    if (v && /^[0-9a-f-]{36}$/i.test(v)) out.push(v);
  }
  return out;
}

function isHeadlessCmd(cmd) {
  const t = String(cmd || '').split(/\s+/);
  return t.includes('-p') || t.includes('--print');
}

// --- collect ------------------------------------------------------------------------------

/** -> SessionsData (never throws). */
async function collect({ now, deps = {} } = {}) {
  if (now != null && !deps.now) deps = Object.assign({}, deps, { now: () => now });
  const t = nowOf(deps);
  const home = homeOf(deps);
  const selfPane = deps.selfPane !== undefined ? deps.selfPane : process.env.HERDR_PANE_ID || null;
  const selfPid = deps.selfPid || process.pid;
  const errors = [];

  const [ag, ps, sensor] = await Promise.all([herdr(['agent', 'list'], deps), readPs(deps), sensorPanes(deps)]);
  const agents = ag.ok && ag.result && Array.isArray(ag.result.agents) ? ag.result.agents : null;
  if (!agents) errors.push('herdr: ' + (ag.error || 'unavailable'));
  if (sensor.error) errors.push('sensor: ' + sensor.error);
  const stats = ps.statsText ? parsePsStats(ps.statsText) : null;
  const envProcs = ps.envText ? parsePsEnv(ps.envText) : null;
  if (!stats) errors.push('ps: ' + (ps.statsError || 'unreadable'));
  if (!envProcs) errors.push('ps -E: ' + (ps.envError || 'unreadable'));

  const byStat = new Map((stats || []).map((p) => [p.pid, p]));
  const byEnv = new Map((envProcs || []).map((p) => [p.pid, p]));
  const kids = childrenMap(stats || envProcs || []);
  const paneOfPid = new Map();
  const tagged = new Map(); // pane -> [pid]
  for (const p of envProcs || []) {
    const pane = envOf(p.args, 'HERDR_PANE_ID');
    if (!pane) continue;
    paneOfPid.set(p.pid, pane);
    if (!tagged.has(pane)) tagged.set(pane, []);
    tagged.get(pane).push(p.pid);
  }
  const files = readSessionFiles(deps, stats ? new Set(stats.map((p) => p.pid)) : null);
  const used = new Set();
  const shared = activeLabel(deps);
  const sessions = [];
  const isProt = machine.memoProtected(deps);

  const treeOf = (rootPids) => {
    const set = new Set();
    for (const r of rootPids) for (const x of below(kids, [r])) set.add(x);
    let cpu = 0;
    let rss = 0;
    let n = 0;
    for (const x of set) {
      const s = byStat.get(x);
      if (!s) continue;
      cpu += s.cpuPct;
      rss += s.rssBytes;
      n++;
    }
    return { pids: set, cpuPct: Math.round(cpu * 10) / 10, rssBytes: rss, procCount: n };
  };

  const build = ({ id, kind, agentName, status, name, title, cwd, file, pid, pane, agentRow }) => {
    const sens = pane && sensor.panes ? sensor.panes.get(pane) || null : null;
    const envArgs = pid && byEnv.has(pid) ? byEnv.get(pid).args : null;
    const statCmd = pid && byStat.has(pid) ? byStat.get(pid).cmd : '';
    const argTokens = statCmd.split(/\s+/);
    const sessionId = (file && file.sessionId) || (sens && sens.sid) || sidsFromArgs(argTokens)[0] || null;
    const roots = pid ? [pid] : [];
    if (pane && tagged.has(pane)) roots.push(...tagged.get(pane));
    const tree = treeOf(roots);
    let holds;
    if (ps.envText) {
      const sids = [sessionId, sens && sens.sid, ...sidsFromArgs(argTokens)].filter(Boolean);
      // every session file whose process sits in this pane's tree names an id teammates may point at
      for (const fl of files) if (fl.sessionId && tree.pids.has(fl.pid) && !sids.includes(fl.sessionId)) sids.push(fl.sessionId);
      if (pane) {
        const tj = teamAndJobs(pane, sids, ps.envText);
        const isClaude = (agentName || 'claude') === 'claude';
        holds = { team: tj.team.length, jobs: tj.jobs.length, limit: (sens && sens.limit_hold) || null, known: true };
        if (isClaude && !sids.length) {
          // teammates are found only through --parent-session-id: without an id the team cannot be ruled out
          holds.known = false;
          holds.reason = 'מזהה הסשן לא ידוע, ולכן אי אפשר לדעת אם יש לו צוות';
        }
      } else {
        const team = (envProcs || []).filter((p) => sids.includes(flag(p.args, '--parent-session-id'))).length;
        holds = { team, jobs: 0, limit: null, known: true };
      }
    } else {
      holds = { team: 0, jobs: 0, limit: (sens && sens.limit_hold) || null, known: false };
    }
    let model = (sens && sens.served) || null;
    let context = null;
    let lastActivityAt = null;
    if (sens && sens.context && typeof sens.context.tokens === 'number') {
      context = {
        tokens: sens.context.tokens,
        window: sens.context.window || null,
        percent: sens.context.percent != null ? sens.context.percent : null,
        provenance: 'sensor',
        at: sens.measured_at || sens.last_ts || t,
      };
      lastActivityAt = sens.last_ts || null;
    }
    if (file && file.configDir && sessionId && (!context || !model)) {
      const tp = transcriptPath(sessionId, file.cwd || cwd, file.configDir, deps);
      const tc = tp ? transcriptContext(tp, deps) : null;
      if (tc) {
        if (!model) model = tc.model;
        if (!context && tc.tokens != null) {
          const argModel = flag(argTokens, '--model');
          const win = windowFor(argModel || tc.model, tc.tokens);
          context = { tokens: tc.tokens, window: win, percent: Math.round((tc.tokens / win) * 1000) / 10, provenance: 'transcript', at: tc.at || tc.mtime };
        }
        lastActivityAt = Math.max(lastActivityAt || 0, tc.mtime || 0) || null;
      }
    }
    if (!model) model = flag(argTokens, '--model');
    if (file) lastActivityAt = Math.max(lastActivityAt || 0, file.statusUpdatedAt || file.updatedAt || 0) || null;
    const startedAt = (file && file.startedAt) || (pid && byStat.has(pid) && byStat.get(pid).elapsedMs != null ? t - byStat.get(pid).elapsedMs : null);
    const free = freeMod();
    const cwds = [cwd, file && file.cwd, agentRow && agentRow.foreground_cwd].filter(Boolean);
    // protected when any folder it names, or any process of its tree (PWD, argv, env values), touches a protected path
    const prot = cwds.some((c) => free.isProtected(c, { deps })) || [...tree.pids].some((x) => byEnv.has(x) && machine.touchesProtected(byEnv.get(x).args, isProt));
    const s = {
      id,
      kind,
      agent: agentName || 'claude',
      status,
      name: name || null,
      title: title || null,
      cwd: cwd || (file && file.cwd) || null,
      project: null,
      sessionId,
      pid: pid || null,
      login: loginOf({ sensor: sens, envArgs, file, home, shared }),
      model: model || null,
      context,
      usd: sens && typeof sens.usd === 'number' ? sens.usd : null,
      cpuPct: tree.cpuPct,
      rssBytes: tree.rssBytes,
      procCount: tree.procCount,
      startedAt,
      lastActivityAt,
      holds,
      protected: prot,
      focused: !!(agentRow && agentRow.focused),
      self: (selfPane && pane === selfPane) || tree.pids.has(selfPid),
      close: null,
    };
    s.project = projectOf(s.cwd, deps);
    if (file && file.entrypoint) s.entrypoint = file.entrypoint;
    if (sens && sens.opened_by) s.openedBy = sens.opened_by;
    s.close = closeCheck(s, { selfPane });
    return s;
  };

  // 1. herdr panes
  for (const a of agents || []) {
    const pane = String(a.pane_id);
    let file = files.find((x) => !used.has(x) && paneOfPid.get(x.pid) === pane && !flag((byEnv.get(x.pid) || { args: [] }).args, '--parent-session-id'));
    if (!file && a.agent === 'claude') {
      // cwd fallback, only for files whose process the ps -E listing could not read at all
      file = files.find((x) => !used.has(x) && !byEnv.has(x.pid) && x.cwd && a.cwd && path.resolve(x.cwd) === path.resolve(a.cwd));
    }
    if (file) used.add(file);
    for (const x of files) if (paneOfPid.get(x.pid) === pane) used.add(x); // teammates' files belong to this pane
    let pid = file ? file.pid : null;
    if (!pid && tagged.has(pane)) {
      const lead = tagged.get(pane).map((x) => byEnv.get(x)).find((p) => p && p.argv0 === (a.agent || 'claude') && !flag(p.args, '--parent-session-id'));
      pid = lead ? lead.pid : null;
    }
    const st = STATUSES.has(a.agent_status) ? a.agent_status : 'unknown';
    sessions.push(
      build({
        id: pane,
        kind: 'herdr',
        agentName: a.agent || null,
        status: st,
        name: (file && file.name) || a.name || null,
        title: a.terminal_title_stripped || a.terminal_title || null,
        cwd: a.cwd || (file && file.cwd) || null,
        file,
        pid,
        pane,
        agentRow: a,
      })
    );
  }

  // 2. live sessions files outside herdr
  const livePanes = new Set((agents || []).map((a) => String(a.pane_id)));
  for (const file of files) {
    if (used.has(file)) continue;
    const pane = paneOfPid.get(file.pid);
    if (pane && livePanes.has(pane)) continue;
    used.add(file);
    const cmd = (byStat.get(file.pid) || {}).cmd || '';
    const kind = file.entrypoint === 'claude-desktop' ? 'desktop' : isHeadlessCmd(cmd) ? 'headless' : 'other';
    const st = file.status === 'busy' ? 'working' : file.status === 'idle' ? 'idle' : file.status === 'waiting' ? 'blocked' : kind === 'headless' ? 'working' : 'unknown';
    sessions.push(build({ id: `pid:${file.pid}`, kind, agentName: 'claude', status: st, name: file.name || null, title: null, cwd: file.cwd || null, file, pid: file.pid, pane: null }));
  }

  // 3. headless `claude -p` processes without a sessions file and outside live panes
  const filePids = new Set(files.map((x) => x.pid));
  for (const p of stats || []) {
    if (filePids.has(p.pid) || !isClaudeCmd(p.cmd) || !isHeadlessCmd(p.cmd)) continue;
    const pane = paneOfPid.get(p.pid);
    if (pane && livePanes.has(pane)) continue;
    const parent = byStat.get(p.ppid);
    if (parent && isClaudeCmd(parent.cmd)) continue; // a child of a session, counted in its tree
    const pwd = byEnv.has(p.pid) ? envOf(byEnv.get(p.pid).args, 'PWD') : null;
    sessions.push(build({ id: `pid:${p.pid}`, kind: 'headless', agentName: 'claude', status: 'working', name: null, title: machine.redactCmd(p.cmd), cwd: pwd, file: null, pid: p.pid, pane: null }));
  }

  sessions.sort((a, b) => b.cpuPct - a.cpuPct);
  const totals = sessions.reduce((acc, s) => ({ cpuPct: Math.round((acc.cpuPct + s.cpuPct) * 10) / 10, rssBytes: acc.rssBytes + s.rssBytes, count: acc.count + 1 }), { cpuPct: 0, rssBytes: 0, count: 0 });
  return {
    herdr: { available: !!agents, error: agents ? null : ag.error || 'unavailable' },
    sessions,
    totals,
    sensor: { available: !!sensor.panes, error: sensor.error },
    error: errors.length ? errors.join('; ') : null,
  };
}

// --- actions -----------------------------------------------------------------------------------

const PANE_RE = /^[A-Za-z0-9_-]+:[A-Za-z0-9_-]+$/;

/**
 * Close one pane after a fresh re-collect and re-check. The workspace is
 * closed instead when the pane is alone in it.
 *   -> {ok, error, closed, workspaceClosed}
 */
async function closePane(paneId, { confirmLimit = false, expect = null, deps = {}, _noLog = false } = {}) {
  const res = await (async () => {
    const id = String(paneId || '');
    if (!PANE_RE.test(id)) return { ok: false, error: 'מזהה חלונית לא תקין', closed: null, workspaceClosed: null };
    const selfPane = deps.selfPane !== undefined ? deps.selfPane : process.env.HERDR_PANE_ID || null;
    const data = await collect({ deps });
    if (!data.herdr.available) return { ok: false, error: 'herdr לא זמין', closed: null, workspaceClosed: null };
    const s = data.sessions.find((x) => x.id === id && x.kind === 'herdr');
    if (!s) return { ok: false, error: 'החלונית לא נמצאה ב-herdr', closed: null, workspaceClosed: null };
    const chk = closeCheck(s, { selfPane, confirmLimit: !!confirmLimit });
    if (!chk.allowed) return { ok: false, error: chk.reasons.join('; '), closed: null, workspaceClosed: null };
    if (expect && typeof expect === 'object') {
      // bound to what the dialog displayed: the same folder and the same session
      const changed = ('cwd' in expect && (expect.cwd || null) !== (s.cwd || null)) || ('sessionId' in expect && (expect.sessionId || null) !== (s.sessionId || null));
      if (changed) return { ok: false, error: 'החלונית השתנתה מאז שהוצגה; רענן ונסה שוב', closed: null, workspaceClosed: null };
    }
    const info = await herdr(['pane', 'get', id], deps);
    const paneInfo = info.ok && info.result ? info.result.pane || info.result : null;
    const wid = (paneInfo && paneInfo.workspace_id) || id.split(':')[0];
    const listed = await herdr(['pane', 'list', '--workspace', wid], deps);
    const panes = listed.ok && listed.result && Array.isArray(listed.result.panes) ? listed.result.panes : null;
    if (!panes) return { ok: false, error: 'רשימת החלוניות בשורה לא נקראה', closed: null, workspaceClosed: null };
    let alone = panes.length === 1 && String(panes[0].pane_id) === id;
    if (alone) {
      // close the whole workspace only when a fresh listing and the workspace's own counts
      // establish it holds exactly this one pane across all its tabs; otherwise close the pane
      const [again, ws] = await Promise.all([herdr(['pane', 'list', '--workspace', wid], deps), herdr(['workspace', 'get', wid], deps)]);
      const p2 = again.ok && again.result && Array.isArray(again.result.panes) ? again.result.panes : null;
      const w = ws.ok && ws.result ? ws.result.workspace || ws.result : null;
      alone = !!(p2 && p2.length === 1 && String(p2[0].pane_id) === id && w && w.pane_count === 1);
    }
    const r = alone ? await herdr(['workspace', 'close', wid], deps) : await herdr(['pane', 'close', id], deps);
    if (!r.ok) return { ok: false, error: r.error || 'הסגירה נכשלה', closed: null, workspaceClosed: null };
    return { ok: true, error: null, closed: id, workspaceClosed: alone ? wid : null, title: s.title, cwd: s.cwd };
  })();
  if (!_noLog) {
    machine.appendAction({ at: nowOf(deps), verb: 'close_pane', target: String(paneId), bytes: null, outcome: res.ok ? 'closed' : 'refused', error: res.error, workspaceClosed: res.workspaceClosed }, deps);
  }
  return res;
}

/** Focus a pane in herdr. -> {ok, error} */
async function focusPane(paneId, { deps = {} } = {}) {
  const id = String(paneId || '');
  if (!PANE_RE.test(id)) return { ok: false, error: 'מזהה חלונית לא תקין' };
  const r = await herdr(['agent', 'focus', id], deps);
  if (r.ok) return { ok: true, error: null };
  const w = await herdr(['workspace', 'focus', id.split(':')[0]], deps);
  return w.ok ? { ok: true, error: null } : { ok: false, error: r.error || w.error || 'focus failed' };
}

module.exports = {
  collect,
  closeCheck,
  closePane,
  focusPane,
  teamAndJobs,
  // helpers / pure, for tests and the other collectors
  readSessionFiles,
  configDirs,
  contextFromText,
  windowFor,
  projectKey,
  isHeadlessCmd,
};
