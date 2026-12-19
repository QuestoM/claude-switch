'use strict';

/**
 * The policy tick and the route readers (SPEC 12.4, docs/policy-contract.md 4).
 *
 *   inputs({now, deps})        -> {homes, parked}   from accounts.collect()
 *   tick({now, dryRun, deps})  measure what is due, probe at most one home,
 *                              decide, write route.json, log, alert
 *   readRoute({now, deps})     -> {route, fresh, ageMs, error}
 *   resolve(need, {now, deps}) -> {home, dir, email, source, why}   never throws
 *
 * The tick never rewrites a login, never refreshes a Keychain token (only a
 * probe lets a home's own CLI do that) and never prints or logs a token.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const childProcess = require('child_process');
const cfg = require('./config');
const util = require('./util');
const policy = require('./policy');

const MIN = 60 * 1000;
const H = 60 * MIN;
const ROUTE_FRESH_MS = 20 * MIN;
// A probe can take 2 minutes: a lock with a live pid is stale only after 15.
const LOCK_STALE_MS = 15 * MIN;
const PROBE_MIN_INTERVAL_MS = 6 * H;
const ALERT_TIMEOUT_MS = 20 * 1000;

const routeFile = () => path.join(cfg.switchHome, 'route.json');
const lockFile = () => path.join(cfg.switchHome, 'policy.lock');
const stateFile = () => path.join(cfg.switchHome, 'policy-state.json');

const KIND = { weekly_all: 'weekly', 'weekly_scoped:fable': 'fableWindow', five_hour: 'fiveHour' };

function readJson(file, fsx = fs) {
  try {
    return JSON.parse(fsx.readFileSync(file, 'utf8'));
  } catch (_) {
    return null;
  }
}

function userConfig(deps) {
  if (deps && deps.config) return deps.config;
  try {
    return cfg.config() || {};
  } catch (_) {
    return {};
  }
}

/** The policy's tunables: DEFAULTS, overridden by config.json `policy`. */
function policyConfig(deps) {
  const p = (userConfig(deps).policy || {});
  const out = Object.assign({}, policy.DEFAULTS, { probeMinIntervalMs: PROBE_MIN_INTERVAL_MS, alertCommand: null });
  for (const k of ['floorPct', 'freshMs', 'loginMarginMs', 'probeMinIntervalMs']) if (typeof p[k] === 'number' && Number.isFinite(p[k])) out[k] = p[k];
  if (Array.isArray(p.alertCommand) && p.alertCommand.length && p.alertCommand.every((x) => typeof x === 'string')) out.alertCommand = p.alertCommand.slice();
  return out;
}

function accountsMod(deps) {
  return (deps && deps.accounts) || require('./ui/accounts');
}

function isUuid(s) {
  return typeof s === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);
}

