'use strict';

/**
 * The panel's local HTTP server (docs/ui-contract.md section 4).
 *
 * Loopback only, a random port, a random token. Every /api/* request carries
 * the token in `x-cs-token`; every /api/* request must name `127.0.0.1:<port>`
 * as its Host, and a request with an Origin must come from that same origin.
 * Static files come from a fixed map of three names, never from a path.
 *
 * Sections (accounts, sessions, machine, disk, free) are collected
 * independently, each with its own timeout, kept in memory and mirrored to
 * `ui-cache/<section>.json`, so `GET /api/state` answers at once with the
 * cached picture and its age while the sections refresh behind it. A collector
 * that fails or times out keeps its last data and reports the reason.
 *
 * `--demo` serves `demo-fixture.json` shifted to the present and answers every
 * POST from it without calling a collector or running anything.
 */

const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const path = require('path');
const childProcess = require('child_process');
const cfg = require('../config');
const { readJsonOrNull, writeJsonLocked, ensureDir } = require('../util');

const VERSION = (() => {
  try {
    return require('../../package.json').version;
  } catch (_) {
    return null;
  }
})();

const WEB_DIR = path.join(__dirname, 'web');
const FIXTURE_FILE = path.join(__dirname, 'demo-fixture.json');
const SECTIONS = ['accounts', 'sessions', 'machine', 'disk', 'free', 'policy'];
const MAX_BODY = 64 * 1024;
const IDLE_MS = 10 * 60 * 1000;
const POLL_ACTIVE_MS = 45 * 1000; // a page polls at most every 30 s when hidden
const DISK_MAX_AGE_MS = 6 * 3600 * 1000;
const AUTO_MEASURE_EVERY_MS = 10 * 60 * 1000;
const DISK_RETRY_MS = 60 * 1000;
const DISK_SCANNING_EVERY_MS = 15 * 1000;

const TIMEOUTS = {
  sessions: 5000,
  machine: 5000,
  accounts: 5000,
  disk: 10000,
  diskFresh: 15 * 60 * 1000, // du runs 120 s per folder, two at a time
  policy: 4000, // file reads: route.json, the measurement store (preview), policy-health.json, the plist
  free: 30000, // derived; catalog re-validates every item (6.6 s measured for 633 items)
  autoMeasure: 90 * 1000,
  measure: 3 * 60 * 1000,
  action: 30 * 1000,
  preview: 30 * 1000,
  apply: 10 * 60 * 1000,
  sharedLogin: 8000, // the cheap reconcile before the accounts collect: no network unless the login is new
};

const EVERY = { sessions: 5000, machine: 5000, accounts: 30000, policy: 30000 };

// The three static files, by URL. Nothing else is ever read from WEB_DIR.
const STATIC = {
  '/': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/app.js': { file: 'app.js', type: 'text/javascript; charset=utf-8' },
  '/app.css': { file: 'app.css', type: 'text/css; charset=utf-8' },
};

const CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "connect-src 'self'",
  "img-src 'self' data:",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');

// Fallback when free.js is missing: the one path the spec protects by name.
const DEFAULT_PROTECTED = ['/Users/home/Code/questo/neocortex'];

function uiFile(demo, home = cfg.switchHome) {
  return path.join(home, demo ? 'ui-demo.json' : 'ui.json');
}

function isAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

function urlOf(ep) {
  return `http://127.0.0.1:${ep.port}/?t=${ep.token}`;
}

/** GET /api/ping on an endpoint; resolves the parsed body or null. Never rejects. */
function ping(ep, timeoutMs = 1500) {
  return request(ep, 'GET', '/api/ping', null, timeoutMs).then((r) => (r && r.status === 200 && r.body && r.body.ok ? r.body : null));
}

/** Minimal JSON client for the CLI and the tests. Resolves {status, body} or null. */
function request(ep, method, pathname, body, timeoutMs = 5000, extraHeaders = {}) {
  return new Promise((resolve) => {
    const data = body == null ? null : Buffer.from(JSON.stringify(body));
    const headers = Object.assign({ 'x-cs-token': ep.token }, extraHeaders);
    if (data) {
      headers['content-type'] = 'application/json';
      headers['content-length'] = data.length;
    }
    const req = http.request({ host: '127.0.0.1', port: ep.port, method, path: pathname, headers, timeout: timeoutMs }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let parsed = null;
        try {
          parsed = raw ? JSON.parse(raw) : null;
        } catch (_) {
          parsed = raw;
        }
        resolve({ status: res.statusCode, headers: res.headers, body: parsed });
      });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', () => resolve(null));
    if (data) req.write(data);
    req.end();
  });
}

/** The registered endpoint when its pid is alive and it answers ping; else null. */
async function liveEndpoint({ demo = false, home } = {}) {
  let ep = null;
  try {
    ep = readJsonOrNull(uiFile(demo, home));
  } catch (_) {
    ep = null;
  }
  if (!ep || !ep.port || !ep.token || !isAlive(ep.pid)) return null;
  const p = await ping(ep);
  return p ? ep : null;
}

// --- helpers ----------------------------------------------------------------

function withTimeout(promise, ms, label) {
  let t;
  const timer = new Promise((_, reject) => {
    t = setTimeout(() => reject(Object.assign(new Error(`timeout ${label}`), { timeout: true, ms })), ms);
    if (t.unref) t.unref();
  });
  return Promise.race([promise, timer]).finally(() => clearTimeout(t));
}

