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
// A tick is bounded by 90 s plus a 150 s probe: a lock older than 6 minutes
// with a live pid is stale (its holder is stuck), as is one whose pid is dead.
const LOCK_STALE_MS = 8 * MIN; // above the longest tick: 90 s + probe 155 s + rescue 200 s
const PROBE_MIN_INTERVAL_MS = 6 * H;
const TICK_DEADLINE_MS_DEFAULT = 90 * 1000;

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
  out.tickDeadlineMs = TICK_DEADLINE_MS_DEFAULT;
  for (const k of ['floorPct', 'freshMs', 'loginMarginMs', 'probeMinIntervalMs', 'tickDeadlineMs']) if (typeof p[k] === 'number' && Number.isFinite(p[k])) out[k] = p[k];
  if (p.rescue === false) out.rescue = false;
  if (Array.isArray(p.alertCommand) && p.alertCommand.length && p.alertCommand.every((x) => typeof x === 'string')) out.alertCommand = p.alertCommand.slice();
  return out;
}

function accountsMod(deps) {
  return (deps && deps.accounts) || require('./ui/accounts');
}

/**
 * The shared-login module for this tick: deps.sharedLogin when injected; the
 * real one only for a real tick, called with no deps at all (the CLI and
 * launchd). Any injected dependency means a test world, which must never read
 * the machine's Keychain: then the stage is skipped unless injected.
 */