/** The login id a reading's `via` names, or null when it names none. */
function viaLogin(via) {
  const v = String(via || '');
  let m = v.match(/^cofounder:(\S+)/);
  if (m) return m[1] === 'shared' ? 'shared' : `env:${m[1]}`;
  m = v.match(/^(vault:[^\s(]+)/);
  if (m) return m[1];
  m = v.match(/^(shared|env:[^\s(]+)/);
  if (m) return m[1];
  return null;
}

function heDate(ms) {
  return policy.ddmm(ms);
}

// --- inputs ----------------------------------------------------------------------

/**
 * Homes and parked vault accounts from accounts.collect(). Only measured
 * readings of the home's own account count, and only while fresh and before
 * their reset; a status-line sample or an estimate never does.
 */
async function inputs({ now = Date.now(), deps = {} } = {}) {
  const conf = policyConfig(deps);
  const homesCfg = userConfig(deps).homes || {};
  const data = deps.data || (await accountsMod(deps).collect({ now, deps: deps.accountsDeps, forPolicy: true }));
  const homeDir = (deps.accountsDeps && deps.accountsDeps.home) || deps.home || os.homedir();
  const accts = (data && Array.isArray(data.accounts)) ? data.accounts : [];

  const owner = new Map(); // login id -> account key
  for (const a of accts) for (const l of a.logins || []) owner.set(l.id, a.key);

  const homes = [];
  const parked = [];
  for (const a of accts) {
    const logins = a.logins || [];
    const homeLogins = logins.filter((l) => l.kind === 'shared' || l.kind === 'env');
    // Raw measured readings (forPolicy), else the merged windows' measured ones.
    const raw = Array.isArray(a.measured)
      ? a.measured
      : (a.windows || []).filter((w) => w.provenance === 'measured' && w.expired !== true && w.percent != null);
    const own = raw.filter((r) => {
      const id = viaLogin(r.via);
      return !(id && owner.has(id) && owner.get(id) !== a.key);
    });
    const latest = {};
    const lastRaw = {};
    for (const r of own) {
      const slot = KIND[r.kind];
      if (!slot) continue;
      if (!lastRaw[slot] || (r.at || 0) > (lastRaw[slot].at || 0)) lastRaw[slot] = r;
      const u = policy.usable(r, now, conf.freshMs);
      if (u && (!latest[slot] || u.at > latest[slot].at)) latest[slot] = u;
    }
    for (const l of homeLogins) {
      const name = l.kind === 'shared' ? 'shared' : l.id.replace(/^env:/, '');
      const hl = (a.homeLogins || []).find((x) => x.id === l.id) || null;
      const role = homesCfg[name] || {};
      const realDir = l.kind === 'shared' ? path.join(homeDir, '.claude') : (hl && hl.dir) || path.join(homeDir, '.claude-envs', name);
      homes.push({
        home: name,
        dir: l.kind === 'shared' ? null : realDir,
        configDir: realDir,
        loginId: l.id,
        accountKey: isUuid(a.key) ? a.key : null,
        email: a.email || null,
        roles: { main: role.main !== false, fable: role.fable !== false },
        loginState: l.state || 'unknown',
        loginExpiresAt: typeof l.loginExpiresAt === 'number' ? l.loginExpiresAt : null,
        accessExpiresAt: typeof l.accessExpiresAt === 'number' ? l.accessExpiresAt : null,
        weekly: latest.weekly || null,
        fableWindow: latest.fableWindow || null,
        fiveHour: latest.fiveHour || null,
        lastWeekly: lastRaw.weekly ? { percent: lastRaw.weekly.percent, resetsAt: lastRaw.weekly.resetsAt, at: lastRaw.weekly.at } : null,
        measure: a.lastMeasure ? { state: a.lastMeasure.state || null, at: a.lastMeasure.at || null } : null,
        feedKnown: hl ? hl.source === 'cofounder' : false,
        hasRefresh: hl ? hl.hasRefresh === true : null,
      });
    }
    if (!homeLogins.length) {
      for (const l of logins) {
        if (l.kind !== 'vault') continue;
        const w = lastRaw.weekly ? policy.usable(lastRaw.weekly, now, conf.freshMs) : null;
        const bits = [];
        if (l.state === 'invalid') bits.push('כניסה מתה');
        bits.push('אין לו בית (נמצא רק בכספת), לכן לא נבחר');
        if (w) bits.push(`שבועי ${Math.round(w.percent * 10) / 10}%${w.resetsAt != null ? ` מתאפס ${heDate(w.resetsAt)}` : ''}`);
        if (l.state !== 'invalid') bits.push(`\`claude-switch home add ${l.label}\` נותן לו בית`);
        parked.push({ vaultId: l.label, email: a.email || null, accountKey: isUuid(a.key) ? a.key : null, why: bits.join('; ') });
      }
    }
  }
  homes.sort((x, y) => (x.home < y.home ? -1 : x.home > y.home ? 1 : 0));
  parked.sort((x, y) => (x.vaultId < y.vaultId ? -1 : 1));
  return { homes, parked, error: data && data.error ? data.error : null };
}

// --- live sessions -----------------------------------------------------------------

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return !!(e && e.code === 'EPERM');
  }
}

function defaultPsList() {
  const r = childProcess.spawnSync('ps', ['-E', '-axww', '-o', 'pid=,command='], { encoding: 'utf8', timeout: 10000, maxBuffer: 64 * 1024 * 1024 });
  if (r.error || r.status !== 0 || !String(r.stdout || '').trim()) throw new Error(r.error ? r.error.message : `ps exit ${r.status}`);
  return String(r.stdout);
}

/**
 * Claude Code processes from one `ps -E` listing: [{pid, configDir|null}].
 * A Claude process: argv0's basename is `claude`, or a node running Claude
 * Code. Its home: the CLAUDE_CONFIG_DIR in its environment (null = shared).
 * The environment is only matched here, never kept or printed.
 */