function errText(e, fallback) {
  if (!e) return fallback;
  if (e.timeout) return `לא ענה בזמן (${Math.round(e.ms / 1000)} שנ׳)`;
  if (e.missing) return `המודול ${e.missing} עוד לא קיים`;
  return `${fallback}: ${e.message || e}`;
}

function isPathInside(child, parent) {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** Shift every timestamp in a fixture by `delta` ms (keys ending in At, plus `at`). */
function shiftTimes(value, delta, key) {
  if (Array.isArray(value)) return value.map((v) => shiftTimes(v, delta, key));
  if (value && typeof value === 'object') {
    const out = {};
    for (const k of Object.keys(value)) out[k] = shiftTimes(value[k], delta, k);
    return out;
  }
  if (typeof value === 'number' && key && (key === 'at' || /At$/.test(key) || /^loginEnd/.test(key) || key === 'invalidSince' || key === 'since') && value > 1e12) {
    return value + delta;
  }
  return value;
}

// --- the server -------------------------------------------------------------

/**
 * Build a server. Options (all optional; tests inject them):
 *   demo, demoVariant ('errors'|'empty'), port (0 = random), token,
 *   home (state dir), collectors {accounts, sessions, machine, disk, free},
 *   execFile, now(), idleMs, onIdle(), autoRefresh (default true),
 *   fixture (object) or fixtureFile, measureDelayMs (demo).
 */
function createServer(opts = {}) {
  const demo = !!opts.demo;
  if (demo && !opts.demoVariant && process.env.CLAUDE_SWITCH_DEMO_VARIANT) {
    // lets the app shell's --snapshot --demo render a variant (it has no flag for one)
    opts = Object.assign({}, opts, { demoVariant: process.env.CLAUDE_SWITCH_DEMO_VARIANT });
  }
  const home = opts.home || cfg.switchHome;
  const cacheDir = path.join(home, 'ui-cache');
  const now = opts.now || Date.now;
  const token = opts.token || crypto.randomBytes(32).toString('hex');
  const idleMs = opts.idleMs != null ? opts.idleMs : IDLE_MS;
  const execFile = opts.execFile || childProcess.execFile;
  const autoRefresh = opts.autoRefresh !== false && !demo;
  const injected = opts.collectors || null;
  const actionsFile = path.join(home, 'ui-actions.jsonl');

  let port = null;
  let idleTimer = null;
  let tickTimer = null;
  let lastStateAt = 0;
  let lastAutoMeasureAt = 0;
  let autoMeasuring = null;
  let closed = false;

  const sections = {};
  const inflight = {};
  const attemptedAt = {};
  for (const s of SECTIONS) {
    sections[s] = { collectedAt: null, durationMs: null, error: null, refreshing: false, data: null, fromCache: false };
  }

  // Lazy module access: a missing or broken collector never stops the server.
  function mod(name) {
    if (injected) {
      if (injected[name]) return injected[name];
      throw Object.assign(new Error(`missing ${name}`), { missing: `src/ui/${name}.js` });
    }
    try {
      return require(`./${name}`);
    } catch (e) {
      if (e && e.code === 'MODULE_NOT_FOUND' && String(e.message).startsWith(`Cannot find module './${name}'`)) {
        throw Object.assign(new Error(`missing ${name}`), { missing: `src/ui/${name}.js` });
      }
      throw e;
    }
  }

  /** Modules of the policy layer live in src/, not src/ui; injected in tests as policyTick / policyService. */
  function policyMod(name, injectedKey) {
    if (injected) {
      if (injected[injectedKey]) return injected[injectedKey];
      throw Object.assign(new Error(`missing ${name}`), { missing: `src/${name}.js` });
    }
    try {
      return require(`../${name}`);
    } catch (e) {
      if (e && e.code === 'MODULE_NOT_FOUND' && String(e.message).startsWith(`Cannot find module '../${name}'`)) {
        throw Object.assign(new Error(`missing ${name}`), { missing: `src/${name}.js` });
      }
      throw e;
    }
  }

  /**
   * src/shared-login.js, for the cheap reconcile before each accounts collect.
   * With injected collectors (tests) only an injected `sharedLogin` runs: a
   * test server never reads the machine's Keychain.
   */
  function sharedLoginMod() {
    if (injected) return injected.sharedLogin || null;
    try {
      return require('../shared-login');
    } catch (_) {
      return null;
    }
  }
  function reconcileShared() {
    const sl = demo ? null : sharedLoginMod();
    if (!sl || typeof sl.reconcile !== 'function') return Promise.resolve(null);
    return withTimeout(Promise.resolve().then(() => sl.reconcile({ now: now(), deps: { cheap: true } })), TIMEOUTS.sharedLogin, 'shared-login').catch(() => null);
  }
  /** What shared-login.json says, without the per-generation cache: {current, lastResult, lastEvent} or null. */
  function readSharedLogin() {
    try {
      const j = JSON.parse(fs.readFileSync(path.join(home, 'shared-login.json'), 'utf8'));
      if (!j || typeof j !== 'object') return null;
      return { current: j.current || null, lastResult: j.lastResult || null, lastEvent: j.lastEvent || null };
    } catch (_) {
      return null;
    }
  }

  /** The policy section: never throws; route null with the reason when the module or the file is missing. */
  async function collectPolicy() {
    let mode = 'swap';
    try {
      mode = (opts.config ? opts.config() : cfg.config()).mode || 'swap';
    } catch (_) {
      /* unreadable config: the old mode */
    }
    const out = { route: null, fresh: false, ageMs: null, service: { installed: false, lastTickAt: null }, mode, computed: null, health: null, error: null };
    const errors = [];
    try {
      const t = policyMod('policy-tick', 'policyTick');
      const r = await Promise.resolve(t.readRoute({ now: now() }));
      if (r && r.route) {
        out.route = r.route;
        out.fresh = !!r.fresh;
        out.ageMs = r.ageMs != null ? r.ageMs : null;
        out.service.lastTickAt = r.route.tickAt || null;
      } else {
        const why = r && r.error;
        errors.push(!why || why === 'missing' ? 'אין עדיין route.json: המדיניות לא רצה' : why === 'unreadable' ? 'route.json לא קריא' : `route.json: ${why}`);
      }
    } catch (e) {
      errors.push(e.missing ? `המודול ${e.missing} עוד לא קיים` : `קריאת route.json נכשלה: ${e.message}`);
    }
    try {
      const svc = policyMod('policy-service', 'policyService');
      // launchctl: false keeps this a file stat (the plist exists), never a subprocess
      const st = await Promise.resolve(svc.status({ launchctl: false }));
      if (st) {
        out.service.installed = !!st.installed;
        if (st.lastTickAt != null) out.service.lastTickAt = st.lastTickAt;
      }
    } catch (e) {
      errors.push(e.missing ? `המודול ${e.missing} עוד לא קיים` : `מצב השירות לא נקרא: ${e.message}`);
    }
    // The decision as it would be made now, from the same store the account cards read.
    try {
      const t = policyMod('policy-tick', 'policyTick');
      if (typeof t.preview === 'function') {
        const c = await Promise.resolve(t.preview({ now: now() }));
        const r = c && c.route && typeof c.route === 'object' ? c.route : c;
        if (r && typeof r === 'object') out.computed = Object.assign({}, r, { computedAt: r.computedAt || now() });
      }
    } catch (e) {
      if (!e.missing) errors.push(`החישוב הנוכחי נכשל: ${e.message}`);
    }
    // The tick's own health file: what failed last, and when it tries again.
    try {
      const t = policyMod('policy-tick', 'policyTick');
      if (typeof t.readHealth === 'function') out.health = (await Promise.resolve(t.readHealth({ now: now() }))) || null;
      else throw Object.assign(new Error('no readHealth'), { fallback: true });
    } catch (e) {
      try {
        const raw = fs.readFileSync(path.join(home, 'policy-health.json'), 'utf8');
        const h = JSON.parse(raw);
        out.health = h && typeof h === 'object' ? h : null;
      } catch (e2) {
        if (e2.code !== 'ENOENT') errors.push('policy-health.json לא קריא');
      }
    }
    out.sharedLogin = readSharedLogin();
    out.error = errors.length ? errors.join('; ') : null;
    return out;
  }

  // --- demo fixture ---
  let fixtureCache = null;
  function fixture() {
    if (!fixtureCache) {
      fixtureCache = opts.fixture || JSON.parse(fs.readFileSync(opts.fixtureFile || FIXTURE_FILE, 'utf8'));
    }
    const fx = fixtureCache;
    const shifted = shiftTimes(fx, now() - (fx.fixtureNow || now()));
    if (opts.demoVariant && shifted.variants && shifted.variants[opts.demoVariant]) {
      // a named variant replaces whole sections' data (e.g. "alert": no usable account)
      const v = shifted.variants[opts.demoVariant];
      for (const k of Object.keys(v)) shifted.sections[k] = Object.assign({}, shifted.sections[k], { data: v[k] });
    }
    delete shifted.variants;
    if (opts.demoVariant === 'errors') {
      for (const s of SECTIONS) {
        shifted.sections[s].error = 'לא ענה בזמן (5 שנ׳)';
      }
    } else if (opts.demoVariant === 'empty') {
      shifted.sections.accounts.data = { accounts: [], cofounder: { available: false, error: null } };
      shifted.sections.sessions.data = { herdr: { available: false, error: 'herdr לא נמצא' }, sessions: [], totals: { cpuPct: 0, rssBytes: 0, count: 0 } };
      shifted.sections.machine.data.families = [];
      shifted.sections.machine.data.orphans = [];
      shifted.sections.disk.data = { scanning: false, locations: [], projects: [], worktrees: [] };
      shifted.sections.free.data = { items: [] };
      shifted.sections.policy.data = { route: null, fresh: false, ageMs: null, service: { installed: false, lastTickAt: null }, mode: 'swap', error: 'אין עדיין route.json: המדיניות לא רצה' };
      for (const s of SECTIONS) shifted.sections[s].collectedAt = null;
    }
    return shifted;
  }

  // --- cache ---
  function loadCache() {
    for (const s of SECTIONS) {
      try {
        const c = readJsonOrNull(path.join(cacheDir, `${s}.json`));
        if (c && typeof c === 'object' && 'data' in c) {
          Object.assign(sections[s], {
            collectedAt: c.collectedAt || null,
            durationMs: c.durationMs != null ? c.durationMs : null,
            error: c.error || null,
            data: c.data,
            fromCache: true,
          });
        }
      } catch (_) {
        /* unreadable cache = no cache */
      }
    }
  }

  function saveCache(s) {
    const e = sections[s];
    try {
      ensureDir(cacheDir, 0o700);
      writeJsonLocked(path.join(cacheDir, `${s}.json`), { collectedAt: e.collectedAt, durationMs: e.durationMs, error: e.error, data: e.data });
    } catch (_) {
      /* the cache is an optimisation; never fail a refresh over it */
    }
  }

  function logAction(entry) {
    try {
      ensureDir(home, 0o700);
      fs.appendFileSync(actionsFile, JSON.stringify(Object.assign({ at: now(), source: 'server', demo }, entry)) + '\n', { mode: 0o600 });
    } catch (_) {
      /* logging never breaks an action */
    }
  }

  // --- collection ---
  function runCollector(s, { fresh = false } = {}) {
    if (s === 'policy') return collectPolicy();
    if (s === 'free') {
      const free = mod('free');
      return Promise.resolve().then(() =>
        free.catalog({ disk: sections.disk.data, sessions: sections.sessions.data, machine: sections.machine.data, now: now() })
      ).then((items) => (Array.isArray(items) ? { items } : items && Array.isArray(items.items) ? items : Promise.reject(new Error('catalog did not return a list'))));
    }
    const m = mod(s);
    const deps = {};
    // accounts (contract) and disk (session ids per project) both read the latest sessions.
    if ((s === 'accounts' || s === 'disk') && sections.sessions.data) deps.sessions = sections.sessions.data;
    const args = { now: now(), deps };
    if (s === 'disk') args.fresh = !!fresh;
    return Promise.resolve().then(() => m.collect(args));
  }

  /** Refresh one section; concurrent calls share the in-flight run. Never rejects. */
  function refresh(s, { fresh = false } = {}) {
    if (demo) return Promise.resolve(sections[s]);
    if (inflight[s]) return inflight[s];
    const entry = sections[s];
    const started = now();
    attemptedAt[s] = started;
    entry.refreshing = true;
    const ms = s === 'disk' && fresh ? TIMEOUTS.diskFresh : TIMEOUTS[s];
    // accounts: the shared login is filed into its own account's slot first (cheap path, its own limit).
    const pre = s === 'accounts' ? reconcileShared() : Promise.resolve(null);
    const p = pre
      .then(() => withTimeout(Promise.resolve().then(() => runCollector(s, { fresh })), ms, s))
      .then((data) => {
        if (!data || typeof data !== 'object') throw new Error('empty answer');
        entry.data = data;
        entry.collectedAt = now();
        entry.durationMs = now() - started;
        entry.error = typeof data.error === 'string' && data.error ? data.error : null;
        entry.fromCache = false;
        saveCache(s);
      })
      .catch((e) => {
        entry.error = errText(e, 'האיסוף נכשל');
        entry.durationMs = now() - started;
      })
      .then(() => {
        entry.refreshing = false;
        delete inflight[s];
        if (s === 'disk' || s === 'sessions' || s === 'machine') scheduleFree();
        return entry;
      });
    inflight[s] = p;
    return p;
  }

  let freeQueued = null;
  function scheduleFree() {
    if (freeQueued) return freeQueued;
    freeQueued = new Promise((r) => setImmediate(r)).then(() => {
      freeQueued = null;
      return refresh('free');
    });
    return freeQueued;
  }

  function runAutoMeasure() {
    if (demo || autoMeasuring) return autoMeasuring;
    lastAutoMeasureAt = now();
    let m;
    try {
      m = mod('accounts');
    } catch (_) {
      return null;
    }
    if (typeof m.autoMeasure !== 'function') return null;
    const deps = sections.sessions.data ? { sessions: sections.sessions.data } : {};
    autoMeasuring = withTimeout(Promise.resolve().then(() => m.autoMeasure({ now: now(), deps })), TIMEOUTS.autoMeasure, 'autoMeasure')
      .catch(() => null)
      .then(() => refresh('accounts'))
      .finally(() => {
        autoMeasuring = null;
      });
    return autoMeasuring;
  }

  /** Initial pass: every section once, accounts after sessions, then one autoMeasure. */
  function refreshAll() {
    const sess = refresh('sessions');
    const mach = refresh('machine');
    const dsk = refresh('disk', { fresh: false });
    const acc = sess.then(() => refresh('accounts')).then(() => runAutoMeasure());
    const pol = refresh('policy');
    return Promise.all([sess, mach, dsk, acc, pol]).then(() => scheduleFree());
  }

  function pollingActive() {
    return now() - lastStateAt < POLL_ACTIVE_MS;
  }

  function tick() {
    if (closed || demo || !pollingActive()) return;
    const t = now();
    for (const s of ['sessions', 'machine', 'accounts', 'policy']) {
      if (!inflight[s] && t - (attemptedAt[s] || 0) >= EVERY[s]) {
        if (s === 'accounts' && inflight.sessions) continue;
        refresh(s);
      }
    }
    if (!autoMeasuring && t - lastAutoMeasureAt >= AUTO_MEASURE_EVERY_MS) runAutoMeasure();
    const d = sections.disk;
    // The cached read keeps the cache's instant; a size older than 6 h triggers one rescan.
    if (!inflight.disk && d.collectedAt && t - d.collectedAt > DISK_MAX_AGE_MS && t - (attemptedAt.disk || 0) >= 10 * 60 * 1000) {
      refresh('disk', { fresh: true });
    } else if (!inflight.disk && (d.error || !d.collectedAt) && t - (attemptedAt.disk || 0) >= DISK_RETRY_MS) {
      // A failed or timed-out cached read is retried soon.
      refresh('disk', { fresh: false });
    } else if (!inflight.disk && d.data && d.data.scanning && t - (attemptedAt.disk || 0) >= DISK_SCANNING_EVERY_MS) {
      // disk.js sizes folders in the background; re-read its cache so sizes fill in as they arrive.
      refresh('disk', { fresh: false });
    }
  }

  // --- state ---
  function stateBody() {
    if (demo) {
      const fx = fixture();
      return { generatedAt: now(), demo: true, sections: fx.sections };
    }
    const out = {};
    for (const s of SECTIONS) out[s] = Object.assign({}, sections[s]);
    return { generatedAt: now(), demo: false, sections: out };
  }

  function currentSections() {
    return stateBody().sections;
  }

  /** Every path the current state lists (locations, projects, worktrees), with its protected flag. */
  function listedPaths() {
    const disk = currentSections().disk.data;
    const out = new Map();
    if (!disk) return out;
    for (const l of disk.locations || []) if (l && l.path) out.set(l.path, l.tier === 'protected');
    for (const p of disk.projects || []) if (p && p.path) out.set(p.path, !!p.protected);
    for (const w of disk.worktrees || []) if (w && w.path) out.set(w.path, !!w.protected);
    return out;
  }

  function isProtectedPath(p) {
    try {
      const free = mod('free');
      if (typeof free.isProtected === 'function') return !!free.isProtected(p);
    } catch (_) {
      /* fall through to the built-in rule */
    }
    const list = DEFAULT_PROTECTED;
    let real = p;
    try {
      real = fs.realpathSync(p);
    } catch (_) {
      /* a missing path is checked as written */
    }
    return list.some((prot) => [p, real].some((x) => isPathInside(x, prot) || isPathInside(prot, x)));
  }

  // --- demo answers ---
  function demoAnswer(route, body) {
    const fx = fixture();
    const canned = fx.canned || {};
    const S = fx.sections;
    switch (route) {
      case 'refresh': {
        const sec = Object.assign({}, S[body.section], { collectedAt: now(), durationMs: 40, error: null, refreshing: false });
        return { status: 200, body: Object.assign({ ok: true, section: body.section }, sec) };
      }
      case 'measure': {
        const accounts = (S.accounts.data && S.accounts.data.accounts) || [];
        const targets = body.target === 'all' ? accounts : accounts.filter((a) => a.key === body.target);
        if (!targets.length) return { status: 404, body: { ok: false, error: 'אין חשבון כזה' } };
        const refreshMode = !!(body.allowRefresh || body.probe);
        const results = targets.map((a) => {
          const c = (canned.measure || {})[a.key] || {};
          const v = (refreshMode && c.refresh) || c.plain || { via: 'none', state: 'unknown', stateReason: 'אין מדידה בהדגמה', after: [] };
          const after = (v.after || []).map((w) => Object.assign({}, w, { at: now(), provenance: 'measured', expired: false }));
          return {
            key: a.key,
            email: a.email,
            via: v.via,
            state: v.state,
            stateReason: v.stateReason || null,
            before: a.windows || [],
            after,
            identity: v.identity || { email: a.email, accountUuid: a.key.startsWith('label:') ? null : a.key, matches: v.state === 'ok' ? true : null },
            refreshedToken: !!(refreshMode && body.allowRefresh && v.state === 'ok'),
            probed: !!(refreshMode && body.probe && v.state === 'ok'),
            tookMs: v.tookMs || 900,
          };
        });
        return { status: 200, body: { ok: true, demo: true, results } };
      }
      case 'pane/focus':
        return { status: 200, body: { ok: true, demo: true, error: null } };
      case 'pane/close':
        return { status: 200, body: { ok: true, demo: true, error: null, closed: true, workspaceClosed: false } };
      case 'free/preview': {
        const items = (S.free.data && S.free.data.items) || [];
        const refusedCanned = canned.refuse || {};
        const chosen = [];
        const refused = [];
        for (const id of body.ids) {
          const it = items.find((x) => x.id === id);
          if (!it) refused.push({ id, reason: 'הפריט כבר לא קיים' });
          else if (refusedCanned[id]) refused.push({ id, reason: refusedCanned[id] });
          else chosen.push(it);
        }
        const totalBytes = chosen.reduce((a, it) => a + (it.bytes || 0), 0);
        return { status: 200, body: { ok: true, demo: true, planId: `demo-${crypto.randomBytes(6).toString('hex')}`, items: chosen, totalBytes, refused } };
      }
      case 'free/apply': {
        const failCanned = canned.applyFail || {};
        const chosen = demoPlans.get(body.planId);
        if (!chosen) return { status: 404, body: { ok: false, error: 'התוכנית פגה - פתח סקירה מחדש' } };
        const results = chosen.map((it) =>
          failCanned[it.id] ? { id: it.id, ok: false, error: failCanned[it.id], bytes: 0 } : { id: it.id, ok: true, error: null, bytes: it.bytes || 0 }
        );
        const okItems = chosen.filter((it) => !failCanned[it.id]);
        const immediate = okItems.filter((it) => it.verb === 'delete' || it.verb === 'truncate').reduce((a, it) => a + (it.bytes || 0), 0);
        const trashed = okItems.filter((it) => it.verb === 'trash').reduce((a, it) => a + (it.bytes || 0), 0);
        // A volume measurement never equals the sum exactly; the fixture says by how much.
        const volumeFreedBytes = Math.round(immediate * (canned.volumeRatio || 0.97));
        return { status: 200, body: { ok: true, demo: true, results, volumeFreedBytes, trashedBytes: trashed } };
      }
      default:
        return null;
    }
  }
  const demoPlans = new Map();

  // --- HTTP plumbing ---
  function baseHeaders(type) {
    return {
      'Content-Type': type,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Cross-Origin-Resource-Policy': 'same-origin',
    };
  }

  function sendJson(res, status, obj) {
    const body = Buffer.from(JSON.stringify(obj));
    const h = baseHeaders('application/json; charset=utf-8');
    h['Content-Length'] = body.length;
    res.writeHead(status, h);
    res.end(body);
  }

  function fail(res, status, error) {
    sendJson(res, status, { ok: false, error });
  }

  function tokenOk(req) {
    try {
      const got = req.headers['x-cs-token'];
      if (typeof got !== 'string') return false;
      const a = Buffer.from(got, 'utf8');
      const b = Buffer.from(token, 'utf8');
      // Compare byte lengths: a non-ASCII header of the right character count is longer in bytes.
      if (a.length !== b.length) return false;
      return crypto.timingSafeEqual(a, b);
    } catch (_) {
      return false;
    }
  }

  function originOk(req) {
    const expectHost = `127.0.0.1:${port}`;
    if (req.headers.host !== expectHost) return false;
    const origin = req.headers.origin;
    if (origin != null && origin !== `http://${expectHost}`) return false;
    return true;
  }

  function readBody(req) {
    return new Promise((resolve, reject) => {
      const declared = Number(req.headers['content-length'] || 0);
      if (declared > MAX_BODY) {
        reject(Object.assign(new Error('too large'), { status: 413 }));
        req.resume();
        return;
      }
      let size = 0;
      const chunks = [];
      let done = false;
      req.on('data', (c) => {
        if (done) return;
        size += c.length;
        if (size > MAX_BODY) {
          done = true;
          reject(Object.assign(new Error('too large'), { status: 413 }));
          req.resume();
          return;
        }
        chunks.push(c);
      });
      req.on('end', () => {
        if (done) return;
        done = true;
        const raw = Buffer.concat(chunks).toString('utf8');
        if (!raw.trim()) return resolve({});
        try {
          const v = JSON.parse(raw);
          if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('not an object');
          resolve(v);
        } catch (_) {
          reject(Object.assign(new Error('bad json'), { status: 400 }));
        }
      });
      req.on('error', (e) => {
        if (!done) reject(e);
      });
    });
  }

  function touch() {
    if (idleTimer) clearTimeout(idleTimer);
    if (closed || !idleMs) return;
    idleTimer = setTimeout(() => {
      if (opts.onIdle) opts.onIdle();
      else {
        close().then(() => process.exit(0));
      }
    }, idleMs);
  }

  function serveStatic(req, res, pathname) {
    const entry = Object.prototype.hasOwnProperty.call(STATIC, pathname) ? STATIC[pathname] : null;
    if (!entry || (req.method !== 'GET' && req.method !== 'HEAD')) return fail(res, 404, 'לא נמצא');
    let buf;
    try {
      buf = fs.readFileSync(path.join(WEB_DIR, entry.file));
    } catch (_) {
      return fail(res, 404, 'לא נמצא');
    }
    const h = baseHeaders(entry.type);
    h['Content-Length'] = buf.length;
    if (entry.file === 'index.html') h['Content-Security-Policy'] = CSP;
    res.writeHead(200, h);
    res.end(req.method === 'HEAD' ? undefined : buf);
  }

  async function handleApi(req, res, pathname) {
    if (!tokenOk(req)) return fail(res, 401, 'חסר אסימון או שהוא שגוי');
    if (!originOk(req)) return fail(res, 403, 'מקור הבקשה אינו הפאנל');

    if (req.method === 'GET') {
      if (pathname === '/api/ping') return sendJson(res, 200, { ok: true, pid: process.pid, version: VERSION, demo });
      if (pathname === '/api/state') {
        lastStateAt = now();
        // A page that starts polling after a quiet spell gets a fresh pass at once.
        if (!demo) setImmediate(tick);
        return sendJson(res, 200, stateBody());
      }
      return fail(res, 404, 'לא נמצא');
    }
    if (req.method !== 'POST') return fail(res, 405, 'שיטה לא נתמכת');

    const routes = ['refresh', 'measure', 'pane/focus', 'pane/close', 'free/preview', 'free/apply', 'open', 'quit'];
    const route = pathname.slice('/api/'.length);
    if (!routes.includes(route)) return fail(res, 404, 'לא נמצא');

    const ctype = String(req.headers['content-type'] || '');
    if (!/^application\/json\b/i.test(ctype)) return fail(res, 415, 'הבקשה חייבת להיות JSON');
    let body;
    try {
      body = await readBody(req);
    } catch (e) {
      if (e.status === 413) return fail(res, 413, 'הבקשה גדולה מדי');
      return fail(res, 400, 'JSON לא תקין');
    }

    if (route === 'quit') {
      sendJson(res, 200, { ok: true });
      setImmediate(() => {
        if (opts.onQuit) opts.onQuit();
        else close().then(() => process.exit(0));
      });
      return undefined;
    }

    // Validate inputs before anything runs.
    const bad = validate(route, body);
    if (bad) return fail(res, 400, bad);

    if (route === 'open') return handleOpen(res, body);

    if (demo) {
      if (route === 'measure') await new Promise((r) => setTimeout(r, opts.measureDelayMs != null ? opts.measureDelayMs : 1400));
      const a = demoAnswer(route, body);
      if (route === 'free/preview' && a.body.planId) demoPlans.set(a.body.planId, a.body.items);
      return sendJson(res, a.status, a.body);
    }

    try {
      const out = await realAction(route, body);
      return sendJson(res, out.status || 200, out.body);
    } catch (e) {
      return fail(res, 500, errText(e, 'הפעולה נכשלה'));
    }
  }

  function validate(route, b) {
    const str = (v) => typeof v === 'string' && v.length > 0 && v.length < 4096;
    switch (route) {
      case 'refresh':
        return SECTIONS.includes(b.section) ? null : 'סעיף לא מוכר';
      case 'measure':
        return str(b.target) ? null : 'חסר יעד למדידה';
      case 'pane/focus':
        return str(b.id) ? null : 'חסר מזהה חלונית';
      case 'pane/close': {
        if (!str(b.id)) return 'חסר מזהה חלונית';
        const e = b.expect;
        if (e == null) return null;
        if (typeof e !== 'object' || Array.isArray(e)) return 'expect לא תקין';
        for (const k of ['cwd', 'sessionId']) if (e[k] != null && (typeof e[k] !== 'string' || e[k].length > 4096)) return `expect.${k} לא תקין`;
        return null;
      }
      case 'free/preview':
        return Array.isArray(b.ids) && b.ids.length > 0 && b.ids.length <= 2000 && b.ids.every(str) ? null : 'רשימת פריטים לא תקינה';
      case 'free/apply':
        return str(b.planId) ? null : 'חסר מזהה תוכנית';
      case 'open':
        if (!str(b.path) || !path.isAbsolute(b.path)) return 'נתיב לא תקין';
        return b.with === 'finder' || b.with === 'disktree' ? null : 'יעד פתיחה לא מוכר';
      default:
        return null;
    }
  }

  function handleOpen(res, body) {
    const listed = listedPaths();
    if (!listed.has(body.path)) return fail(res, 403, 'הנתיב לא מופיע במצב הנוכחי');
    if (listed.get(body.path) || isProtectedPath(body.path)) return fail(res, 403, 'נתיב מוגן - לא נפתח');
    const args = body.with === 'finder' ? ['-R', body.path] : ['-a', 'disktree', '--args', body.path];
    if (demo) return sendJson(res, 200, { ok: true, demo: true, error: null });
    return new Promise((resolve) => {
      execFile('/usr/bin/open', args, { timeout: 10000 }, (err) => {
        logAction({ verb: `open_${body.with}`, target: body.path, outcome: err ? 'error' : 'ok' });
        if (err) sendJson(res, 200, { ok: false, error: body.with === 'disktree' ? 'disktree לא נפתח' : 'Finder לא נפתח' });
        else sendJson(res, 200, { ok: true, error: null });
        resolve();
      });
    });
  }

  async function realAction(route, b) {
    switch (route) {
      case 'refresh': {
        if (b.section === 'disk') {
          // A rescan can take minutes: start it and answer with the section as it stands.
          refresh('disk', { fresh: true });
          return { body: Object.assign({ ok: true, section: 'disk', started: true }, sections.disk) };
        }
        const e = await refresh(b.section);
        return { body: Object.assign({ ok: !e.error, section: b.section }, e) };
      }
      case 'measure': {
        const m = mod('accounts');
        const deps = sections.sessions.data ? { sessions: sections.sessions.data } : {};
        // "all" is a plain read of every login: one click never refreshes, probes or retries many logins.
        const one = b.target !== 'all';
        const flags = { allowRefresh: one && !!b.allowRefresh, probe: one && !!b.probe, retryDead: one && b.retryDead === true };
        const r = await withTimeout(
          Promise.resolve().then(() => m.measure(b.target, Object.assign({}, flags, { now: now(), deps }))),
          TIMEOUTS.measure,
          'measure'
        );
        logAction({ verb: 'measure', target: b.target, allowRefresh: flags.allowRefresh, probe: flags.probe, retryDead: flags.retryDead, outcome: r && r.results ? r.results.map((x) => x.state).join(',') : 'error' });
        refresh('accounts');
        return { body: Object.assign({ ok: true }, r) };
      }
      case 'pane/focus': {
        const r = await withTimeout(Promise.resolve().then(() => mod('sessions').focusPane(b.id, {})), TIMEOUTS.action, 'focus');
        logAction({ verb: 'focus_pane', target: b.id, outcome: r && r.ok ? 'ok' : (r && r.error) || 'error' });
        return { body: r || { ok: false, error: 'אין תשובה' } };
      }
      case 'pane/close': {
        const r = await withTimeout(
          Promise.resolve().then(() =>
            mod('sessions').closePane(b.id, {
              confirmLimit: b.confirmLimit === true,
              // what the confirmation dialog showed; sessions.js refuses when the pane no longer matches
              expect: b.expect ? { cwd: b.expect.cwd == null ? null : b.expect.cwd, sessionId: b.expect.sessionId == null ? null : b.expect.sessionId } : null,
            })
          ),
          TIMEOUTS.action,
          'close'
        );
        // The closer itself logs `close_pane` when it acts; this line records the request, refusals included.
        logAction({ verb: 'close_pane_request', target: b.id, outcome: r && r.ok ? 'closed' : (r && r.error) || 'error' });
        refresh('sessions');
        return { body: r || { ok: false, error: 'אין תשובה' } };
      }
      case 'free/preview': {
        const r = await withTimeout(Promise.resolve().then(() => mod('free').preview(b.ids, {})), TIMEOUTS.preview, 'preview');
        return { body: Object.assign({ ok: true }, r) };
      }
      case 'free/apply': {
        const r = await withTimeout(Promise.resolve().then(() => mod('free').apply(b.planId, {})), TIMEOUTS.apply, 'apply');
        // free.js writes one line per applied item; the server writes only this summary.
        const res = (r && r.results) || [];
        logAction({
          verb: 'free_apply_summary',
          target: b.planId,
          outcome: !r || !r.results ? 'error' : r.error ? 'refused' : 'done',
          error: (r && r.error) || null,
          okCount: res.filter((x) => x.ok).length,
          failedCount: res.filter((x) => !x.ok).length,
          volumeFreedBytes: r ? r.volumeFreedBytes : null,
        });
        Promise.all([refresh('sessions'), refresh('machine'), refresh('disk')]).then(() => scheduleFree());
        return { body: Object.assign({ ok: !(r && r.error) }, r) };
      }
      default:
        return { status: 404, body: { ok: false, error: 'לא נמצא' } };
    }
  }

  const server = http.createServer((req, res) => {
    touch();
    let pathname;
    try {
      pathname = new URL(req.url, 'http://127.0.0.1').pathname;
    } catch (_) {
      return fail(res, 400, 'כתובת לא תקינה');
    }
    if (pathname.startsWith('/api/') || pathname === '/api') {
      handleApi(req, res, pathname).catch((e) => {
        if (!res.headersSent) fail(res, 500, errText(e, 'שגיאה פנימית'));
      });
      return undefined;
    }
    return serveStatic(req, res, pathname);
  });
  server.keepAliveTimeout = 5000;

  function listen() {
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(opts.port || 0, '127.0.0.1', () => {
        server.removeListener('error', reject);
        port = server.address().port;
        if (!demo) loadCache();
        touch();
        if (autoRefresh) {
          refreshAll();
          tickTimer = setInterval(tick, 1000);
        }
        resolve({ port, token, url: urlOf({ port, token }) });
      });
    });
  }

  function close() {
    closed = true;
    if (idleTimer) clearTimeout(idleTimer);
    if (tickTimer) clearInterval(tickTimer);
    return new Promise((resolve) => {
      server.close(() => resolve());
      if (server.closeAllConnections) server.closeAllConnections();
    });
  }

  return {
    listen,
    close,
    refresh,
    refreshAll,
    loadCache,
    sections,
    get port() {
      return port;
    },
    token,
    server,
    _tick: tick,
  };
}