function sharedLoginMod(deps) {
  if (deps && deps.sharedLogin !== undefined) return deps.sharedLogin;
  if (deps && Object.keys(deps).length) return null;
  return require('./shared-login');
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

// --- inputs: the measurement store plus the login-facts cache -----------------------------
//
// Decision inputs come only from (1) the measurement store, usage/<account>.json
// (every measured reading with its instant and the login it was taken through;
// the tick also files the COFOUNDER feed's windows there), and (2) the
// login-facts cache, login-facts.json, per home. A successful live read
// rewrites a home's facts; a failed one leaves them as they were and is
// recorded in policy-health.json with a retry time. Failing to look is not a
// finding: nothing here ever invents a login state.

const factsFile = () => path.join(cfg.switchHome, 'login-facts.json');
const healthFile = () => path.join(cfg.switchHome, 'policy-health.json');
const usageDir = () => path.join(cfg.switchHome, 'usage');
const BACKOFF_MS = [30 * 1000, 60 * 1000, 2 * MIN, 5 * MIN];

function readFacts() {
  const j = readJson(factsFile());
  return j && typeof j === 'object' && j.homes && typeof j.homes === 'object' ? j : { v: 1, homes: {} };
}

/** <state dir>/shared-login.json (src/shared-login.js), or null. File read only. */
function readSharedLogin() {
  const j = readJson(path.join(cfg.switchHome, 'shared-login.json'));
  return j && typeof j === 'object' ? j : null;
}

function readHealth() {
  const j = readJson(healthFile());
  const h = j && typeof j === 'object' ? j : {};
  return Object.assign({ lastAttemptAt: null, lastOkAt: null, consecutiveFailures: 0, failingSince: null, lastError: null, nextTryAt: null, perHome: {}, alert: null }, h, { perHome: (h && h.perHome) || {} });
}

/** usage/<key>.json, every file: Map key -> {readings, lastMeasure, email}. File reads only. */
function readStore(fsx = fs) {
  const out = new Map();
  let names = [];
  try {
    names = fsx.readdirSync(usageDir());
  } catch (_) {
    return out;
  }
  for (const n of names) {
    if (!n.endsWith('.json') || n.startsWith('.')) continue;
    const j = readJson(path.join(usageDir(), n), fsx);
    if (!j || typeof j.key !== 'string') continue;
    out.set(j.key, { readings: Array.isArray(j.readings) ? j.readings : [], lastMeasure: j.lastMeasure || null, email: j.email || null });
  }
  return out;
}

function readVault(deps) {
  try {
    const vm = (deps && deps.vault) || require('./vault');
    const v = vm.load() || { accounts: [] };
    const activeId = (vm.readActiveId && vm.readActiveId()) || v.activeId || null;
    return { accounts: Array.isArray(v.accounts) ? v.accounts : [], activeId };
  } catch (_) {
    return { accounts: [], activeId: null };
  }
}

const homeName = (l) => (l.kind === 'shared' ? 'shared' : l.id.replace(/^env:/, ''));

/**
 * What one gathering (collect) says: the facts of every home whose read
 * succeeded, the read errors of the others, and the measured readings per
 * account. ok false when it returned no home logins at all.
 */
function gather(data, { now, homeDir, vault, sharedLogin = null }) {
  const facts = {};
  const failed = {};
  const readings = new Map();
  const measures = new Map(); // account key -> last measurement {state, at}: store data, not a login fact
  const accts = data && Array.isArray(data.accounts) ? data.accounts : [];
  let homeLogins = 0;
  for (const a of accts) {
    if (Array.isArray(a.measured)) readings.set(a.key, a.measured.map((r) => Object.assign({}, r)));
    else readings.set(a.key, (a.windows || []).filter((w) => w.provenance === 'measured' && w.expired !== true && w.percent != null).map((w) => ({ kind: w.kind, percent: w.percent, resetsAt: w.resetsAt, at: w.at, via: w.via || null })));
    if (a.lastMeasure && a.lastMeasure.at) measures.set(a.key, { state: a.lastMeasure.state || null, at: a.lastMeasure.at });
    for (const l of a.logins || []) {
      if (l.kind !== 'shared' && l.kind !== 'env') continue;
      homeLogins++;
      const name = homeName(l);
      const hl = (a.homeLogins || []).find((x) => x.id === l.id) || null;
      const dir = l.kind === 'shared' ? path.join(homeDir, '.claude') : (hl && hl.dir) || path.join(homeDir, '.claude-envs', name);
      const base = { loginId: l.id, dir: l.kind === 'shared' ? null : dir, configDir: dir, feedKnown: hl ? hl.source === 'cofounder' : false, hasRefresh: hl ? hl.hasRefresh === true : null };
      if (!l.state || l.state === 'unknown') {
        failed[name] = Object.assign(base, { what: l.stateReason || 'קריאת הכניסה נכשלה' });
        continue;
      }
      facts[name] = Object.assign(base, {
        accountKey: isUuid(a.key) ? a.key : null,
        email: a.email || null,
        loginState: l.state,
        loginExpiresAt: typeof l.loginExpiresAt === 'number' ? l.loginExpiresAt : null,
        accessExpiresAt: typeof l.accessExpiresAt === 'number' ? l.accessExpiresAt : null,
        readAt: now,
        source: hl && hl.source === 'cofounder' ? 'feed' : 'keychain',
      });
    }
  }
  // When the shared read failed, its account is the one shared-login.json last
  // read from the credential itself (never vault.activeId: a label is no identity).
  const cur = sharedLogin && sharedLogin.current;
  if (failed.shared && cur && isUuid(cur.accountUuid)) failed.shared.identity = { accountKey: cur.accountUuid, email: cur.email || null, source: 'shared-login' };
  return { ok: !!data && !data.fatal && homeLogins > 0, facts, failed, readings, measures, error: !data ? 'no data' : homeLogins ? null : data.error || 'no home logins returned' };
}

const NEGATIVE_CONFIRM_MS = 30 * 1000;

/**
 * The facts cache after one gathering (pure). A failed read leaves a home's
 * facts exactly as they were (only a home never seen gets a stub). A definite
 * negative (no_login) on a home cached alive is taken only when two
 * consecutive successful reads at least 30 s apart say so, or when the home
 * has no fresh measurement; until then the old facts stay, with
 * pendingNegative. (A 401/403 measurement, state invalid, is immediate.)
 * -> {v, updatedAt, homes, changed}
 */
function mergeFacts(prev, g, { now, fsx = fs, hasFresh = () => false }) {
  const before = prev.homes || {};
  const homes = JSON.parse(JSON.stringify(before));
  for (const [n, f] of Object.entries(g.facts)) {
    const old = homes[n];
    if (old && (old.loginState === 'ok' || old.loginState === 'expired') && f.loginState === 'no_login') {
      const pn = old.pendingNegative && old.pendingNegative.state === f.loginState ? old.pendingNegative : null;
      const confirmed = (pn && now - pn.firstSeenAt >= NEGATIVE_CONFIRM_MS) || !hasFresh(old.accountKey);
      if (!confirmed) {
        homes[n] = Object.assign({}, old, { pendingNegative: pn || { state: f.loginState, firstSeenAt: now } });
        continue;
      }
    }
    homes[n] = f;
  }
  for (const [n, f] of Object.entries(g.failed)) {
    if (!homes[n]) {
      homes[n] = { loginId: f.loginId, dir: f.dir, configDir: f.configDir, feedKnown: f.feedKnown, hasRefresh: f.hasRefresh, accountKey: null, email: null, loginState: 'unknown', loginExpiresAt: null, accessExpiresAt: null, readAt: null, source: null };
    }
    // The shared home's last identity read from its credential, when the read failed and it differs.
    if (f.identity && homes[n].accountKey !== f.identity.accountKey) Object.assign(homes[n], f.identity);
  }
  // a home whose dir is gone is no home any more
  for (const [n, f] of Object.entries(homes)) {
    if (n === 'shared' || g.facts[n] || g.failed[n]) continue;
    try {
      if (!fsx.statSync(f.configDir || f.dir).isDirectory()) delete homes[n];
    } catch (_) {
      delete homes[n];
    }
  }
  const changed = JSON.stringify(homes) !== JSON.stringify(before);
  return { v: 1, updatedAt: changed ? now : prev.updatedAt || null, homes, changed };
}

/** Per-home read health after one gathering (pure). */
function mergePerHome(prev, g, { now }) {
  const out = Object.assign({}, prev || {});
  for (const n of Object.keys(g.facts)) out[n] = { lastReadOkAt: now, lastReadError: null, retryAt: null, failures: 0 };
  for (const [n, f] of Object.entries(g.failed)) {
    const o = out[n] || { lastReadOkAt: null };
    const failures = (o.failures || 0) + 1;
    out[n] = { lastReadOkAt: o.lastReadOkAt || null, lastReadError: { at: now, what: f.what }, retryAt: now + BACKOFF_MS[Math.min(failures, BACKOFF_MS.length) - 1], failures };
  }
  return out;
}

/**
 * A vault slot with no living login: marked dead, no refresh token, or a
 * refresh token past its stored end. (Pure; never asks the server.)
 */
function vaultSlotDead(va, now) {
  if (va.invalidSince) return true;
  let o = null;
  try {
    o = JSON.parse(va.credentials || '')[cfg.OAUTH_KEY] || null;
  } catch (_) {
    o = null;
  }
  if (!o || typeof o.refreshToken !== 'string' || !o.refreshToken) return true;
  return typeof o.refreshTokenExpiresAt === 'number' && o.refreshTokenExpiresAt <= now;
}

/** Build decide()'s homes and the parked list from facts, store and vault (pure). */
function buildHomes({ facts, store, extra, measures, now, conf, homesCfg, perHome, vault }) {
  const owner = new Map(); // login id -> account key
  for (const f of Object.values(facts.homes)) if (f.loginId && f.accountKey) owner.set(f.loginId, f.accountKey);
  for (const va of vault.accounts) if (va && va.id && va.identity && isUuid(va.identity.accountUuid)) owner.set(`vault:${va.id}`, va.identity.accountUuid);
  const readingsOf = (key) => {
    // this tick's readings first: on an equal instant the live one wins
    const all = ((extra && extra.get(key)) || []).concat((store.get(key) || {}).readings || []);
    return all.filter((r) => {
      if (!r || !r.kind) return false;
      const id = viaLogin(r.via);
      return !(id && owner.has(id) && owner.get(id) !== key);
    });
  };
  const homes = [];
  for (const [name, f] of Object.entries(facts.homes).sort((x, y) => (x[0] < y[0] ? -1 : 1))) {
    const key = f.accountKey || null;
    const latest = {};
    const lastRaw = {};
    for (const r of key ? readingsOf(key) : []) {
      const slot = KIND[r.kind];
      if (!slot) continue;
      if (!lastRaw[slot] || (r.at || 0) > (lastRaw[slot].at || 0)) lastRaw[slot] = r;
      const u = policy.usable(r, now, conf.freshMs);
      if (u && (!latest[slot] || u.at > latest[slot].at)) latest[slot] = u;
    }
    const role = homesCfg[name] || {};
    const ph = perHome[name] || {};
    const st = key ? store.get(key) : null;
    homes.push({
      home: name,
      dir: name === 'shared' ? null : f.dir || f.configDir || null,
      configDir: f.configDir || f.dir || null,
      loginId: f.loginId || (name === 'shared' ? 'shared' : `env:${name}`),
      accountKey: key,
      email: f.email || null,
      roles: { main: role.main !== false, fable: role.fable !== false },
      loginState: f.loginState || 'unknown',
      loginExpiresAt: typeof f.loginExpiresAt === 'number' ? f.loginExpiresAt : null,
      accessExpiresAt: typeof f.accessExpiresAt === 'number' ? f.accessExpiresAt : null,
      factsSource: f.source || null,
      weekly: latest.weekly || null,
      fableWindow: latest.fableWindow || null,
      fiveHour: latest.fiveHour || null,
      lastWeekly: lastRaw.weekly ? { percent: lastRaw.weekly.percent, resetsAt: lastRaw.weekly.resetsAt, at: lastRaw.weekly.at } : null,
      measure: (key && measures && measures.get(key)) || (st && st.lastMeasure ? { state: st.lastMeasure.state || null, at: st.lastMeasure.at || null } : null),
      readError: ph.lastReadError || null,
      retryAt: ph.retryAt || null,
      feedKnown: !!f.feedKnown,
      hasRefresh: f.hasRefresh === true ? true : f.hasRefresh === false ? false : null,
    });
  }
  const homeKeys = new Set(homes.map((h) => h.accountKey).filter(Boolean));
  const sharedHome = homes.find((h) => h.home === 'shared');
  const parked = [];
  for (const va of vault.accounts) {
    if (!va || !va.id) continue;
    const id = va.identity || {};
    const key = isUuid(id.accountUuid) ? id.accountUuid : null;
    // An account some home holds is that home's candidate, whatever its vault slot is called.
    if (key && homeKeys.has(key)) continue;
    // `claude-switch login` recorded that the account lives in a home now; once that home holds it, it is that home's candidate.
    if (va.livesInHome && homes.some((h) => h.home === va.livesInHome.home && (!key || h.accountKey === key))) continue;
    // The active slot while the shared home's account is not known: it cannot be told apart from the shared home.
    if (va.id === vault.activeId && (!sharedHome || !sharedHome.accountKey)) continue;
    const dead = vaultSlotDead(va, now);
    const bits = [];
    bits.push('אין לו בית (נמצא רק בכספת), לכן לא נבחר');
    const ws = key ? readingsOf(key).filter((r) => r.kind === 'weekly_all').map((r) => policy.usable(r, now, conf.freshMs)).filter(Boolean) : [];
    const w = ws.sort((x, y) => y.at - x.at)[0];
    if (w) bits.push(`שבועי ${Math.round(w.percent * 10) / 10}%${w.resetsAt != null ? ` מתאפס ${heDate(w.resetsAt)}` : ''}`);
    if (!dead) bits.push(`\`claude-switch home add ${va.id}\` נותן לו בית`);
    parked.push({
      vaultId: va.id,
      email: id.emailAddress || null,
      accountKey: key,
      reason: dead ? 'no_live_login' : 'no_home',
      reasonText: dead ? 'אין כניסה חיה; נדרש login' : null,
      // its own field, shown as one left-to-right command (a login in a home of its own stops no session)
      renewCommand: dead ? `claude-switch login ${va.id}` : null,
      why: bits.join('; '),
    });
  }
  parked.sort((x, y) => (x.vaultId < y.vaultId ? -1 : 1));
  return { homes, parked };
}

/**
 * -> {ok, homes, parked, errors, facts, perHome, readings}
 * From deps.data (tests, or the tick's own collect) or a live collect. ok is
 * false when the gathering failed; homes then come from the cache alone.
 * Writes nothing.
 */
async function inputs({ now = Date.now(), deps = {} } = {}) {
  let data = deps.data;
  const errors = [];
  if (data === undefined) {
    try {
      data = await accountsMod(deps).collect({ now, deps: deps.accountsDeps, forPolicy: true });
    } catch (e) {
      data = null;
      errors.push(`collect: ${String((e && e.message) || e)}`);
    }
  }
  return assemble(data, { now, deps, errors });
}

function assemble(data, { now, deps = {}, errors = [] }) {
  const conf = policyConfig(deps);
  const homesCfg = userConfig(deps).homes || {};
  const homeDir = (deps.accountsDeps && deps.accountsDeps.home) || deps.home || os.homedir();
  const vault = deps.vaultSnapshot || readVault(deps.accountsDeps || deps);
  const sharedLogin = deps.sharedLoginState !== undefined ? deps.sharedLoginState : readSharedLogin();
  const prevFacts = deps.facts || readFacts();
  const health = deps.health || readHealth();
  let facts = prevFacts;
  let perHome = health.perHome;
  let extra = null;
  let measures = null;
  let ok = true;
  const store = deps.store || readStore();
  if (data !== null && data !== undefined) {
    const g = gather(data, { now, homeDir, vault, sharedLogin });
    if (g.ok) {
      const hasFresh = (key) =>
        !!key &&
        ((g.readings.get(key) || []).concat((store.get(key) || {}).readings || [])).some((r) => r && r.kind === 'weekly_all' && policy.usable(r, now, conf.freshMs));
      facts = mergeFacts(prevFacts, g, { now, hasFresh });
      measures = g.measures;
      perHome = mergePerHome(health.perHome, g, { now });
      extra = g.readings;
      for (const [n, f] of Object.entries(g.failed)) errors.push(`${n}: ${f.what}`);
    } else {
      ok = false;
      errors.push(`gathering: ${g.error}`);
    }
  } else if (data === null) {
    ok = false;
    if (!errors.length) errors.push('gathering: nothing returned');
  }
  if (data && data.error) errors.push(`collect: ${data.error}`);
  const built = buildHomes({ facts, store, extra, measures, now, conf, homesCfg, perHome, vault });
  return { ok, homes: built.homes, parked: built.parked, errors, facts, perHome, readings: extra };
}

const OWNER_REASONS = new Set(['floor', 'five_hour', 'login_ending', 'role']);
const SWITCH_CONFIRM_MS = 4 * MIN; // "the next tick", allowing for launchd jitter

/**
 * A move of main off the previous main for a failure (login_dead, no_login,
 * not_measured, the home gone) waits one tick: the previous main is kept and
 * route.pendingSwitch says where it would go. It moves when the same holds on
 * the next tick, or at once when the previous main has no fresh measurement.
 * Moves for the owner's reasons (reset passed, 1% floor, 5-hour limit, login
 * ending, a role change) are immediate. Mutates and returns route.
 */
function holdSwitch(prev, route, now) {
  const pm = prev && prev.main;
  if (!pm || !route || (route.main && route.main.home === pm.home)) return route;
  const c = (route.candidates || []).find((x) => x.home === pm.home);
  const reason = c ? c.main.reason : 'gone';
  const resetPassed = pm.weekly && typeof pm.weekly.resetsAt === 'number' && pm.weekly.resetsAt <= now;
  if (!c || c.main.eligible || OWNER_REASONS.has(reason) || resetPassed) return route;
  if (!c.weekly) return route; // no fresh measurement at all: move now
  const ps = prev.pendingSwitch;
  const to = route.main ? route.main.home : null;
  if (ps && ps.reason === reason && ps.to === to && now - ps.firstSeenAt >= SWITCH_CONFIRM_MS) return route; // confirmed
  route.pendingSwitch = { to, reason, firstSeenAt: ps && ps.reason === reason && ps.to === to ? ps.firstSeenAt : now };
  route.main = Object.assign({}, pm, { weekly: c.weekly, fableWindow: c.fableWindow, accountKey: c.accountKey || pm.accountKey, email: c.email || pm.email });
  if (prev.fable && prev.fable.home === pm.home && (!route.fable || route.fable.home !== pm.home)) route.fable = Object.assign({}, prev.fable, { weekly: c.weekly, fableWindow: c.fableWindow });
  route.next = prev.next || null;
  route.stayed = false;
  route.alert = null;
  route.fableNote = route.fable ? null : route.fableNote;
  const same = (a, b) => (a ? a.home : null) === (b ? b.home : null);
  if (typeof prev.decidedAt === 'number' && same(prev.main, route.main) && same(prev.fable, route.fable)) route.decidedAt = prev.decidedAt;
  return route;
}

/**
 * The route that the store and the cache give right now: file reads only (no
 * subprocess, no network). The panel shows it beside route.json.
 */
function preview({ now = Date.now(), deps = {} } = {}) {
  const ins = assemble(undefined, { now, deps });
  const prev = readRoute({ now, deps }).route;
  const route = holdSwitch(prev, policy.decide({ homes: ins.homes, parked: ins.parked, now, prev, config: policyConfig(deps) }), now);
  route.computedAt = now;
  return route;
}

/** File the feed's measured windows (and any newer measured reading) into the store, per kind newest wins. */
function persistReadings(readings, { now }) {
  if (!readings) return 0;
  let n = 0;
  for (const [key, list] of readings) {
    if (!isUuid(key) || !Array.isArray(list) || !list.length) continue;
    const file = path.join(usageDir(), `${key.replace(/[^A-Za-z0-9._-]/g, '_')}.json`);
    const cur = readJson(file) || { key, email: null, updatedAt: null, readings: [], windowStartedAt: null, lastMeasure: null };
    const byKind = new Map((cur.readings || []).map((r) => [r.kind, r]));
    let changed = false;
    for (const r of list) {
      if (!r || !r.kind || typeof r.at !== 'number' || typeof r.percent !== 'number') continue;
      const old = byKind.get(r.kind);
      if (!old || (typeof old.at === 'number' ? old.at : 0) < r.at) {
        byKind.set(r.kind, { kind: r.kind, percent: r.percent, resetsAt: r.resetsAt != null ? r.resetsAt : null, at: r.at, via: r.via || null });
        changed = true;
      }
    }
    if (!changed) continue;
    try {
      util.writeJsonLocked(file, Object.assign({}, cur, { key, readings: [...byKind.values()], updatedAt: now }));
      n++;
    } catch (_) {
      /* the next tick tries again */
    }
  }
  return n;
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
    if (!stale) return { ok: false, pid, ageMs: Date.now() - at };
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
    const r = await acc.measure(h.loginId, { probe: true, now, deps: deps.accountsDeps, probeEnv, bounded: true });
    const res = r && Array.isArray(r.results) ? r.results[0] : null;
    return { home: h.home, how: 'cofounder', state: res ? res.state : 'unknown', stateReason: res ? res.stateReason || null : (r && r.error) || 'no result', tookMs: Date.now() - t0 };
  }
  const r = await acc.probeHome(h.loginId, { now, deps: deps.accountsDeps });
  return { home: h.home, how: 'native', state: r.state, stateReason: r.stateReason || null, probeOk: !!r.probeOk, probeError: r.probeError || null, tookMs: Date.now() - t0 };
}