function claudeProcesses(text) {
  const out = [];
  for (const line of String(text).split('\n')) {
    const m = line.match(/^\s*(\d+)\s+(\S+)/);
    if (!m) continue;
    const base = m[2].split('/').pop();
    const isClaude = base === 'claude' || (base === 'node' && /@anthropic-ai\/claude-code|claude-code\/cli/.test(line));
    if (!isClaude) continue;
    const all = [...line.matchAll(/(?:^|\s)CLAUDE_CONFIG_DIR=(\S+)/g)];
    out.push({ pid: Number(m[1]), configDir: all.length ? all[all.length - 1][1] : null });
  }
  return out;
}

/**
 * Names of the homes that may have a live session: <dir>/sessions/<pid>.json
 * with a live pid, or a Claude process (headless included) whose environment
 * points at that home. An unreadable process list means every home may.
 */
function defaultLiveHomes(homes, deps = {}) {
  const fsx = deps.fs || fs;
  const alive = deps.pidAlive || pidAlive;
  const out = new Set();
  let procs;
  try {
    procs = claudeProcesses(deps.psList ? deps.psList() : defaultPsList());
  } catch (_) {
    for (const h of homes) out.add(h.home);
    return out;
  }
  for (const h of homes) {
    const mine = procs.filter((p) => p.pid !== process.pid && (h.home === 'shared' ? p.configDir == null : p.configDir === h.configDir));
    if (mine.length) {
      out.add(h.home);
      continue;
    }
    let names = [];
    try {
      names = fsx.readdirSync(path.join(h.configDir, 'sessions'));
    } catch (_) {
      continue;
    }
    for (const n of names) {
      if (!n.endsWith('.json')) continue;
      const j = readJson(path.join(h.configDir, 'sessions', n), fsx);
      const pid = Number((j && j.pid) || n.replace(/\.json$/, ''));
      if (alive(pid)) {
        out.add(h.home);
        break;
      }
    }
  }
  return out;
}

// --- lock and state -------------------------------------------------------------------

function takeLock(deps = {}) {
  const file = lockFile();
  const alive = deps.pidAlive || pidAlive;
  util.ensureDir(cfg.switchHome, 0o700);
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(file, 'wx', 0o600);
      try {
        fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }));
      } finally {
        fs.closeSync(fd);
      }
      return { ok: true };
    } catch (e) {
      if (!e || e.code !== 'EEXIST') return { ok: false, pid: null, error: String((e && e.message) || e) };
    }
    const j = readJson(file);
    let at = j && typeof j.at === 'number' ? j.at : null;
    if (at == null) {
      try {
        at = fs.statSync(file).mtimeMs;
      } catch (_) {
        at = 0;
      }
    }
    const pid = j && Number(j.pid);
    const stale = !pid || !alive(pid) || Date.now() - at > LOCK_STALE_MS;
    if (!stale) return { ok: false, pid };
    try {
      fs.unlinkSync(file);
    } catch (_) {
      /* replaced meanwhile: retry the exclusive create */
    }
  }
  return { ok: false, pid: null, error: 'lock contention' };
}

function releaseLock() {
  const j = readJson(lockFile());
  if (j && Number(j.pid) === process.pid) {
    try {
      fs.unlinkSync(lockFile());
    } catch (_) {
      /* gone */
    }
  }
}

function readState() {
  const s = readJson(stateFile());
  return s && typeof s === 'object' && s.probes && typeof s.probes === 'object' ? s : { probes: {} };
}

// --- probing -------------------------------------------------------------------------

/** Homes a probe may go to now, best first (oldest attempt, then name). */
function probeDue(homes, { now, state, live, conf }) {
  return homes
    .filter((h) => {
      if (h.loginState !== 'expired' || h.hasRefresh !== true) return false;
      if (h.loginExpiresAt != null && h.loginExpiresAt <= now) return false;
      if (h.weekly) return false; // already known: a probe would buy nothing
      if (live.has(h.home)) return false; // its own CLI keeps the token alive
      const last = state.probes[h.home] && state.probes[h.home].at;
      return !(typeof last === 'number' && now - last < conf.probeMinIntervalMs);
    })
    .sort((a, b) => {
      const la = (state.probes[a.home] && state.probes[a.home].at) || 0;
      const lb = (state.probes[b.home] && state.probes[b.home].at) || 0;
      return la - lb || (a.home < b.home ? -1 : 1);
    });
}