/**
 * Entry of `claude-switch ui --serve`. Reuses a live server when one answers;
 * otherwise listens, writes ui.json (0600) and removes it on exit.
 * Resolves {reused, url, port, pid, instance}.
 */
async function serve(opts = {}) {
  const demo = !!opts.demo;
  const home = opts.home || cfg.switchHome;
  const file = uiFile(demo, home);
  const live = await liveEndpoint({ demo, home });
  if (live) return { reused: true, url: urlOf(live), port: live.port, pid: live.pid };

  const instance = createServer(Object.assign({}, opts, { home }));
  const { port, token } = await instance.listen();
  const startedAt = Date.now();
  ensureDir(home, 0o700);
  writeJsonLocked(file, { pid: process.pid, port, token, startedAt, demo });
  try {
    fs.chmodSync(file, 0o600);
  } catch (_) {
    /* best-effort */
  }

  const cleanup = () => {
    try {
      const cur = readJsonOrNull(file);
      if (cur && cur.pid === process.pid && cur.port === port) fs.unlinkSync(file);
    } catch (_) {
      /* already gone */
    }
  };
  if (opts.installExitHandlers !== false) {
    process.on('exit', cleanup);
    for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
      process.on(sig, () => {
        instance.close().finally(() => process.exit(0));
      });
    }
  }
  return { reused: false, url: urlOf({ port, token }), port, pid: process.pid, instance, cleanup };
}

module.exports = {
  createServer,
  serve,
  liveEndpoint,
  ping,
  request,
  uiFile,
  urlOf,
  shiftTimes,
  SECTIONS,
  STATIC,
  CSP,
  MAX_BODY,
  TIMEOUTS,
};