// --- alert -----------------------------------------------------------------------------

// --- tick ---------------------------------------------------------------------------------

// --- bounded stages and the per-tick line --------------------------------------------------

// collect: above the feed's budget (10 s, +2 s to give up) plus one 10 s
// Keychain read, so a slow feed still leaves time for the native reads.
// probe: 155 s, so the probe's own 120 s / 150 s group kills fire first.
const STAGE_MS = { shared: 12 * 1000, collect: 30 * 1000, measure: 30 * 1000, measureEach: 15 * 1000, alert: 22 * 1000, probe: 155 * 1000, rescue: 200 * 1000 };
const TICK_DEADLINE_MS = 90 * 1000;
const POLICY_LOG_MAX = 2 * 1024 * 1024;
const POLICY_LOG_KEEP = 500 * 1024;
const policyLogFile = () => path.join(cfg.switchHome, 'policy.log');

/** Run fn under a timeout. -> {ok, value, timedOut, ms, error}. The timer is cleared as soon as fn settles. */
function stage(ms, fn) {
  const t0 = Date.now();
  return new Promise((resolve) => {
    let done = false;
    const end = (r) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(Object.assign({ ms: Date.now() - t0 }, r));
    };
    // Kept referenced on purpose: an unref'd deadline would let node exit in the
    // middle of a tick whose hung step holds no handle. The CLI exits explicitly.
    const timer = setTimeout(() => end({ ok: false, timedOut: true }), Math.max(0, ms));
    Promise.resolve()
      .then(fn)
      .then(
        (value) => end({ ok: true, value, timedOut: false }),
        (e) => end({ ok: false, timedOut: false, error: String((e && e.message) || e) })
      );
  });
}