async function runProbe(h, { now, deps }) {
  const acc = accountsMod(deps);
  const t0 = Date.now();
  if (h.feedKnown) {
    // The feed's probe gets an environment built from scratch too (COFOUNDER sets the dir per login).
    const probeEnv = (acc.probeEnv || require('./ui/accounts').probeEnv)('shared', null, deps.env || process.env);
    const r = await acc.measure(h.loginId, { probe: true, now, deps: deps.accountsDeps, probeEnv });
    const res = r && Array.isArray(r.results) ? r.results[0] : null;
    return { home: h.home, how: 'cofounder', state: res ? res.state : 'unknown', stateReason: res ? res.stateReason || null : (r && r.error) || 'no result', tookMs: Date.now() - t0 };
  }
  const r = await acc.probeHome(h.loginId, { now, deps: deps.accountsDeps });
  return { home: h.home, how: 'native', state: r.state, stateReason: r.stateReason || null, probeOk: !!r.probeOk, probeError: r.probeError || null, tookMs: Date.now() - t0 };
}

// --- alert -----------------------------------------------------------------------------

function runAlert(argv, text, deps = {}) {
  const exec = deps.execFile || childProcess.execFile;
  return new Promise((resolve) => {
    try {
      const child = exec(argv[0], argv.slice(1).concat([text]), { timeout: ALERT_TIMEOUT_MS, encoding: 'utf8' }, (err) => {
        resolve(err ? { ok: false, error: err.killed ? 'timed out after 20 s' : `exit ${err.code != null ? err.code : '?'}: ${String(err.message || '').slice(0, 160)}` } : { ok: true });
      });
      if (child && child.stdin) child.stdin.end();
    } catch (e) {
      resolve({ ok: false, error: String((e && e.message) || e).slice(0, 200) });
    }
  });
}

// --- tick ---------------------------------------------------------------------------------

/**
 * dryRun: read-only. Nothing measured (no network, no usage store write),
 * probed, written, logged or alerted; the would-be route comes back with
 * dryRun: true. dryRun with measure: the same, but due logins are measured
 * first (that writes the usage store).
 */
async function tick({ now = null, dryRun = false, measure = false, deps = {} } = {}) {
  const clock = () => (now != null ? now : deps.clock ? deps.clock() : Date.now());
  const log = deps.log || util.log;
  const out = { ok: true, dryRun: !!dryRun, measuring: !dryRun || !!measure, skipped: null, measured: 0, probe: null, wrote: false, logLine: null, alerted: null, route: null };
  if (!dryRun) {
    const lock = takeLock(deps);
    if (!lock.ok) return Object.assign(out, { skipped: lock.pid ? `another tick holds the lock (pid ${lock.pid})` : `lock: ${lock.error}` });
  }
  try {
    const conf = policyConfig(deps);
    const acc = accountsMod(deps);
    if (out.measuring) {
      try {
        const am = await acc.autoMeasure({ now: clock(), deps: deps.accountsDeps });
        out.measured = am && Array.isArray(am.results) ? am.results.length : 0;
      } catch (e) {
        out.measureError = String((e && e.message) || e);
      }
    }

    let ins = await inputs({ now: clock(), deps });
    const state = readState();
    const live = deps.liveHomes ? new Set(typeof deps.liveHomes === 'function' ? deps.liveHomes(ins.homes) : deps.liveHomes) : defaultLiveHomes(ins.homes, deps);
    const due = probeDue(ins.homes, { now: clock(), state, live, conf });
    if (due.length) {
      const h = due[0];
      if (dryRun) {
        out.probe = { home: h.home, how: h.feedKnown ? 'cofounder' : 'native', wouldProbe: true };
      } else {
        // The attempt is remembered before it runs: a probe that hangs or
        // crashes the tick still counts against the 6-hour interval.
        state.probes[h.home] = { at: clock(), state: 'started' };
        try {
          util.writeJsonLocked(stateFile(), state);
        } catch (_) {
          /* best effort */
        }
        let r;
        try {
          r = await runProbe(h, { now: clock(), deps });
        } catch (e) {
          r = { home: h.home, how: h.feedKnown ? 'cofounder' : 'native', state: 'unknown', stateReason: String((e && e.message) || e) };
        }
        out.probe = r;
        state.probes[h.home] = { at: state.probes[h.home].at, state: r.state, how: r.how, reason: r.stateReason || null };
        try {
          util.writeJsonLocked(stateFile(), state);
        } catch (_) {
          /* best effort */
        }
        log(`policy: probe ${h.home} (${r.how}) -> ${r.state}${r.stateReason ? ` (${r.stateReason})` : ''}`);
        ins = await inputs({ now: clock(), deps });
      }
    }

    const prev = readRoute({ now: clock(), deps }).route;
    const route = policy.decide({ homes: ins.homes, parked: ins.parked, now: clock(), prev, config: conf });
    route.tickAt = clock();
    if (dryRun) route.dryRun = true;
    out.logLine = policy.logLine(prev, route);

    if (!dryRun && route.alert && !route.alert.notifiedAt && conf.alertCommand) {
      const r = await runAlert(conf.alertCommand, route.alert.text, deps);
      route.alert.notifiedAt = clock();
      out.alerted = r;
      if (!r.ok) log(`policy: alert command failed: ${r.error}`);
    }
    if (!dryRun) {
      try {
        util.writeJsonLocked(routeFile(), route);
        out.wrote = true;
      } catch (e) {
        out.writeError = String((e && e.message) || e);
        log(`policy: cannot write route.json: ${out.writeError}`);
      }
      if (out.logLine) log(out.logLine);
    }
    out.route = route;
    return out;
  } finally {
    if (!dryRun) releaseLock();
  }
}