/**
 * Keep the last `keep` bytes of a file in place, through one descriptor that
 * is checked to be the regular, singly linked file at that path (ported from
 * src/ui/free.js truncateTail). -> bytes dropped.
 */
function truncateTail(file, keep, fsx = fs) {
  const C = fs.constants;
  const fd = fsx.openSync(file, C.O_RDWR | C.O_NOFOLLOW);
  try {
    const lst = fsx.lstatSync(file);
    const fst = fsx.fstatSync(fd);
    if (!lst.isFile() || !fst.isFile()) throw new Error('not a regular file');
    if (fst.nlink !== 1) throw new Error('file has more than one link');
    if (lst.ino !== fst.ino || lst.dev !== fst.dev) throw new Error('file changed under us');
    const size = fst.size;
    const len = Math.min(keep, size);
    const buf = Buffer.alloc(len);
    let off = 0;
    while (off < len) {
      const n = fsx.readSync(fd, buf, off, len - off, size - len + off);
      if (n <= 0) break;
      off += n;
    }
    fsx.ftruncateSync(fd, 0);
    let w = 0;
    while (w < off) w += fsx.writeSync(fd, buf, w, off - w, w);
    fsx.fsyncSync(fd);
    return size - off;
  } finally {
    fsx.closeSync(fd);
  }
}

/** Append one line to <state dir>/policy.log; past 2 MB keep the last 500 KB. Never throws. */
function policyLog(line, { file = policyLogFile(), max = POLICY_LOG_MAX, keep = POLICY_LOG_KEEP } = {}) {
  try {
    util.ensureDir(path.dirname(file), 0o700);
    let size = 0;
    try {
      size = fs.statSync(file).size;
    } catch (_) {
      size = 0;
    }
    if (size > max) truncateTail(file, keep);
    fs.appendFileSync(file, line + '\n', { mode: 0o600 });
  } catch (_) {
    /* the line is also in the tick's result */
  }
}

/** The per-tick line: ISO time, total, per-stage ms, measured, timeouts, main/fable. */
function tickLine(t) {
  const st = ['lock', 'shared', 'collect1', 'measure', 'collect2', 'decide', 'write', 'probe', 'rescue'].map((k) => `${k}=${t.stages[k] == null ? '-' : t.stages[k]}`).join(' ');
  const r = t.route;
  return [
    `${new Date(t.startedAt).toISOString()} policy tick${t.dryRun ? ' (dry run)' : ''}`,
    `total=${t.totalMs}ms`,
    st,
    `sharedLogin=${t.sharedLogin ? t.sharedLogin.action : '-'}`,
    `gather=${t.gathered == null ? '-' : t.gathered ? 'ok' : 'failed'}`,
    `measured=${t.measured}`,
    `timedOut=${t.timedOut.length ? t.timedOut.join(',') : 'none'}`,
    `main=${r && r.main ? r.main.home : 'none'}`,
    `fable=${r && r.fable ? r.fable.home : 'none'}`,
    t.rescue ? `rescue=${t.rescue.stuck} stuck, ${t.rescue.moved.length} moved${t.rescue.moved.length ? ` (${t.rescue.moved.join(', ')})` : ''}` : null,
    t.skipped ? `skipped=${t.skipped}` : null,
  ]
    .filter(Boolean)
    .join(' | ');
}

const ALERT_SUPERVISOR = `
const [log, ms, cmd, ...args] = process.argv.slice(1);
const cp = require('child_process');
const fs = require('fs');
const note = (m) => { try { fs.appendFileSync(log, '[' + new Date().toISOString() + '] policy: alert command ' + m + '\\n'); } catch (_) {} };
let done = false;
const c = cp.spawn(cmd, args, { stdio: 'ignore' });
const t = setTimeout(() => { if (done) return; done = true; try { c.kill('SIGKILL'); } catch (_) {} note('timed out after ' + Math.round(ms / 1000) + ' s'); process.exit(0); }, Number(ms));
c.on('error', (e) => { if (done) return; done = true; clearTimeout(t); note('failed: ' + e.message); });
c.on('exit', (code) => { if (done) return; done = true; clearTimeout(t); if (code) note('exit ' + code); });
`;
const ALERT_RUN_MS = 120 * 1000;

/**
 * Start the alert command detached, never awaited: a supervisor node process
 * runs it with a 120 s limit and writes one log line on failure.
 */
function spawnAlert(argv, text, deps = {}) {
  if (deps.spawnAlert) return deps.spawnAlert(argv, text);
  try {
    const c = childProcess.spawn(process.execPath, ['-e', ALERT_SUPERVISOR, cfg.logFile, String(ALERT_RUN_MS), argv[0]].concat(argv.slice(1), [text]), { detached: true, stdio: 'ignore' });
    c.on('error', () => {});
    c.unref();
    return { started: true };
  } catch (e) {
    return { started: false, error: String((e && e.message) || e) };
  }
}

const GATHER_ALERT_AFTER_MS = 30 * MIN;
const stripChanged = (f) => ({ v: f.v, updatedAt: f.updatedAt, homes: f.homes });
const TICK_INTERVAL_MS = 5 * MIN;