// --- readers -------------------------------------------------------------------------------

function readRoute({ now = Date.now(), deps = {} } = {}) {
  const fsx = deps.fs || fs;
  const file = deps.routeFile || routeFile();
  let raw;
  try {
    raw = fsx.readFileSync(file, 'utf8');
  } catch (e) {
    return { route: null, fresh: false, ageMs: null, error: e && e.code === 'ENOENT' ? 'missing' : 'unreadable' };
  }
  let route;
  try {
    route = JSON.parse(raw);
  } catch (_) {
    return { route: null, fresh: false, ageMs: null, error: 'unreadable' };
  }
  if (!route || typeof route !== 'object' || route.v !== 1) return { route: null, fresh: false, ageMs: null, error: 'unreadable' };
  const ageMs = typeof route.tickAt === 'number' ? now - route.tickAt : null;
  const fresh = ageMs != null && ageMs <= ROUTE_FRESH_MS && ageMs >= -5 * MIN;
  return { route, fresh, ageMs, error: null };
}

function fallback(why) {
  return { home: 'shared', dir: null, email: null, source: 'fallback', why };
}

function resolve(need, { now = Date.now(), deps = {} } = {}) {
  try {
    const fsx = deps.fs || fs;
    const r = readRoute({ now, deps });
    if (!r.route) return fallback(`route.json is ${r.error}; starting on the shared dir`);
    if (!r.fresh) return fallback(`route.json is stale (written ${r.ageMs == null ? 'at an unknown time' : `${Math.round(r.ageMs / MIN)} min ago`}); starting on the shared dir`);
    let ch = need === 'fable' ? r.route.fable : r.route.main;
    let why = need === 'fable' ? `Fable route: ${ch ? ch.rule : ''}` : `main route: ${ch ? ch.rule : ''}`;
    if (need === 'fable' && !ch) {
      ch = r.route.main;
      why = policy.FABLE_NONE;
    }
    if (!ch || !ch.home) return fallback('the route has no main; starting on the shared dir');
    if (ch.home === 'shared') return { home: 'shared', dir: null, email: ch.email || null, source: 'route', why };
    let isDir = false;
    try {
      isDir = !!ch.dir && fsx.statSync(ch.dir).isDirectory();
    } catch (_) {
      isDir = false;
    }
    if (!isDir) return fallback(`home ${ch.home}: its dir ${ch.dir || '(none)'} does not exist; starting on the shared dir`);
    return { home: ch.home, dir: ch.dir, email: ch.email || null, source: 'route', why };
  } catch (e) {
    return fallback(`route could not be read (${String((e && e.message) || e).slice(0, 120)}); starting on the shared dir`);
  }
}

// --- CLI -----------------------------------------------------------------------------------

function statusLines({ now, rr, svc, computed }) {
  const lines = [];
  if (computed) lines.push('אין route.json שמור; זה חישוב של עכשיו מהקריאות השמורות (בלי מדידה), לא נשמר:');
  lines.push(...policy.explain(rr.route || computed));
  if (rr.route) {
    const age = policy.heAge(rr.ageMs);
    lines.push(rr.fresh ? `המסלול טרי: נכתב לפני ${age}.` : `המסלול ישן: נכתב לפני ${age} (יותר מ-20 דקות); עבודה חדשה מתחילה בתיקייה המשותפת. המדיניות לא רצה מאז ${policy.ddmm(rr.route.tickAt)}.`);
  } else {
    lines.push(`אין מסלול (${rr.error === 'missing' ? 'route.json לא קיים' : 'route.json לא קריא'}); עבודה חדשה מתחילה בתיקייה המשותפת.`);
  }
  const mode = svc.mode;
  lines.push(`mode: ${mode == null ? 'לא מוגדר' : mode}`);
  if (mode !== 'route') lines.push('אזהרה: mode אינו "route": הפעולות הישנות (run, watch, use) עדיין מחליפות את הכניסה המשותפת, והמסלול לא חל עליהן.');
  lines.push(svc.installed ? `שירות launchd ${svc.label}: מותקן (${svc.plistPath}).` : `שירות launchd ${svc.label}: לא מותקן.`);
  return lines;
}

async function cli(argv) {
  const sub = argv[0];
  const has = (f) => argv.includes(f);
  const service = require('./policy-service');
  const w = (s) => process.stdout.write(s + '\n');
  if (sub === 'tick') {
    const r = await tick({ dryRun: has('--dry-run'), measure: has('--measure') });
    if (has('--json')) return w(JSON.stringify(r, null, 2));
    if (r.skipped) return w(`policy tick: skipped (${r.skipped})`);
    w(`${r.dryRun ? `DRY RUN (${r.measuring ? 'measured; usage store written; ' : 'read only, from stored readings; '}nothing probed, written, logged or alerted): ` : ''}measured ${r.measured}; probe ${r.probe ? `${r.probe.home} ${r.probe.wouldProbe ? '(would probe)' : r.probe.state}` : 'none'}; ${r.wrote ? 'route.json written' : 'route.json not written'}`);
    if (r.logLine) w(r.logLine);
    for (const l of policy.explain(r.route)) w(l);
    return;
  }
  if (sub === 'status' || sub === 'explain') {
    const now = Date.now();
    const rr = readRoute({ now });
    const svc = Object.assign(service.status({ launchctl: false }), { mode: service.configMode() });
    let computed = null;
    if (!rr.route && sub === 'status') {
      const ins = await inputs({ now });
      computed = policy.decide({ homes: ins.homes, parked: ins.parked, now, config: policyConfig({}) });
      computed.tickAt = now;
    }
    if (has('--json')) return w(JSON.stringify({ route: rr.route, fresh: rr.fresh, ageMs: rr.ageMs, error: rr.error, computed, mode: svc.mode, service: { installed: svc.installed, lastTickAt: rr.route ? rr.route.tickAt : null } }, null, 2));
    if (sub === 'explain') return policy.explain(rr.route).forEach(w);
    return statusLines({ now, rr, svc, computed }).forEach(w);
  }
  if (sub === 'install') return service.install();
  if (sub === 'uninstall') return service.uninstall();
  if (sub === 'service-status') {
    const s = service.status({ launchctl: true });
    return w(`policy service ${s.label}: ${s.installed ? 'installed' : 'not installed'}${s.loaded == null ? '' : s.loaded ? `, loaded${s.state ? ` (${s.state})` : ''}` : ', not loaded'}${s.lastTickAt ? `; last tick ${new Date(s.lastTickAt).toISOString()}` : ''}`);
  }
  process.stderr.write('Usage: claude-switch policy tick [--dry-run [--measure]] [--json] | status [--json] | explain | install | uninstall | service-status\n');
  process.exitCode = 1;
}

function routeCli(argv) {
  const i = argv.indexOf('--need');
  const need = i >= 0 && argv[i + 1] === 'fable' ? 'fable' : 'any';
  const r = resolve(need, { now: Date.now() });
  if (argv.includes('--json')) return process.stdout.write(JSON.stringify(r) + '\n');
  if (r.source === 'fallback') process.stderr.write(`claude-switch route: ${r.why}\n`);
  process.stdout.write(`${r.home}${r.dir ? `\t${r.dir}` : ''}\n`);
}

module.exports = {
  inputs,
  tick,
  readRoute,
  resolve,
  cli,
  routeCli,
  // exported for tests
  policyConfig,
  probeDue,
  takeLock,
  releaseLock,
  defaultLiveHomes,
  viaLogin,
  ROUTE_FRESH_MS,
  routeFile,
  lockFile,
  stateFile,
};