/**
 * dryRun: read-only. Nothing measured (no network, no usage store write),
 * probed, written, logged or alerted; the would-be route comes back with
 * dryRun: true. dryRun with measure: the same, but due logins are measured
 * first (that writes the usage store).
 *
 * Bounded: everything before the probe runs under one deadline
 * (policy.tickDeadlineMs, 90 s), each stage under its own timeout; a stage
 * that does not finish is named in timedOut and the tick goes on with what it
 * has. The probe runs last under its own limit.
 *
 * Failing to look is not a finding: when the gathering fails (collect throws,
 * times out or returns no home logins) nothing is decided and route.json is
 * left exactly as it was; policy-health.json says why. Only 30 minutes of
 * continuous failure raises an alert, and it is about measuring.
 */
async function tick({ now = null, dryRun = false, measure = false, deps = {} } = {}) {
  const clock = () => (now != null ? now : deps.clock ? deps.clock() : Date.now());
  const log = deps.log || util.log;
  const plog = deps.policyLog || policyLog;
  const startedAt = Date.now();
  const conf = policyConfig(deps);
  const deadline = startedAt + conf.tickDeadlineMs;
  const left = (ms) => Math.max(0, Math.min(ms, deadline - Date.now()));
  const out = { ok: true, dryRun: !!dryRun, measuring: !dryRun || !!measure, skipped: null, sharedLogin: null, gathered: null, measured: 0, probe: null, wrote: false, logLine: null, alerted: null, route: null, stages: {}, timedOut: [], errors: [], totalMs: 0, startedAt };
  const finishLine = () => {
    out.totalMs = Date.now() - startedAt;
    out.line = tickLine(out);
    if (!dryRun) plog(out.line);
    return out;
  };
  const writeJson = (file, obj) => {
    try {
      util.writeJsonLocked(file, obj);
      return true;
    } catch (e) {
      log(`policy: cannot write ${path.basename(file)}: ${String((e && e.message) || e)}`);
      return false;
    }
  };

  let t = Date.now();
  if (!dryRun) {
    const lock = takeLock(deps);
    out.stages.lock = Date.now() - t;
    if (!lock.ok) {
      out.skipped = lock.pid ? `another tick holds the lock (pid ${lock.pid}, held ${Math.round((lock.ageMs || 0) / 1000)} s)` : `lock: ${lock.error}`;
      return finishLine();
    }
  }
  try {
    const acc = accountsMod(deps);
    let failStage = null;
    let failText = null;
    const collect = async (name) => {
      if (deps.data !== undefined) return typeof deps.data === 'function' ? deps.data() : deps.data;
      const r = await stage(left(STAGE_MS.collect), () => acc.collect({ now: clock(), deps: deps.accountsDeps, forPolicy: true }));
      out.stages[name] = r.ms;
      if (!r.ok) {
        out.timedOut.push(r.timedOut ? name : `${name}(${r.error})`);
        failStage = name;
        failText = r.timedOut ? 'timed out' : r.error;
      }
      return r.ok ? r.value : null;
    };
    const asm = (data) => assemble(data, { now: clock(), deps });

    // 0. the shared login: whose it is, read from the credential, filed into
    //    that account's vault slot. Bounded; its failure never blocks the tick.
    const sl = sharedLoginMod(deps);
    if (sl && !dryRun) {
      const r = await stage(left(STAGE_MS.shared), () => sl.reconcile({ now: clock(), deps: deps.sharedLoginDeps || {} }));
      out.stages.shared = r.ms;
      out.sharedLogin = r.ok && r.value ? { action: r.value.action, error: r.value.error || null } : { action: r.timedOut ? 'timed-out' : 'failed', error: r.timedOut ? 'timed out' : r.error };
      if (!r.ok) out.timedOut.push(r.timedOut ? 'shared' : `shared(${r.error})`);
    }

    // 1. gather
    let data = await collect('collect1');
    let ins = asm(data);
    out.gathered = ins.ok;
    out.errors.push(...ins.errors);
    const health = readHealth();
    if (!ins.ok) {
      // Nothing was learned this tick: no decision, route.json untouched.
      const at = clock();
      health.lastAttemptAt = at;
      if (out.sharedLogin) health.sharedLogin = Object.assign({ at }, out.sharedLogin);
      health.consecutiveFailures = (health.consecutiveFailures || 0) + 1;
      health.failingSince = health.failingSince || at;
      health.lastError = { at, stage: failStage || 'collect1', text: failText || ins.errors.join('; ') || 'gathering returned no home logins' };
      health.nextTryAt = at + TICK_INTERVAL_MS;
      out.route = readRoute({ now: at, deps }).route;
      out.noData = true;
      if (!dryRun) {
        if (at - health.failingSince >= GATHER_ALERT_AFTER_MS && !(health.alert && health.alert.notifiedAt) && conf.alertCommand) {
          const text = `claude-switch: המדידה נכשלת מאז ${heDate(health.failingSince)} (${health.consecutiveFailures} ניסיונות; אחרון: ${health.lastError.stage}: ${health.lastError.text}). המסלול האחרון נשאר כפי שהיה${out.route && out.route.tickAt ? ` (מ-${heDate(out.route.tickAt)})` : ''}; אחרי 20 דקות צרכנים מתחילים בתיקייה המשותפת.`;
          out.alerted = spawnAlert(conf.alertCommand, text, deps);
          health.alert = { since: health.failingSince, notifiedAt: at, text };
        }
        writeJson(healthFile(), health);
        log(`policy: gathering failed (${health.lastError.stage}: ${health.lastError.text}); route.json left as it was; failure ${health.consecutiveFailures} in a row`);
      }
      return finishLine();
    }

    // 2. measure what is due: all concurrently, each under 15 s, 30 s in total
    if (out.measuring) {
      const due = typeof acc.dueForMeasure === 'function' ? acc.dueForMeasure(data, clock()) : [];
      if (due.length) {
        const aDeps = Object.assign({}, deps.accountsDeps || {}, { measureTimeoutMs: STAGE_MS.measureEach - 2000 });
        const r = await stage(left(STAGE_MS.measure), () => acc.measure('all', { allowRefresh: false, probe: false, now: clock(), deps: aDeps, only: due, bounded: true }));
        out.stages.measure = r.ms;
        const results = r.ok && r.value && Array.isArray(r.value.results) ? r.value.results : [];
        out.measured = results.filter((x) => x && x.state === 'ok').length;
        const nameOf = (key) => {
          const a = (data.accounts || []).find((x) => x.key === key);
          return a ? a.email || key : key;
        };
        for (const key of due) {
          const x = results.find((y) => y && y.key === key);
          if (!x || (x.state === 'unreachable' && /חרגה מהזמן|timed out/.test(String(x.stateReason || '')))) out.timedOut.push(`measure:${nameOf(key)}`);
        }
        // 3. collect again: what arrived is newer, the rest is simply older
        const d2 = await collect('collect2');
        const ins2 = d2 ? asm(d2) : null;
        if (ins2 && ins2.ok) {
          data = d2;
          ins = ins2;
        }
      }
    }

    // 4. decide from the store and the cache
    t = Date.now();
    const prev = readRoute({ now: clock(), deps }).route;
    const route = holdSwitch(prev, policy.decide({ homes: ins.homes, parked: ins.parked, now: clock(), prev, config: conf }), clock());
    route.tickAt = clock();
    if (dryRun) route.dryRun = true;
    if (route.pendingSwitch) log(`policy: main stays on ${policy.label(route.main)} for now; would move to ${route.pendingSwitch.to || 'none'} (${route.pendingSwitch.reason}) if it holds on the next tick`);
    out.logLine = policy.logLine(prev, route);
    out.stages.decide = Date.now() - t;

    const state = readState();
    const live = deps.liveHomes ? new Set(typeof deps.liveHomes === 'function' ? deps.liveHomes(ins.homes) : deps.liveHomes) : defaultLiveHomes(ins.homes, deps);
    const due = probeDue(ins.homes, { now: clock(), state, live, conf });
    if (dryRun) {
      if (due.length) out.probe = { home: due[0].home, how: due[0].feedKnown ? 'cofounder' : 'native', wouldProbe: true };
      out.route = route;
      return finishLine();
    }

    // 5. write: the store gets the feed's readings, the cache the facts, then health and route
    t = Date.now();
    persistReadings(ins.readings, { now: clock() });
    if (ins.facts.changed !== false) writeJson(factsFile(), stripChanged(ins.facts));
    const okAt = clock();
    Object.assign(health, { lastAttemptAt: okAt, lastOkAt: okAt, consecutiveFailures: 0, failingSince: null, lastError: health.lastError, nextTryAt: okAt + TICK_INTERVAL_MS, perHome: ins.perHome, alert: null });
    if (out.sharedLogin) health.sharedLogin = Object.assign({ at: okAt }, out.sharedLogin);
    const retries = Object.values(ins.perHome || {}).map((p) => p.retryAt).filter((x) => typeof x === 'number' && x > okAt);
    if (retries.length) health.nextTryAt = Math.min(health.nextTryAt, ...retries);
    const newAlert = route.alert && !route.alert.notifiedAt && conf.alertCommand;
    if (newAlert) route.alert.notifiedAt = clock();
    writeJson(healthFile(), health);
    out.wrote = writeJson(routeFile(), route);
    if (out.logLine) log(`${out.logLine}${out.timedOut.length ? ` | timed out: ${out.timedOut.join(', ')}` : ''}`);
    else if (out.timedOut.length) log(`policy: tick went on without ${out.timedOut.join(', ')} (stage timeout)`);
    out.stages.write = Date.now() - t;
    out.route = route;
    // the alert starts only after route and health are written, and is never awaited
    if (newAlert) out.alerted = spawnAlert(conf.alertCommand, route.alert.text, deps);

    // 6. the probe, last, under its own limit
    if (due.length) {
      t = Date.now();
      const h = due[0];
      // The attempt is remembered before it runs: a probe that hangs or
      // crashes the tick still counts against the 6-hour interval.
      state.probes[h.home] = { at: clock(), state: 'started' };
      writeJson(stateFile(), state);
      const pr = await stage(STAGE_MS.probe, () => runProbe(h, { now: clock(), deps }));
      const r = pr.ok ? pr.value : { home: h.home, how: h.feedKnown ? 'cofounder' : 'native', state: 'unknown', stateReason: pr.timedOut ? 'probe timed out' : pr.error };
      if (pr.timedOut) out.timedOut.push(`probe:${h.home}`);
      out.probe = r;
      state.probes[h.home] = { at: state.probes[h.home].at, state: r.state, how: r.how, reason: r.stateReason || null };
      writeJson(stateFile(), state);
      log(`policy: probe ${h.home} (${r.how}) -> ${r.state}${r.stateReason ? ` (${r.stateReason})` : ''}`);
      if (r.state === 'ok') {
        const d3 = deps.data !== undefined ? (typeof deps.data === 'function' ? deps.data() : deps.data) : (await stage(STAGE_MS.collect, () => acc.collect({ now: clock(), deps: deps.accountsDeps, forPolicy: true }))).value;
        const ins3 = d3 ? asm(d3) : null;
        if (ins3 && ins3.ok) {
          persistReadings(ins3.readings, { now: clock() });
          if (ins3.facts.changed !== false) writeJson(factsFile(), stripChanged(ins3.facts));
          const route2 = holdSwitch(route, policy.decide({ homes: ins3.homes, parked: ins3.parked, now: clock(), prev: route, config: conf }), clock());
          route2.tickAt = clock();
          if (writeJson(routeFile(), route2)) out.rewrote = true;
          const l2 = policy.logLine(route, route2);
          if (l2) log(l2);
          out.route = route2;
        } else out.timedOut.push('collect3');
      }
      out.stages.probe = Date.now() - t;
    }

    // 7. rescue: panes on any home stopped by a usage or Fable limit move by the rule
    //    (src/rescue.js). Only the CLI tick passes the real one (deps.rescue);
    //    a tick called from code (tests, the panel) never touches a pane.
    //    Off with policy.rescue: false.
    const rescueFn = conf.rescue !== false && typeof deps.rescue === 'function' ? deps.rescue : null;
    if (rescueFn && out.route) {
      t = Date.now();
      const rr = await stage(STAGE_MS.rescue, () => rescueFn(out.route));
      out.stages.rescue = Date.now() - t;
      if (rr.ok && rr.value) {
        const v = rr.value;
        out.rescue = { checked: v.checked, stuck: v.stuck.length, moved: v.moved.map((m) => `${m.pane}->${m.newPane || '?'}@${m.to}`), skipped: v.skipped.map((m) => `${m.pane}: ${m.why}`), errors: v.errors };
        for (const m of v.skipped) log(`rescue: ${m.pane} stuck on "${m.hit.line}", not moved: ${m.why}`);
        for (const e of v.errors) log(`rescue: ${e}`);
      } else out.timedOut.push(rr.timedOut ? 'rescue' : `rescue(${rr.error})`);
    }
    return finishLine();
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

function statusLines({ now, rr, svc, computed, health }) {
  const lines = [];
  if (computed) lines.push('אין route.json שמור; זה חישוב של עכשיו מהמדידות השמורות ומזיכרון הכניסות (בלי מדידה), לא נשמר:');
  lines.push(...policy.explain(rr.route || computed));
  if (rr.route) {
    const age = policy.heAge(rr.ageMs);
    lines.push(rr.fresh ? `המסלול טרי: נכתב לפני ${age}.` : `המסלול ישן: נכתב לפני ${age} (יותר מ-20 דקות); עבודה חדשה מתחילה בתיקייה המשותפת. המדיניות לא רצה מאז ${policy.ddmm(rr.route.tickAt)}.`);
  } else {
    lines.push(`אין מסלול (${rr.error === 'missing' ? 'route.json לא קיים' : 'route.json לא קריא'}); עבודה חדשה מתחילה בתיקייה המשותפת.`);
  }
  if (health && health.lastAttemptAt) {
    lines.push(
      health.consecutiveFailures
        ? `איסוף הנתונים נכשל ${health.consecutiveFailures} פעמים ברצף מאז ${policy.ddmm(health.failingSince)} (אחרון: ${health.lastError ? `${health.lastError.stage}: ${health.lastError.text}` : '?'}); המסלול האחרון נשאר כפי שהיה.`
        : `איסוף אחרון הצליח ב-${policy.ddmm(health.lastOkAt)}.`
    );
    for (const [n, p] of Object.entries(health.perHome || {})) {
      if (p && p.lastReadError) lines.push(`  ${n}: הקריאה נכשלה ב-${policy.hhmm(p.lastReadError.at)} (${p.lastReadError.what}); ניסיון הבא ${policy.hhmm(p.retryAt)}`);
    }
  }
  const mode = svc.mode;
  lines.push(`mode: ${mode == null ? 'לא מוגדר' : mode}`);
  if (mode !== 'route') lines.push('אזהרה: mode אינו "route": הפעולות הישנות (run, watch, use) עדיין מחליפות את הכניסה המשותפת, והמסלול לא חל עליהן.');
  lines.push(svc.installed ? `שירות launchd ${svc.label}: מותקן (${svc.plistPath}).` : `שירות launchd ${svc.label}: לא מותקן.`);
  return lines;
}

function exitNow(code) {
  try {
    require('./ui/cofounder').killLiveGroups();
  } catch (_) {
    /* nothing running */
  }
  const fin = () => process.exit(code);
  // flush stdout first when it is a pipe or a file
  if (process.stdout.writableLength) process.stdout.write('', fin);
  else fin();
}

async function cli(argv) {
  const sub = argv[0];
  const has = (f) => argv.includes(f);
  const service = require('./policy-service');
  const w = (s) => process.stdout.write(s + '\n');
  if (sub === 'tick') {
    let code = 0;
    try {
      const r = await tick({ dryRun: has('--dry-run'), measure: has('--measure'), deps: has('--dry-run') || has('--no-rescue') ? {} : { rescue: (route) => require('./rescue').rescue(route) } });
      if (has('--json')) w(JSON.stringify(r, null, 2));
      else if (process.stdout.isTTY || r.dryRun) {
        // Under launchd stdout is policy.log, which already got the tick's line.
        w(r.line);
        if (!r.skipped) {
          w(`${r.dryRun ? `DRY RUN (${r.measuring ? 'measured; usage store written; ' : 'read only, from stored readings; '}nothing probed, written, logged or alerted): ` : ''}measured ${r.measured}; probe ${r.probe ? `${r.probe.home} ${r.probe.wouldProbe ? '(would probe)' : r.probe.state}` : 'none'}; ${r.wrote ? 'route.json written' : 'route.json not written'}`);
          if (r.logLine) w(r.logLine);
          for (const l of policy.explain(r.route)) w(l);
        }
      }
    } catch (e) {
      process.stderr.write(`policy tick: ${String((e && e.message) || e)}\n`);
      code = 1;
    }
    // The work is done: end now, whatever handle (a keep-alive socket, a
    // child's pipe) the event loop still holds; no child outlives the tick.
    exitNow(code);
    return;
  }
  if (sub === 'status' || sub === 'explain') {
    const now = Date.now();
    const rr = readRoute({ now });
    const svc = Object.assign(service.status({ launchctl: false }), { mode: service.configMode() });
    let computed = null;
    if (!rr.route && sub === 'status') {
      computed = preview({ now });
      computed.tickAt = now;
    }
    const health = readHealth();
    if (has('--json')) return w(JSON.stringify({ route: rr.route, fresh: rr.fresh, ageMs: rr.ageMs, error: rr.error, computed, health, mode: svc.mode, service: { installed: svc.installed, lastTickAt: rr.route ? rr.route.tickAt : null } }, null, 2));
    if (sub === 'explain') return policy.explain(rr.route).forEach(w);
    return statusLines({ now, rr, svc, computed, health }).forEach(w);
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
  stage,
  tickLine,
  preview,
  assemble,
  gather,
  mergeFacts,
  holdSwitch,
  mergePerHome,
  buildHomes,
  readStore,
  readFacts,
  readHealth,
  readSharedLogin,
  vaultSlotDead,
  factsFile,
  healthFile,
  spawnAlert,
  policyLog,
  truncateTail,
  policyLogFile,
  LOCK_STALE_MS,
};
