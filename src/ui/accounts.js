'use strict';

/**
 * Accounts and their limit windows, keyed by accountUuid (SPEC section 2,
 * contract section 2).
 *
 * Sources merged per account:
 *   a. the claude-switch vault (labels, identity, dead-login marks, token expiry)
 *   b. Keychain logins: the shared one and each ~/.claude-envs/<name>, read
 *      from the COFOUNDER feed when it is available, natively otherwise
 *   c. estimates/<id>.json (always provenance "estimate")
 *   d. fresh status-line samples rate/*.json, attributed to the login whose
 *      config dir runs the reporting session (provenance "sample")
 *   e. usage/<accountKey>.json, readings this module measured itself
 *
 * Provenance rules: per window kind the newest reading wins, except that an
 * estimate never outranks a measured or sampled reading; a measured reading
 * older than 30 minutes is an estimate; a reading whose reset instant has
 * passed has percent null and expired true. Nothing is computed forward.
 *
 * Token rules (SPEC "Token handling"): tokens live only in local variables of
 * the measuring call and go only into the Authorization header. A Keychain
 * login is never refreshed here. A vault account is refreshed only when the
 * caller passes allowRefresh, only through health.verifyAccount, never when
 * its refresh token equals a Keychain item's, and the active shared login is
 * always measured through the Keychain item.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const childProcess = require('child_process');
const cfg = require('../config');
const vaultMod = require('../vault');
const creds = require('../creds');
const health = require('../health');
const { writeJsonLocked, ensureDir } = require('../util');
const usage = require('./usage');
const cofounderMod = require('./cofounder');

const MEASURED_FRESH_MS = 30 * 60 * 1000;
const SAMPLE_FRESH_MS = 10 * 60 * 1000;
const AUTO_STALE_MS = 10 * 60 * 1000;
const ACCESS_SLACK_MS = 60 * 1000;
const SHARED_SERVICE = 'Claude Code-credentials';
const ENV_PREFIX = 'Claude Code-credentials-';

const usageDir = () => path.join(cfg.switchHome, 'usage');

// --- small helpers -------------------------------------------------------------

function pad2(n) {
  return String(n).padStart(2, '0');
}
function fmtLocal(ms) {
  if (ms == null) return '?';
  const d = new Date(ms);
  return `${pad2(d.getDate())}.${pad2(d.getMonth() + 1)} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}
function isUuid(s) {
  return typeof s === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);
}
function safeName(key) {
  return String(key).replace(/[^A-Za-z0-9._-]/g, '_');
}
function readJson(fsx, file) {
  try {
    return JSON.parse(fsx.readFileSync(file, 'utf8'));
  } catch (_) {
    return null;
  }
}
function envService(dir) {
  return ENV_PREFIX + crypto.createHash('sha256').update(dir).digest('hex').slice(0, 8);
}

const KIND_ORDER = (k) => (k === 'five_hour' ? 0 : k === 'weekly_all' ? 1 : k.startsWith('weekly_scoped:') ? 2 : 3);

function kindLabel(kind, scopeName) {
  if (kind === 'five_hour') return '5 שעות';
  if (kind === 'weekly_all') return 'שבועי (הכל)';
  if (kind.startsWith('weekly_scoped:')) {
    const key = kind.slice('weekly_scoped:'.length);
    const name = scopeName || (key === 'fable' ? 'Fable' : key);
    return `שבועי ${name}`;
  }
  return kind;
}

const USERS_HE = { donna: 'דונה' };

// The feed's stored `state` is the word of its last measurement, history, not
// a reading of now: only a 401/403 (invalid_login) and an unknown login carry
// over. Whether a login exists comes from the feed's Keychain fields.
const STATE_FROM_FEED = {
  ok: 'ok',
  expired: 'expired',
  invalid_login: 'invalid',
  unreachable: 'ok',
  unknown_login: 'unknown',
};

/**
 * A feed login's state now. Definite only when the feed says it read the
 * Keychain: keychain === true (no access and no refresh token: no_login), or
 * keychain === false from a feed that explicitly reports keychain_error: null
 * (a clean not-found). keychain null, missing, or false from an old feed that
 * cannot tell a failed read from a missing item: unknown.
 */
function feedLoginState(l, exp, now) {
  const own = (k) => Object.prototype.hasOwnProperty.call(l, k);
  if (l.keychain === true) {
    if (exp == null && !l.has_refresh) return { state: 'no_login', reason: 'אין כניסה ב-Keychain' };
    if (exp == null || exp <= now + ACCESS_SLACK_MS) return { state: 'expired', reason: exp ? `הטוקן פג ב-${fmtLocal(exp)}` : 'הטוקן פג' };
    const st = STATE_FROM_FEED[l.state] || 'ok';
    return { state: st, reason: st === 'invalid' ? 'שרת השימוש דחה את הטוקן' : st === 'unknown' ? 'COFOUNDER לא מכיר את הכניסה' : null };
  }
  if (l.keychain === false && own('keychain_error') && l.keychain_error === null) return { state: 'no_login', reason: 'אין כניסה ב-Keychain' };
  const why = typeof l.keychain_error === 'string' && l.keychain_error ? ` (${l.keychain_error})` : '';
  return { state: 'unknown', reason: `COFOUNDER לא הצליח לקרוא את ה-Keychain${why}; לא ידוע אם יש כניסה` };
}

function planFromTier(tier, sub) {
  const t = String(tier || '');
  const m = t.match(/max_(\d+)x/i);
  if (m) return `Max ${m[1]}x`;
  if (/max/i.test(t) || /max/i.test(String(sub || ''))) return 'Max';
  if (/pro/i.test(t) || /pro/i.test(String(sub || ''))) return 'Pro';
  if (/team/i.test(t) || /team/i.test(String(sub || ''))) return 'Team';
  return null;
}

function resolveDeps(deps = {}) {
  return {
    home: deps.home || os.homedir(),
    fs: deps.fs || fs,
    execFile: deps.execFile || childProcess.execFile,
    keychainRead: deps.keychainRead || null,
    fetch: deps.fetch || null,
    fetchProfile: deps.fetchProfile || creds.fetchProfile,
    refreshBlob: deps.refreshBlob || creds.refreshBlob,
    cofounder: deps.cofounder || cofounderMod,
    vault: deps.vault || vaultMod,
    sessions: deps.sessions || null,
    measureTimeoutMs: deps.measureTimeoutMs || 12000,
    feedBudgetMs: deps.feedBudgetMs || 10000,
    psList: deps.psList || null,
    pidAlive: deps.pidAlive || null,
  };
}

// --- Keychain (read only) --------------------------------------------------------

/**
 * Read one Keychain item. Three outcomes, never more:
 *   {found: true, oauth}          a readable blob with the oauth key
 *   {found: false}                a clean "no such item" (security exit 44)
 *   {found: null, error}          anything else: timeout, locked keychain,
 *                                 other exit status, spawn error, empty
 *                                 output, unparsable JSON, no oauth key
 * Callers that guard a refresh must treat found:null as "cannot tell".
 * The token values stay in the returned oauth object, which callers keep in
 * locals and never return. An injected deps.keychainRead returns the raw blob
 * string, null for a clean not-found, and throws (or rejects) for an error.
 */
function parseBlob(raw) {
  const text = String(raw == null ? '' : raw).replace(/\n$/, '');
  if (!text.trim()) return { found: null, oauth: null, error: 'empty output' };
  let o;
  try {
    o = JSON.parse(text);
  } catch (_) {
    return { found: null, oauth: null, error: 'blob is not JSON' };
  }
  const oauth = o && typeof o === 'object' ? o[cfg.OAUTH_KEY] : null;
  if (!oauth || typeof oauth !== 'object') return { found: null, oauth: null, error: `blob has no ${cfg.OAUTH_KEY}` };
  return { found: true, oauth };
}

function keychainOauth(service, d) {
  if (d.keychainRead) {
    return Promise.resolve()
      .then(() => d.keychainRead(service))
      .then(
        (raw) => (raw === null || raw === undefined ? { found: false, oauth: null } : parseBlob(raw)),
        (e) => ({ found: null, oauth: null, error: String((e && e.message) || e || 'read failed').slice(0, 200) })
      );
  }
  return new Promise((resolve) => {
    try {
      d.execFile(
        'security',
        ['find-generic-password', '-s', service, '-a', cfg.keychainAccount, '-w'],
        { timeout: 10000, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 },
        (err, stdout, stderr) => {
          if (err) {
            if (err.killed || err.signal) return resolve({ found: null, oauth: null, error: 'security timed out' });
            if (err.code === 44 || /could not be found/i.test(String(stderr || ''))) return resolve({ found: false, oauth: null });
            const why = String(stderr || err.message || '').trim().split('\n').pop() || `exit ${err.code}`;
            return resolve({ found: null, oauth: null, error: `security: ${why}`.slice(0, 200) });
          }
          resolve(parseBlob(stdout));
        }
      );
    } catch (e) {
      resolve({ found: null, oauth: null, error: `spawn: ${String((e && e.message) || e)}`.slice(0, 200) });
    }
  });
}

function oauthMeta(oauth) {
  const o = oauth || {};
  return {
    accountUuid: typeof o.accountUuid === 'string' ? o.accountUuid : null,
    expiresAt: typeof o.expiresAt === 'number' ? o.expiresAt : null,
    refreshTokenExpiresAt: typeof o.refreshTokenExpiresAt === 'number' ? o.refreshTokenExpiresAt : null,
    hasAccess: typeof o.accessToken === 'string' && o.accessToken.length > 0,
    hasRefresh: typeof o.refreshToken === 'string' && o.refreshToken.length > 0,
    plan: planFromTier(o.rateLimitTier, o.subscriptionType),
  };
}

/** The Keychain logins this machine holds: shared first, then each env dir. */
function keychainLoginDefs(d) {
  const out = [{ id: 'shared', kind: 'shared', name: 'shared', dir: path.join(d.home, '.claude'), service: SHARED_SERVICE }];
  const root = path.join(d.home, '.claude-envs');
  let names = [];
  try {
    names = d.fs.readdirSync(root).sort();
  } catch (_) {
    names = [];
  }
  for (const n of names) {
    if (n.startsWith('.')) continue;
    const dir = path.join(root, n);
    try {
      if (!d.fs.statSync(dir).isDirectory()) continue;
    } catch (_) {
      continue;
    }
    out.push({ id: `env:${n}`, kind: 'env', name: n, dir, service: envService(dir) });
  }
  return out;
}

function identityFromDir(d, def) {
  const file = def.kind === 'shared' ? path.join(d.home, '.claude.json') : path.join(def.dir, '.claude.json');
  const j = readJson(d.fs, file);
  return (j && j.oauthAccount) || null;
}

// --- readings ------------------------------------------------------------------

function storeFile(key) {
  return path.join(usageDir(), `${safeName(key)}.json`);
}
function loadStore(d, key) {
  const s = readJson(d.fs, storeFile(key));
  return s && typeof s === 'object' ? s : null;
}
function saveStore(key, store) {
  ensureDir(usageDir(), 0o700);
  writeJsonLocked(storeFile(key), store);
}

function estimateReadings(d, vaultId) {
  const e = readJson(d.fs, path.join(cfg.estimatesDir, `${safeName(vaultId)}.json`));
  if (!e || typeof e !== 'object') return [];
  const at = typeof e.updatedAt === 'number' ? e.updatedAt : null;
  const origin = `הערכה של claude-switch מדגימה ישנה של שורת המצב (${vaultId})`;
  const out = [];
  if (typeof e.fhPct === 'number') out.push({ kind: 'five_hour', percent: e.fhPct, resetsAt: e.fhResetsAt || null, at, provenance: 'estimate', origin, via: `estimates/${vaultId}` });
  if (typeof e.sdPct === 'number') out.push({ kind: 'weekly_all', percent: e.sdPct, resetsAt: e.sdResetsAt || null, at, provenance: 'estimate', origin, via: `estimates/${vaultId}` });
  return out;
}

function sanitizeCwd(cwd) {
  return String(cwd).replace(/[^a-zA-Z0-9]/g, '-');
}

/** A session's transcript under <dir>/projects: {file, mtimeMs}, or null. */
function transcriptOf(d, dir, sessionId, cwd) {
  const proj = path.join(dir, 'projects');
  const file = `${sessionId}.jsonl`;
  if (cwd) {
    try {
      const f = path.join(proj, sanitizeCwd(cwd), file);
      return { file: f, mtimeMs: d.fs.statSync(f).mtimeMs };
    } catch (_) {
      /* scan below */
    }
  }
  let subs = [];
  try {
    subs = d.fs.readdirSync(proj);
  } catch (_) {
    return null;
  }
  for (const s of subs) {
    try {
      const f = path.join(proj, s, file);
      return { file: f, mtimeMs: d.fs.statSync(f).mtimeMs };
    } catch (_) {
      /* next */
    }
  }
  return null;
}

/** Last write of a session's transcript under <dir>/projects, or null. */
function transcriptMtime(d, dir, sessionId, cwd) {
  const t = transcriptOf(d, dir, sessionId, cwd);
  return t ? t.mtimeMs : null;
}

const OWNER_TAIL_BYTES = 256 * 1024;
const ownerCache = new Map(); // sessionId -> {mtimeMs, file, owner}

/**
 * The account a session belongs to, from its transcript tail: the newest
 * `session-owner` record's accountUuid. Unknown (null) when there is none,
 * the file cannot be read, or a `credential_org` attachment names another
 * organization than that record (the session was continued on another
 * account through the CLI's chooser; the record keeps the original owner).
 * Never inferred from which login sits in the session's config dir.
 */
function sessionOwner(d, t, sessionId) {
  const hit = ownerCache.get(sessionId);
  if (hit && hit.file === t.file && hit.mtimeMs === t.mtimeMs) return hit.owner;
  let owner = null;
  try {
    const fd = d.fs.openSync(t.file, 'r');
    let text;
    try {
      const size = d.fs.fstatSync(fd).size;
      const len = Math.min(size, OWNER_TAIL_BYTES);
      const buf = Buffer.alloc(len);
      let off = 0;
      while (off < len) {
        const n = d.fs.readSync(fd, buf, off, len - off, size - len + off);
        if (n <= 0) break;
        off += n;
      }
      text = buf.slice(0, off).toString('utf8');
    } finally {
      d.fs.closeSync(fd);
    }
    let rec = null;
    const orgs = [];
    for (const line of text.split('\n')) {
      if (line.includes('"session-owner"')) {
        try {
          const o = JSON.parse(line);
          if (o && o.type === 'session-owner' && isUuid(o.accountUuid)) rec = o;
        } catch (_) {
          /* a cut first line */
        }
      } else if (line.includes('credential_org')) {
        try {
          const o = JSON.parse(line);
          if (o && o.attachment && o.attachment.type === 'credential_org') orgs.push(o.attachment.organizationUuid || null);
        } catch (_) {
          /* skip */
        }
      }
    }
    if (rec) owner = orgs.some((g) => g && rec.organizationUuid && g !== rec.organizationUuid) ? null : rec.accountUuid;
  } catch (_) {
    owner = null;
  }
  ownerCache.set(sessionId, { file: t.file, mtimeMs: t.mtimeMs, owner });
  return owner;
}

/**
 * Fresh status-line samples, each attributed to the account that owns the
 * reporting session: the newest `session-owner` record of its transcript
 * (SPEC 12.1 item 8: a session keeps reporting the windows of the account it
 * began on, whatever login sits in its config dir now). A session without
 * such a record, or whose transcript cannot be read, gives no sample. The
 * config dir (sessions/<ppid>.json, same session id) only locates the
 * transcript and names the login in the origin text.
 * A sample's age is that of the session's last transcript write, not of the
 * file: the relay rewrites the file every render with the numbers of the
 * session's last API response.
 *   loginDirs: [{id, dir, key, activatedAt}]
 * -> [{loginId, key, kind, percent, resetsAt, at, sessionId}]
 */
function attributeSamples(d, loginDirs, now) {
  let names = [];
  try {
    names = d.fs.readdirSync(cfg.rateDir);
  } catch (_) {
    return [];
  }
  const out = [];
  for (const n of names) {
    if (n.startsWith('.') || !n.endsWith('.json')) continue;
    const s = readJson(d.fs, path.join(cfg.rateDir, n));
    if (!s || typeof s.ts !== 'number' || now - s.ts > SAMPLE_FRESH_MS) continue;
    if (!s.five_hour && !s.seven_day) continue;
    if (!s.ppid || !s.session_id) continue;
    let owner = null;
    let sess = null;
    for (const ld of loginDirs) {
      const j = readJson(d.fs, path.join(ld.dir, 'sessions', `${s.ppid}.json`));
      if (j && j.sessionId === s.session_id) {
        owner = ld;
        sess = j;
        break;
      }
    }
    if (!owner) continue;
    const tr = transcriptOf(d, owner.dir, s.session_id, sess.cwd);
    if (!tr) continue;
    const tAt = tr.mtimeMs;
    const at = Math.min(s.ts, tAt);
    if (now - at > SAMPLE_FRESH_MS) continue;
    const accountKey = sessionOwner(d, tr, s.session_id);
    if (!accountKey) continue;
    for (const [src, kind] of [['five_hour', 'five_hour'], ['seven_day', 'weekly_all']]) {
      const w = s[src];
      if (!w || typeof w.used_percentage !== 'number') continue;
      out.push({
        loginId: owner.id,
        key: accountKey,
        kind,
        percent: w.used_percentage,
        resetsAt: typeof w.resets_at === 'number' ? Math.round(w.resets_at * 1000) : null,
        at,
        sessionId: s.session_id,
      });
    }
  }
  return out;
}

/**
 * Per kind, the reading that is shown. Input readings:
 *   {kind, percent, resetsAt, at, provenance: measured|sample|estimate, origin, via?, scopeName?}
 * Output: the contract's Window objects, ordered 5h, weekly all, scoped, rest.
 */
function mergeWindows(readings, now) {
  const byKind = new Map();
  for (const r of readings || []) {
    if (!r || !r.kind) continue;
    let provenance = r.provenance || 'estimate';
    let origin = r.origin || '';
    if (provenance === 'measured' && (r.at == null || now - r.at > MEASURED_FRESH_MS)) {
      provenance = 'estimate';
      origin = `מדידה ישנה - ${origin}`;
    }
    if (provenance === 'sample' && (r.at == null || now - r.at > SAMPLE_FRESH_MS)) {
      provenance = 'estimate';
      origin = `דגימה ישנה - ${origin}`;
    }
    const expired = r.resetsAt != null && r.resetsAt <= now;
    const w = {
      kind: r.kind,
      label: kindLabel(r.kind, r.scopeName),
      percent: expired ? null : typeof r.percent === 'number' ? r.percent : null,
      resetsAt: r.resetsAt != null ? r.resetsAt : null,
      provenance: typeof r.percent === 'number' || expired ? provenance : 'unknown',
      origin,
      at: r.at != null ? r.at : null,
      expired,
    };
    if (r.via) w.via = r.via;
    if (!byKind.has(r.kind)) byKind.set(r.kind, []);
    byKind.get(r.kind).push(w);
  }
  // A fresh measurement keeps the headline over any sample; a sample only
  // stands in when no measurement of that window is less than 30 minutes old.
  const tier = (w) => (w.provenance === 'measured' ? 2 : w.provenance === 'sample' ? 1 : 0);
  const out = [];
  for (const list of byKind.values()) {
    list.sort((a, b) => {
      if (a.expired !== b.expired) return a.expired ? 1 : -1;
      if (tier(a) !== tier(b)) return tier(b) - tier(a);
      return (b.at || 0) - (a.at || 0);
    });
    out.push(list[0]);
  }
  out.sort((a, b) => KIND_ORDER(a.kind) - KIND_ORDER(b.kind) || a.kind.localeCompare(b.kind));
  return out;
}

// --- collect -------------------------------------------------------------------

const BY_DATE = 'לפי התאריך השמור; לא נבדק מול השרת';

/**
 * True when the only evidence that a vault login is dead is local arithmetic
 * on its stored refreshTokenExpiresAt (health.plan's "refresh token past its
 * expiry"), never a server rejection. Such a login may be retried once on an
 * explicit request (measure retryDead).
 */
function deadByDate(a, now) {
  const m = creds.tokenMeta(a.credentials || '');
  if (!m.hasRefresh) return false;
  if (a.invalidSince) return /past its expiry/i.test(String(a.invalidReason || ''));
  return m.refreshTokenExpiresAt != null && m.refreshTokenExpiresAt <= now;
}

function vaultLoginState(a, now) {
  const m = creds.tokenMeta(a.credentials || '');
  if (deadByDate(a, now)) {
    const since = a.invalidSince ? `כניסה מתה מאז ${fmtLocal(a.invalidSince)} ` : 'כניסה מתה ';
    const when = m.refreshTokenExpiresAt != null ? ` (טוקן הרענון פג ב-${fmtLocal(m.refreshTokenExpiresAt)})` : '';
    return { state: 'invalid', reason: `${since}${BY_DATE}${when}`, byDate: true };
  }
  if (a.invalidSince) {
    const lives = a.livesInHome && a.livesInHome.home ? `; החשבון חי עכשיו בבית ${a.livesInHome.home}` : '';
    return { state: 'invalid', reason: `כניסה מתה מאז ${fmtLocal(a.invalidSince)} (${a.invalidReason || 'נדחתה'})${lives}` };
  }
  if (!a.credentials || !m.hasRefresh) return { state: 'no_login', reason: 'אין כניסה שמורה בכספת' };
  if (!m.hasAccess || m.expiresAt == null || m.expiresAt <= now + ACCESS_SLACK_MS) {
    return { state: 'expired', reason: m.expiresAt ? `הטוקן פג ב-${fmtLocal(m.expiresAt)}` : 'הטוקן פג' };
  }
  return { state: 'ok', reason: null };
}

function keychainLoginState(meta, found, now, error) {
  if (found === null) return { state: 'unknown', reason: `קריאת ה-Keychain נכשלה (${error || 'לא ידוע'}); לא ידוע אם יש כניסה` };
  if (!found || (!meta.hasAccess && !meta.hasRefresh)) return { state: 'no_login', reason: 'אין כניסה ב-Keychain' };
  if (!meta.hasAccess || (meta.expiresAt != null && meta.expiresAt <= now + ACCESS_SLACK_MS)) {
    return { state: 'expired', reason: meta.expiresAt ? `הטוקן פג ב-${fmtLocal(meta.expiresAt)}` : 'הטוקן פג' };
  }
  return { state: 'ok', reason: null };
}

/**
 * Everything needed for the accounts screen and for measure(), minus secrets.
 * Returns {data: AccountsData, internal} where internal maps login ids to the
 * non-secret facts measure() needs (service, feed name, vault id).
 */
async function build({ now, deps, forPolicy = false }) {
  const d = resolveDeps(deps);
  const errors = [];

  // a. vault
  let v;
  try {
    v = d.vault.load();
  } catch (e) {
    v = { accounts: [] };
    errors.push(`vault: ${e.message}`);
  }
  const activeId = (d.vault.readActiveId && d.vault.readActiveId()) || v.activeId || null;

  // b. Keychain logins: feed first, native for the rest
  let cofAvailable = false;
  let cofError = null;
  let feed = null;
  try {
    cofAvailable = !!d.cofounder.available();
  } catch (_) {
    cofAvailable = false;
  }
  if (cofAvailable) {
    const t0 = Date.now();
    const budget = forPolicy ? d.feedBudgetMs : 15000;
    feed = await d.cofounder.call('accounts', [], { timeoutMs: budget });
    // For the policy a feed call that failed fast is tried once more. Both
    // calls share one budget: two full timeouts outlast the tick's collect
    // stage, and then the native reads below never run (24.12.2026, 07:32 to
    // 10:46: 36 ticks in a row on a loaded machine).
    const leftMs = budget - (Date.now() - t0);
    if (forPolicy && leftMs >= budget / 2 && (!feed || feed.ok === false || !Array.isArray(feed.logins))) feed = await d.cofounder.call('accounts', [], { timeoutMs: leftMs });
    if (!feed || feed.ok === false || !Array.isArray(feed.logins)) {
      cofError = (feed && feed.error) || 'feed returned no logins';
      feed = null;
    }
  }

  const defs = keychainLoginDefs(d);
  const logins = []; // {rec (public), key, internal}
  const feedNames = new Set();
  if (feed) {
    for (const l of feed.logins) {
      if (!l || !l.name) continue;
      feedNames.add(l.name);
      const isShared = l.name === 'shared' || l.env === false;
      const id = isShared ? 'shared' : `env:${l.name}`;
      const exp = typeof l.token_expires_at === 'number' ? l.token_expires_at : null;
      const fs0 = feedLoginState(l, exp, now);
      const state = fs0.state;
      const reason = fs0.reason;
      const def = defs.find((x) => x.id === id) || { dir: l.dir };
      const ident = def.dir ? identityFromDir(d, Object.assign({ kind: isShared ? 'shared' : 'env' }, def)) : null;
      // A home is named by its directory; the vault slot's name is shown only as "רשומה בכספת בשם X".
      const label = isShared ? 'shared' : l.name;
      const email = typeof l.label === 'string' && l.label.includes('@') && !l.label.startsWith('claude-switch:') ? l.label : null;
      logins.push({
        key: l.account || `login:${id}`,
        rec: {
          id,
          kind: isShared ? 'shared' : 'env',
          label,
          activeShared: false,
          state,
          stateReason: reason,
          accessExpiresAt: exp,
          loginExpiresAt: typeof l.login_expires_at === 'number' ? l.login_expires_at : null,
          invalidSince: null,
          users: (Array.isArray(l.users) ? l.users : []).map((u) => USERS_HE[u] || u),
          sessionCount: 0,
        },
        internal: {
          source: 'cofounder',
          feedName: l.name,
          dir: l.dir || def.dir || null,
          service: def.service || null,
          hasRefresh: !!l.has_refresh,
          email: email || (ident && ident.accountUuid === l.account ? ident.emailAddress : null),
          org: ident && ident.accountUuid === l.account ? ident.organizationName || null : null,
          plan: ident && ident.accountUuid === l.account ? ident.planDisplayName || null : null,
          feedWindows: Array.isArray(l.windows) ? l.windows : [],
          measuredAt: typeof l.measured_at === 'number' ? l.measured_at : null,
          windowsAt: typeof l.windows_measured_at === 'number' ? l.windows_measured_at : typeof l.measured_at === 'number' ? l.measured_at : null,
          feedState: l.state || null,
        },
      });
    }
  }
  const nativeDefs = defs.filter((x) => !feedNames.has(x.name) && !(x.kind === 'shared' && feedNames.has('shared')));
  // For the policy a failed Keychain read is tried twice more (after 200 ms and 1 s).
  const readOnce = (def) => keychainOauth(def.service, d);
  const readRetrying = async (def) => {
    let r = await readOnce(def);
    for (const wait of forPolicy ? [200, 1000] : []) {
      if (r.found !== null) break;
      await new Promise((res) => setTimeout(res, wait));
      r = await readOnce(def);
    }
    return r;
  };
  const reads = await Promise.all(nativeDefs.map(readRetrying));
  nativeDefs.forEach((def, i) => {
    const kc = reads[i];
    const meta = oauthMeta(kc.oauth);
    // An env dir without a Keychain item is still a login slot: it is shown.
    const st = keychainLoginState(meta, kc.found, now, kc.error);
    const ident = identityFromDir(d, def);
    const sameIdent = ident && meta.accountUuid && ident.accountUuid === meta.accountUuid;
    logins.push({
      key: meta.accountUuid || `login:${def.id}`,
      rec: {
        id: def.id,
        kind: def.kind,
        label: def.kind === 'shared' ? 'shared' : def.name,
        activeShared: false,
        state: st.state,
        stateReason: st.reason,
        accessExpiresAt: meta.expiresAt,
        loginExpiresAt: meta.refreshTokenExpiresAt,
        invalidSince: null,
        users: [],
        sessionCount: 0,
      },
      internal: {
        source: 'native',
        dir: def.dir,
        service: def.service,
        hasRefresh: meta.hasRefresh,
        email: sameIdent ? ident.emailAddress || null : null,
        org: sameIdent ? ident.organizationName || null : null,
        plan: (sameIdent && ident.planDisplayName) || meta.plan,
      },
    });
  });
  const shared = logins.find((l) => l.rec.id === 'shared') || null;
  const sharedKey = shared && isUuid(shared.key) ? shared.key : null;

  // a (cont.). vault logins
  for (const a of v.accounts || []) {
    if (!a || !a.id) continue;
    const ident = a.identity || {};
    const uuid = isUuid(ident.accountUuid) ? ident.accountUuid : null;
    const key = uuid || `label:${a.id}`;
    const isActive = a.id === activeId && (!sharedKey || !uuid || uuid === sharedKey);
    const meta = creds.tokenMeta(a.credentials || '');
    let st = vaultLoginState(a, now);
    let accessExpiresAt = meta.expiresAt;
    let loginExpiresAt = meta.refreshTokenExpiresAt;
    if (isActive && shared) {
      st = { state: shared.rec.state, reason: 'הכניסה המשותפת, פעילה עכשיו - נמדדת דרך ה-Keychain' };
      accessExpiresAt = shared.rec.accessExpiresAt;
      // The vault copy of the live login is stale; the Keychain item is the login.
      if (shared.internal.source === 'native') loginExpiresAt = shared.rec.loginExpiresAt;
    }
    logins.push({
      key,
      rec: {
        id: `vault:${a.id}`,
        kind: 'vault',
        label: a.id,
        activeShared: isActive,
        state: st.state,
        stateReason: st.reason,
        accessExpiresAt,
        loginExpiresAt,
        invalidSince: a.invalidSince || null,
        users: [],
        sessionCount: 0,
      },
      internal: {
        source: 'vault',
        vaultId: a.id,
        hasRefresh: meta.hasRefresh,
        deadByDate: !isActive && !!st.byDate,
        email: ident.emailAddress || null,
        org: ident.organizationName || null,
        plan: ident.planDisplayName || null,
      },
    });
  }
  // The shared login's account is what its credential says. When the vault's
  // active slot is another account, src/shared-login.js files it on its next
  // run; until then say only what is known, and when it is tried again.
  const sl = readSharedLoginState(d);
  if (activeId && shared && sharedKey) {
    const va = (v.accounts || []).find((a) => a.id === activeId);
    const vu = va && va.identity && va.identity.accountUuid;
    if (vu && vu !== sharedKey) {
      const lr = sl && sl.lastResult;
      if (lr && (lr.action === 'unknown' || lr.action === 'busy')) {
        shared.rec.stateReason = `עוד לא נקבע של מי הכניסה ב-Keychain המשותף (${lr.action === 'busy' ? 'הכספת הייתה תפוסה' : 'השרת לא ענה'}); ניסיון נוסף ${lr.nextTryAt ? `ב-${fmtLocal(lr.nextTryAt)}` : 'בבדיקה הבאה'}`;
      } else {
        shared.rec.stateReason = 'הכניסה ב-Keychain המשותף עוד לא נקלטה בכספת; היא תיקלט בבדיקה הבאה';
      }
    }
  }

  // sessions per login
  if (d.sessions && Array.isArray(d.sessions.sessions)) {
    const counts = {};
    for (const s of d.sessions.sessions) {
      const id = s && s.login && s.login.id;
      if (id) counts[id] = (counts[id] || 0) + 1;
    }
    for (const l of logins) l.rec.sessionCount = counts[l.rec.id] || 0;
  }

  // group by key
  const groups = new Map();
  for (const l of logins) {
    if (!groups.has(l.key)) groups.set(l.key, []);
    groups.get(l.key).push(l);
  }

  // d. samples
  const activeVault = (v.accounts || []).find((a) => a.id === activeId);
  const loginDirs = logins
    .filter((l) => l.rec.kind !== 'vault' && l.internal.dir)
    .map((l) => ({
      id: l.rec.id,
      dir: l.internal.dir,
      key: isUuid(l.key) ? l.key : null,
      activatedAt: l.rec.kind === 'shared' && activeVault ? activeVault.lastActivatedAt || null : null,
    }));
  const samples = attributeSamples(d, loginDirs, now);

  const accounts = [];
  const internal = { logins: new Map(), accounts: new Map() };
  for (const [key, group] of groups) {
    const pick = (f) => {
      for (const src of ['vault', 'native', 'cofounder']) {
        for (const l of group) if (l.internal.source === src && l.internal[f]) return l.internal[f];
      }
      return null;
    };
    const readings = [];
    // b. feed windows
    for (const l of group) {
      if (l.internal.source !== 'cofounder') continue;
      for (const w of l.internal.feedWindows) {
        if (!w || !w.kind) continue;
        readings.push({
          kind: String(w.kind),
          percent: typeof w.percent === 'number' ? w.percent : null,
          resetsAt: typeof w.resets_at === 'number' ? w.resets_at : null,
          at: l.internal.windowsAt,
          provenance: 'measured',
          origin: `שרת השימוש, דרך ${l.internal.feedName} (COFOUNDER)`,
          via: `cofounder:${l.internal.feedName}`,
        });
      }
    }
    // e. own store
    const store = loadStore(d, key);
    if (store && Array.isArray(store.readings)) {
      for (const r of store.readings) {
        if (!r || !r.kind) continue;
        readings.push({
          kind: r.kind,
          percent: r.percent,
          resetsAt: r.resetsAt,
          at: r.at,
          provenance: 'measured',
          origin: `שרת השימוש, דרך ${r.via || '?'}`,
          via: r.via,
          scopeName: r.scopeName,
        });
      }
    }
    // c. estimates
    for (const l of group) if (l.internal.source === 'vault') readings.push(...estimateReadings(d, l.internal.vaultId));
    // d. samples
    for (const s of samples) {
      if (s.key !== key) continue;
      const login = group.find((l) => l.rec.id === s.loginId);
      readings.push({
        kind: s.kind,
        percent: s.percent,
        resetsAt: s.resetsAt,
        at: s.at,
        provenance: 'sample',
        origin: `דגימה מסשן חי (${login ? login.rec.label : s.loginId})`,
        via: `sample:${s.sessionId.slice(0, 8)}`,
      });
    }

    // lastMeasure
    let lastMeasure = { at: null, state: null, via: null };
    if (store && store.lastMeasure && store.lastMeasure.at) lastMeasure = Object.assign({}, store.lastMeasure);
    for (const l of group) {
      if (l.internal.source === 'cofounder' && l.internal.measuredAt && (!lastMeasure.at || l.internal.measuredAt > lastMeasure.at)) {
        lastMeasure = { at: l.internal.measuredAt, state: l.internal.feedState, via: `cofounder:${l.internal.feedName}` };
      }
    }

    const m = planMeasure(group, now, shared);
    const acc = {
      key,
      email: emailOf(key, group, store, sl),
      org: pick('org'),
      plan: pick('plan'),
      logins: group.map((l) => l.rec).sort((a, b) => ({ shared: 0, env: 1, vault: 2 })[a.kind] - ({ shared: 0, env: 1, vault: 2 })[b.kind] || a.label.localeCompare(b.label)),
      windows: mergeWindows(readings, now),
      measure: Object.assign({ possible: m.how !== 'none', how: m.how, note: m.note }, m.retryDead ? { retryDead: true } : {}),
      lastMeasure,
    };
    if (forPolicy) {
      // Only for the policy (collect({forPolicy: true})): the newest measured
      // reading per kind, before any sample or estimate can outrank it, and
      // the non-secret facts of each Keychain login (no token values).
      acc.measured = latestMeasured(readings);
      acc.homeLogins = group
        .filter((l) => l.internal.source !== 'vault')
        .map((l) => ({ id: l.rec.id, source: l.internal.source, feedName: l.internal.feedName || null, dir: l.internal.dir || null, hasRefresh: !!l.internal.hasRefresh }));
    }
    accounts.push(acc);
    internal.accounts.set(key, { group, plan: m, readings });
    for (const l of group) internal.logins.set(l.rec.id, l);
  }
  const foreign = foreignSessions(d, logins);
  if (foreign.size) {
    const emailBy = new Map(accounts.filter((a) => a.email).map((a) => [a.key, a.email]));
    for (const l of logins) {
      const f = foreign.get(l.rec.id);
      if (f) l.rec.foreignSessions = f.map((x) => ({ accountUuid: x.accountUuid, email: emailBy.get(x.accountUuid) || null, count: x.count }));
    }
  }
  const rankA = (a) => (a.logins.some((l) => l.kind === 'shared') ? 0 : a.logins.some((l) => l.kind === 'env') ? 1 : 2);
  accounts.sort((a, b) => rankA(a) - rankA(b) || String(a.email || a.key).localeCompare(String(b.email || b.key)));

  const data = { accounts, cofounder: { available: cofAvailable && !cofError, error: cofError } };
  if (errors.length) data.error = errors.join('; ');
  return { data, internal, vaultSnapshot: v, activeId, d };
}

/** <state dir>/shared-login.json (src/shared-login.js), or null. */
function readSharedLoginState(d) {
  const j = readJson(d.fs, path.join(cfg.switchHome, 'shared-login.json'));
  return j && typeof j === 'object' ? j : null;
}

/**
 * An account's email, by its accountUuid only: the profile answer recorded
 * at measurement, else a home's identity file naming this uuid (native or
 * through the feed), else shared-login.json, else a vault slot's identity
 * with this uuid. Never a label or vault.activeId.
 */
function emailOf(key, group, store, sl) {
  const uuid = isUuid(key) ? key : null;
  if (uuid && store && store.identity && store.identity.accountUuid === uuid && store.identity.email) return store.identity.email;
  for (const src of ['native', 'cofounder']) for (const l of group) if (l.internal.source === src && l.internal.email) return l.internal.email;
  if (uuid && sl) {
    if (sl.current && sl.current.accountUuid === uuid && sl.current.email) return sl.current.email;
    for (const g of Object.values(sl.generations || {})) if (g && g.accountUuid === uuid && g.email) return g.email;
  }
  for (const l of group) if (l.internal.source === 'vault' && l.internal.email) return l.internal.email;
  return null;
}

/**
 * Sessions of a home whose transcript's session-owner is not the account the
 * home holds now (a /login in that dir changed it): they ask to choose an
 * account at their next message. -> Map loginId -> [{accountUuid, count}]
 */
function foreignSessions(d, logins) {
  const out = new Map();
  if (!d.sessions || !Array.isArray(d.sessions.sessions)) return out;
  for (const s of d.sessions.sessions) {
    const id = s && s.login && s.login.id;
    if (!id || !s.sessionId) continue;
    const l = logins.find((x) => x.rec.id === id && x.rec.kind !== 'vault');
    if (!l || !l.internal.dir || !isUuid(l.key)) continue;
    const tr = transcriptOf(d, l.internal.dir, s.sessionId, s.cwd || null);
    if (!tr) continue;
    const owner = sessionOwner(d, tr, s.sessionId);
    if (!owner || owner === l.key) continue;
    if (!out.has(id)) out.set(id, new Map());
    const m = out.get(id);
    m.set(owner, (m.get(owner) || 0) + 1);
  }
  const res = new Map();
  for (const [id, m] of out) res.set(id, [...m].map(([accountUuid, count]) => ({ accountUuid, count })));
  return res;
}

/** Per kind, the newest raw measured reading: {kind, percent, resetsAt, at, via}. Nothing filtered by age. */
function latestMeasured(readings) {
  const byKind = new Map();
  for (const r of readings || []) {
    if (!r || !r.kind || r.provenance !== 'measured' || typeof r.percent !== 'number' || typeof r.at !== 'number') continue;
    const cur = byKind.get(r.kind);
    if (!cur || r.at > cur.at) byKind.set(r.kind, { kind: r.kind, percent: r.percent, resetsAt: typeof r.resetsAt === 'number' ? r.resetsAt : null, at: r.at, via: r.via || null });
  }
  return [...byKind.values()].sort((a, b) => KIND_ORDER(a.kind) - KIND_ORDER(b.kind) || a.kind.localeCompare(b.kind));
}

/** Which way an account can be measured right now, best first. */
function planMeasure(group, now, shared) {
  const options = [];
  for (const l of group) {
    const r = l.rec;
    if (l.internal.source === 'cofounder') {
      if (r.state === 'ok' || r.state === 'invalid') options.push({ rank: 0, how: 'cofounder', login: r.id, note: null });
      else if (r.state === 'expired' && l.internal.hasRefresh)
        options.push({ rank: 4, how: 'probe', login: r.id, note: `הטוקן של ${r.label} פג. מדידה דורשת תור קצר של Haiku על החשבון הזה (מדוד עם רענון)` });
    } else if (l.internal.source === 'native') {
      if (r.state === 'ok') options.push({ rank: 1, how: 'keychain', login: r.id, note: null });
    } else if (l.internal.source === 'vault') {
      if (r.activeShared) {
        // Measured through the shared Keychain item, never the vault copy.
        if (shared && !group.includes(shared) && shared.rec.state === 'ok') {
          options.push({ rank: 1, how: shared.internal.source === 'cofounder' ? 'cofounder' : 'keychain', login: shared.rec.id, note: null });
        }
        continue;
      }
      if (r.state === 'ok') options.push({ rank: 2, how: 'vault', login: r.id, note: null });
      else if (r.state === 'expired' && l.internal.hasRefresh)
        options.push({ rank: 3, how: 'vault_refresh', login: r.id, note: `הטוקן של ${r.label} פג. מדידה דורשת רענון של הטוקן בכספת (מדוד עם רענון)` });
      else if (r.state === 'invalid' && l.internal.deadByDate)
        options.push({ rank: 5, how: 'vault_refresh', login: r.id, retryDead: true, note: `${r.label} מתה ${BY_DATE}. אפשר לנסות רענון אחד מול השרת (מדוד עם רענון, ניסיון חוזר)` });
    }
  }
  options.sort((a, b) => a.rank - b.rank);
  if (options.length) return options[0];
  const dead = group.find((l) => l.rec.state === 'invalid');
  const expiredKc = group.find((l) => l.internal.source === 'native' && l.rec.state === 'expired');
  let note = 'אין כניסה שאפשר למדוד דרכה';
  if (expiredKc) note = `הטוקן של ${expiredKc.rec.label} פג; רק ה-CLI של הכניסה מרענן אותו (או COFOUNDER עם תור Haiku)`;
  else if (dead) note = 'כניסה מתה: נדרש login';
  return { how: 'none', login: null, note };
}

async function collect({ now = Date.now(), deps, forPolicy = false } = {}) {
  try {
    const b = await build({ now, deps, forPolicy });
    return b.data;
  } catch (e) {
    return { accounts: [], cofounder: { available: false, error: null }, error: String((e && e.message) || e) };
  }
}

// --- measure -------------------------------------------------------------------

function windowsFromParsed(parsed, at, via) {
  return (parsed || []).map((w) => ({ kind: w.kind, percent: w.percent, resetsAt: w.resetsAt, at, via, scopeName: w.scopeName }));
}

function storeReading(key, email, { at, state, via, windows, windowStartedAt, keepReadings, identity }) {
  const prev = readJson(fs, storeFile(key)) || {};
  const next = {
    key,
    email: email || prev.email || null,
    // what the profile server said about the token measured (the measurement identity)
    identity: identity && identity.accountUuid === key ? identity : prev.identity && prev.identity.accountUuid === key ? prev.identity : null,
    updatedAt: at,
    readings: keepReadings ? prev.readings || [] : windows,
    windowStartedAt: windowStartedAt != null ? windowStartedAt : prev.windowStartedAt || null,
    lastMeasure: { at, state, via },
  };
  try {
    saveStore(key, next);
  } catch (_) {
    /* the reading is still returned */
  }
}

const REASON = {
  invalid: 'השרת דחה את הטוקן (401/403)',
  rate_limited: 'השרת הגביל את הקריאה',
  unreachable: 'שרת השימוש לא נגיש',
  no_token: 'אין טוקן גישה',
};

/**
 * Measure with an access token held in a local variable. Verifies whose
 * token it is through the profile endpoint afterwards.
 */
async function measureWithToken(token, { key, email, via, holder, now, d, expect }) {
  const r = await usage.fetchUsage(token, { fetchImpl: d.fetch || undefined, now, holder, timeoutMs: Math.min(10000, d.measureTimeoutMs) });
  const out = { state: r.state, stateReason: r.ok ? null : REASON[r.state] || `HTTP ${r.status}`, identity: { email: null, accountUuid: null, matches: null }, throttled: !!r.throttled, storeKey: key };
  if (r.throttled) {
    out.stateReason = 'נמדד לפני פחות מ-20 שניות; מוצגת הקריאה הקודמת';
    return out;
  }
  if (r.ok) {
    let p = null;
    try {
      p = await d.fetchProfile(token);
    } catch (_) {
      p = null;
    }
    if (p && p.ok) {
      out.identity.email = p.emailAddress || null;
      out.identity.accountUuid = p.accountUuid || null;
      let matches = null;
      if (expect.uuid && p.accountUuid) matches = p.accountUuid === expect.uuid;
      if (expect.email && p.emailAddress) matches = (matches !== false) && p.emailAddress.toLowerCase() === expect.email.toLowerCase();
      out.identity.matches = matches;
      if (p.accountUuid && isUuid(p.accountUuid)) out.storeKey = p.accountUuid;
      if (matches === false) out.stateReason = `הטוקן שייך לחשבון אחר: ${p.emailAddress || p.accountUuid}`;
    }
    const ident = out.identity.accountUuid ? { accountUuid: out.identity.accountUuid, email: out.identity.email, at: now } : null;
    storeReading(out.storeKey, out.identity.email || email, { at: now, state: 'ok', via, windows: windowsFromParsed(r.windows, now, via), windowStartedAt: r.windowStartedAt, identity: ident });
  } else {
    storeReading(key, email, { at: now, state: r.state, via, keepReadings: true });
  }
  return out;
}

/** All Keychain refresh tokens, in memory, for the live-holder guard. */
async function keychainHolders(d) {
  const defs = keychainLoginDefs(d);
  const reads = await Promise.all(defs.map((def) => keychainOauth(def.service, d)));
  return defs.map((def, i) => ({ def, found: reads[i].found, error: reads[i].error || null, oauth: reads[i].oauth || {} }));
}

// --- vault refresh safety ---------------------------------------------------------

const refreshLockFile = () => path.join(cfg.switchHome, 'vault-refresh.lock');
const REFRESH_LOCK_STALE_MS = 60 * 1000;

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e && e.code === 'EPERM';
  }
}

function defaultPsList(d) {
  return new Promise((resolve, reject) => {
    try {
      d.execFile('ps', ['-axww', '-o', 'pid=,ppid=,command='], { timeout: 5000, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }, (err, stdout) => {
        if (err || !String(stdout || '').trim()) return reject(err || new Error('empty process list'));
        resolve(String(stdout));
      });
    } catch (e) {
      reject(e);
    }
  });
}

/**
 * Another claude-switch process that rotates tokens in the vault (the
 * watcher or `run`) holds a whole-vault object across network awaits and
 * saves all of it, so a refresh by the panel while it lives can be undone.
 * -> {pid} when one is alive, {error} when that cannot be told, null when none.
 */
async function otherVaultWriter(d) {
  const alive = d.pidAlive || pidAlive;
  for (const f of [cfg.runLockFile, cfg.watchLockFile]) {
    const j = readJson(fs, f);
    const pid = j && Number(j.pid);
    if (pid && pid !== process.pid && alive(pid)) return { pid };
  }
  let text;
  try {
    text = await (d.psList ? d.psList() : defaultPsList(d));
  } catch (e) {
    return { error: String((e && e.message) || e || 'ps failed') };
  }
  if (typeof text !== 'string' || !text.trim()) return { error: 'empty process list' };
  // The classification is src/homes.js's (a real node or claude-switch process
  // running a vault-writing subcommand); this process and its ancestors never count.
  const { isWriterCommand } = require('../homes');
  const lines = text.split('\n').filter((l) => l.trim());
  const withPpid = lines.every((l) => /^\s*\d+\s+\d+\s+\S/.test(l));
  const rows = [];
  const parent = new Map();
  for (const line of lines) {
    const m = withPpid ? line.match(/^\s*(\d+)\s+(\d+)\s+(.*)$/) : line.match(/^\s*(\d+)\s+(.*)$/);
    if (!m) continue;
    const pid = Number(m[1]);
    rows.push({ pid, cmd: withPpid ? m[3] : m[2] });
    if (withPpid) parent.set(pid, Number(m[2]));
  }
  const mine = new Set([process.pid]);
  for (let p = parent.get(process.pid); p && p > 1 && !mine.has(p); p = parent.get(p)) mine.add(p);
  if (process.ppid) mine.add(process.ppid);
  for (const r of rows) {
    if (mine.has(r.pid)) continue;
    if (isWriterCommand(r.cmd)) return { pid: r.pid };
  }
  return null;
}

/** Take <state dir>/vault-refresh.lock with O_EXCL. -> {ok} or {ok:false, pid}. */
function takeRefreshLock(now, d) {
  const file = refreshLockFile();
  const alive = d.pidAlive || pidAlive;
  ensureDir(cfg.switchHome, 0o700);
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
    const j = readJson(fs, file);
    let at = j && typeof j.at === 'number' ? j.at : null;
    if (at == null) {
      try {
        at = fs.statSync(file).mtimeMs;
      } catch (_) {
        at = 0;
      }
    }
    const pid = j && Number(j.pid);
    const stale = Date.now() - at > REFRESH_LOCK_STALE_MS || !pid || !alive(pid);
    if (!stale) return { ok: false, pid };
    try {
      fs.unlinkSync(file);
    } catch (_) {
      /* someone else replaced it; retry the exclusive create */
    }
  }
  return { ok: false, pid: null, error: 'lock contention' };
}

function releaseRefreshLock() {
  const file = refreshLockFile();
  const j = readJson(fs, file);
  if (j && Number(j.pid) === process.pid) {
    try {
      fs.unlinkSync(file);
    } catch (_) {
      /* already gone */
    }
  }
}

// The panel's own refreshes run one at a time in this process.
let refreshChain = Promise.resolve();
function serialRefresh(fn) {
  const run = refreshChain.then(fn, fn);
  refreshChain = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}

function refreshTokenOf(credentials) {
  try {
    const rt = JSON.parse(credentials)[cfg.OAUTH_KEY].refreshToken;
    return typeof rt === 'string' ? rt : null;
  } catch (_) {
    return null;
  }
}

async function measureVault(login, acc, { allowRefresh, retryDead, now, d, activeId }) {
  const id = login.internal.vaultId;
  const base = { via: `vault:${id}`, refreshedToken: false };
  const holders = await keychainHolders(d);

  if (id === activeId) {
    const sh = holders.find((h) => h.def.id === 'shared');
    return measureKeychainOauth(sh, acc, { now, d, via: `shared (Keychain; הכניסה המשותפת של vault:${id})` });
  }
  const v = d.vault.load();
  const a = (v.accounts || []).find((x) => x.id === id);
  if (!a || !a.credentials) return Object.assign(base, { state: 'no_login', stateReason: 'אין כניסה שמורה בכספת' });
  let oauth = {};
  try {
    oauth = JSON.parse(a.credentials)[cfg.OAUTH_KEY] || {};
  } catch (_) {
    oauth = {};
  }
  // Live-holder guard: compared in memory, against clean reads only.
  const live = oauth.refreshToken
    ? holders.find((h) => h.found === true && h.oauth.refreshToken && h.oauth.refreshToken === oauth.refreshToken)
    : null;
  if (live) {
    return measureKeychainOauth(live, acc, { now, d, via: `${live.def.id} (Keychain; אותו טוקן רענון כמו vault:${id}, לכן לא מרוענן מהכספת)` });
  }
  const byDate = deadByDate(a, now);
  const retry = byDate && allowRefresh && retryDead;
  if ((a.invalidSince || byDate) && !retry) {
    return Object.assign(base, {
      state: 'invalid',
      stateReason: byDate
        ? `כניסה מתה ${BY_DATE}. ניסיון רענון אחד דורש בקשה מפורשת (retryDead)`
        : `כניסה מתה מאז ${fmtLocal(a.invalidSince)}: נדרש login`,
    });
  }
  const expect = { uuid: (a.identity && a.identity.accountUuid) || (isUuid(acc.key) ? acc.key : null), email: a.identity && a.identity.emailAddress };
  const fresh = !retry && typeof oauth.accessToken === 'string' && typeof oauth.expiresAt === 'number' && oauth.expiresAt > now + ACCESS_SLACK_MS;
  if (fresh) {
    // No refresh: measuring with a fresh access token is safe whatever the Keychain says.
    const r = await measureWithToken(oauth.accessToken, { key: acc.key, email: acc.email, via: `vault:${id}`, holder: `vault:${id}`, now, d, expect });
    return Object.assign(base, r);
  }
  if (!allowRefresh) {
    return Object.assign(base, { state: 'expired', stateReason: 'הטוקן פג. מדידה דורשת רענון של הטוקן בכספת (מדוד עם רענון)' });
  }
  const unreadable = holders.filter((h) => h.found !== true && h.found !== false);
  if (unreadable.length) {
    return Object.assign(base, {
      state: 'unknown',
      stateReason: `לא ניתן לוודא שאף כניסה חיה לא מחזיקה את אותו טוקן (קריאת ה-Keychain נכשלה: ${unreadable.map((h) => h.def.id).join(', ')})`,
    });
  }
  return serialRefresh(() => refreshVaultAccount({ id, a, base, retry, expect, acc, now, d }));
}

async function refreshVaultAccount({ id, a, base, retry, expect, acc, now, d }) {
  const lock = takeRefreshLock(now, d);
  if (!lock.ok) {
    return Object.assign(base, {
      state: 'unknown',
      stateReason: lock.pid ? `רענון אחר של הכספת רץ עכשיו (pid ${lock.pid}); נסה שוב בעוד רגע` : `לא ניתן לנעול את רענון הכספת (${lock.error || 'לא ידוע'})`,
    });
  }
  let vr;
  let copy;
  let outcome = null; // 'saved' | 'theirs' | 'gone'
  try {
    const other = await otherVaultWriter(d);
    if (other) {
      return Object.assign(base, {
        state: 'unknown',
        stateReason: other.pid
          ? `claude-switch אחר רץ עכשיו (pid ${other.pid}) והוא זה שמרענן טוקנים בכספת; נסה שוב כשהוא לא רץ`
          : `לא ניתן לקרוא את רשימת התהליכים (${other.error}); לא מרעננים בלי לדעת שאין claude-switch אחר`,
      });
    }
    // Re-read the account under the lock: the snapshot above may be old.
    const v1 = d.vault.load();
    const cur = (v1.accounts || []).find((x) => x.id === id) || a;
    const before = cur.credentials;
    const beforeRt = refreshTokenOf(before);
    copy = JSON.parse(JSON.stringify(cur));
    if (retry) {
      // The stored expiry is the only reason it is called dead: let the server
      // decide. The blob without that instant is used only for this attempt.
      try {
        const o = JSON.parse(copy.credentials);
        delete o[cfg.OAUTH_KEY].refreshTokenExpiresAt;
        if (o[cfg.OAUTH_KEY].expiresAt == null || o[cfg.OAUTH_KEY].expiresAt > now) o[cfg.OAUTH_KEY].expiresAt = now;
        copy.credentials = JSON.stringify(o);
      } catch (_) {
        /* verifyAccount reports the bad blob */
      }
    }
    vr = await health.verifyAccount(copy, { now, allowRefresh: true, fetchProfile: d.fetchProfile, refreshBlob: d.refreshBlob });
    if (!vr.refreshed) copy.credentials = before; // only a successful refresh changes the stored blob

    // Save: load fresh, write back only this account's fields. The refresh
    // token decides whether the stored login is still the one we rotated.
    const v2 = d.vault.load();
    const a2 = (v2.accounts || []).find((x) => x.id === id);
    if (!a2) {
      outcome = 'gone';
    } else if (refreshTokenOf(a2.credentials) !== beforeRt) {
      outcome = 'theirs';
    } else {
      const FIELDS = vr.refreshed
        ? ['credentials', 'lastCapturedAt', 'lastRefreshAttemptAt', 'lastVerifiedAt', 'invalidSince', 'invalidReason']
        : ['lastRefreshAttemptAt', 'lastVerifiedAt', 'invalidSince', 'invalidReason'];
      for (const f of FIELDS) {
        if (copy[f] === undefined) delete a2[f];
        else a2[f] = copy[f];
      }
      d.vault.save(v2);
      outcome = 'saved';
    }
  } finally {
    releaseRefreshLock();
  }

  base.via = `vault:${id} (${retry ? 'ניסיון רענון חוזר' : 'רענון'})`;
  if (outcome === 'gone') return Object.assign(base, { state: 'unknown', stateReason: 'החשבון הוסר מהכספת בזמן הרענון' });
  if (vr.state !== 'ok') {
    const res = Object.assign(base, {
      state: vr.state === 'invalid' ? 'invalid' : 'unreachable',
      stateReason: vr.state === 'invalid' ? `הרענון נדחה (${vr.reason}): נדרש login` : `הרענון לא הצליח (${vr.reason})`,
    });
    if (outcome === 'theirs') res.stateReason += '; הכספת קיבלה כניסה חדשה בזמן הרענון והיא לא סומנה';
    return res;
  }
  base.refreshedToken = !!vr.refreshed;
  let tok = null;
  try {
    tok = JSON.parse(copy.credentials)[cfg.OAUTH_KEY].accessToken;
  } catch (_) {
    tok = null;
  }
  const r = await measureWithToken(tok, { key: acc.key, email: acc.email, via: base.via, holder: `vault:${id}`, now, d, expect });
  const res = Object.assign(base, r);
  if (outcome === 'theirs' && vr.refreshed) {
    res.stateReason = res.stateReason ? `${res.stateReason}; הכספת קיבלה כניסה חדשה בזמן הרענון; נשמרה החדשה` : 'הכספת קיבלה כניסה חדשה בזמן הרענון; נשמרה החדשה';
    res.savedRotation = false;
  }
  return res;
}

async function measureKeychainOauth(holder, acc, { now, d, via }) {
  const base = { via, refreshedToken: false };
  if (!holder) return Object.assign(base, { state: 'no_login', stateReason: 'אין כניסה ב-Keychain' });
  if (holder.found === null) return Object.assign(base, { state: 'unknown', stateReason: `קריאת ה-Keychain נכשלה (${holder.def.id}: ${holder.error || 'לא ידוע'})` });
  const o = holder.oauth || {};
  if (!o.accessToken) return Object.assign(base, { state: 'no_login', stateReason: 'אין כניסה ב-Keychain' });
  if (typeof o.expiresAt === 'number' && o.expiresAt <= now + ACCESS_SLACK_MS) {
    return Object.assign(base, { state: 'expired', stateReason: `הטוקן של ${holder.def.id} פג; רק ה-CLI של הכניסה מרענן אותו` });
  }
  const key = isUuid(o.accountUuid) ? o.accountUuid : acc.key;
  const r = await measureWithToken(o.accessToken, { key, email: acc.email, via, holder: holder.def.id, now, d, expect: { uuid: o.accountUuid || (isUuid(acc.key) ? acc.key : null), email: null } });
  return Object.assign(base, r);
}

function feedLoginName(loginId) {
  return loginId === 'shared' ? 'shared' : loginId.replace(/^env:/, '');
}

async function measureCofounder(names, { probe, d, env, bounded }) {
  const args = names.slice();
  if (probe) args.push('--probe');
  const opts = { timeoutMs: probe ? 150000 : 15000 + 12000 * names.length };
  if (probe && env) {
    // only the policy passes one: then the feed's probe also runs in its own process group
    opts.env = env;
    opts.killGroup = true;
  }
  if (bounded) opts.killGroup = true; // the policy tick: its own group, killed on timeout or exit
  const res = await d.cofounder.call('measure', args, opts);
  const byName = new Map();
  if (res && Array.isArray(res.results)) for (const r of res.results) if (r && r.login) byName.set(r.login, r);
  return { res, byName };
}

function timeout(ms, value) {
  return new Promise((resolve) => setTimeout(() => resolve(value), ms).unref());
}

/**
 * Measure one account (by key, login id, label or email) or "all".
 * -> {results: [MeasureResult]}
 */
async function measure(target, { allowRefresh = false, probe = false, retryDead = false, now = Date.now(), deps, only, probeEnv: probeEnvOpt = null, bounded = false } = {}) {
  let b;
  try {
    b = await build({ now, deps });
  } catch (e) {
    return { results: [], error: String((e && e.message) || e) };
  }
  const { data, internal, activeId, d } = b;
  const t = String(target == null ? 'all' : target);
  if (t === 'all') {
    // One click, one login: refresh, probe and retry are never fanned out.
    allowRefresh = false;
    probe = false;
    retryDead = false;
  }
  const targets = data.accounts.filter((a) => {
    if (only && !only.includes(a.key)) return false;
    if (t === 'all') return true;
    if (a.key === t || (a.email && a.email.toLowerCase() === t.toLowerCase())) return true;
    return a.logins.some((l) => l.id === t || l.label === t);
  });

  const results = [];
  const cofJobs = []; // {acc, login}
  const nativeJobs = [];
  for (const acc of targets) {
    const plan = internal.accounts.get(acc.key).plan;
    if (plan.how === 'cofounder' || (plan.how === 'probe' && probe)) cofJobs.push({ acc, plan });
    else nativeJobs.push({ acc, plan });
  }

  const started = Date.now();
  const doNative = async ({ acc, plan }) => {
    const t0 = Date.now();
    const res = {
      key: acc.key,
      email: acc.email,
      via: plan.login || 'none',
      state: 'unknown',
      stateReason: null,
      before: acc.windows,
      after: acc.windows,
      identity: { email: null, accountUuid: null, matches: null },
      refreshedToken: false,
      probed: false,
      tookMs: 0,
    };
    const store = loadStore(d, acc.key);
    if (store && store.lastMeasure && store.lastMeasure.at && now - store.lastMeasure.at >= 0 && now - store.lastMeasure.at < usage.THROTTLE_MS) {
      res.state = store.lastMeasure.state || 'ok';
      res.stateReason = 'נמדד לפני פחות מ-20 שניות; מוצגת הקריאה הקודמת';
      res.throttled = true;
      res.via = store.lastMeasure.via || res.via;
      return res;
    }
    let r;
    const login = plan.login ? internal.logins.get(plan.login) : null;
    if (plan.how === 'keychain') {
      const kc = await keychainOauth(login.internal.service, d);
      r = await measureKeychainOauth({ def: { id: login.rec.id }, found: kc.found, error: kc.error, oauth: kc.oauth || {} }, acc, { now, d, via: `${login.rec.id} (Keychain)` });
    } else if (plan.how === 'vault' || plan.how === 'vault_refresh') {
      r = await measureVault(login, acc, { allowRefresh, retryDead, now, d, activeId });
    } else if (plan.how === 'probe') {
      r = { via: plan.login, state: 'expired', stateReason: plan.note };
    } else {
      r = { via: 'none', state: 'unknown', stateReason: plan.note };
    }
    Object.assign(res, {
      via: r.via || res.via,
      state: r.state,
      stateReason: r.stateReason || null,
      refreshedToken: !!r.refreshedToken,
      throttled: !!r.throttled,
    });
    if (r.identity) res.identity = r.identity;
    res.tookMs = Date.now() - t0;
    return res;
  };

  const nativeP = nativeJobs.map((j) =>
    Promise.race([
      doNative(j),
      timeout(d.measureTimeoutMs + 2000, {
        key: j.acc.key, email: j.acc.email, via: j.plan.login || 'none', state: 'unreachable', stateReason: 'המדידה חרגה מהזמן', before: j.acc.windows, after: j.acc.windows,
        identity: { email: null, accountUuid: null, matches: null }, refreshedToken: false, probed: false, tookMs: d.measureTimeoutMs + 2000,
      }),
    ])
  );

  let cofP = Promise.resolve([]);
  if (cofJobs.length) {
    const names = [...new Set(cofJobs.map((j) => feedLoginName(j.plan.login)))];
    cofP = measureCofounder(names, { probe, d, env: probeEnvOpt, bounded }).then(({ res, byName }) =>
      cofJobs.map(({ acc, plan }) => {
        const name = feedLoginName(plan.login);
        const r = byName.get(name);
        const out = {
          key: acc.key,
          email: acc.email,
          via: `cofounder:${name}`,
          state: 'unknown',
          stateReason: null,
          before: acc.windows,
          after: acc.windows,
          identity: { email: null, accountUuid: null, matches: null },
          refreshedToken: false,
          probed: !!probe,
          tookMs: Date.now() - started,
        };
        if (!r) {
          out.state = 'unreachable';
          out.stateReason = `COFOUNDER לא החזיר תוצאה (${(res && res.error) || 'אין'})`;
          return out;
        }
        out.state = r.state === 'invalid_login' ? 'invalid' : r.state || 'unknown';
        out.stateReason = r.state === 'ok' ? null : REASON[out.state] || (r.state === 'expired' ? 'הטוקן פג' : null);
        out.identity = {
          email: typeof r.label === 'string' && r.label.includes('@') ? r.label : null,
          accountUuid: r.account || null,
          matches: r.account && isUuid(acc.key) ? r.account === acc.key : null,
        };
        if (r.state === 'ok' && Array.isArray(r.windows)) {
          const key = isUuid(r.account) ? r.account : acc.key;
          const via = `cofounder:${name}`;
          const at = r.measured_at || now;
          storeReading(key, out.identity.email || acc.email, {
            at,
            state: 'ok',
            via,
            windows: r.windows.map((w) => ({ kind: w.kind, percent: w.percent, resetsAt: w.resets_at || null, at, via })),
          });
        }
        return out;
      })
    );
  }

  const [nat, cof] = await Promise.all([Promise.all(nativeP), cofP]);
  results.push(...nat, ...cof);

  // after: re-collect once and attach each account's fresh windows
  let afterData = null;
  try {
    afterData = (await build({ now: Date.now(), deps })).data;
  } catch (_) {
    afterData = null;
  }
  if (afterData) {
    for (const r of results) {
      const a = afterData.accounts.find((x) => x.key === r.key) || (r.identity.accountUuid && afterData.accounts.find((x) => x.key === r.identity.accountUuid));
      if (a) r.after = a.windows;
    }
  }
  return { results };
}

/**
 * Measure every account that can be measured without a refresh or a probe
 * and whose newest measured reading is older than 10 minutes.
 */
/** Keys of the accounts autoMeasure would measure, from collect() data. Pure. */
function dueForMeasure(data, now, only) {
  return dueAccounts(data, now, only).map((a) => a.key);
}

function dueAccounts(data, now, only) {
  return ((data && data.accounts) || []).filter((a) => {
    if (only && !only.includes(a.key)) return false;
    if (!['cofounder', 'keychain', 'vault'].includes(a.measure.how)) return false;
    const last = a.lastMeasure && a.lastMeasure.state === 'ok' ? a.lastMeasure.at : null;
    const newestMeasured = Math.max(
      last || 0,
      ...a.windows.filter((w) => w.provenance === 'measured' && w.at).map((w) => w.at)
    );
    return !newestMeasured || now - newestMeasured > AUTO_STALE_MS;
  });
}

async function autoMeasure({ now = Date.now(), deps, only } = {}) {
  const data = await collect({ now, deps });
  const due = dueAccounts(data, now, only);
  if (!due.length) return { results: [] };
  return measure('all', { allowRefresh: false, probe: false, now, deps, only: due.map((a) => a.key) });
}

// --- native probe (policy tick only) ----------------------------------------------

// The command COFOUNDER's reset watch runs (ops/reset_watch.py _probe): one
// tiny headless Haiku turn in the login's dir so its own CLI renews its token.
const PROBE_BIN = '/opt/homebrew/bin/claude';
const PROBE_ARGS = [
  '-p', 'ok', '--model', 'claude-haiku-5-5', '--max-budget-usd', '0.05', '--permission-mode', 'dontAsk',
  '--tools', '', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}', '--settings', '{"disableAllHooks": true}',
];
const PROBE_TIMEOUT_MS = 120 * 1000;

const PROBE_PATH = '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin';
const PROBE_INHERIT = ['HOME', 'USER', 'LOGNAME', 'LANG', 'TMPDIR'];

/**
 * env for the probe, built from scratch: HOME, USER, LOGNAME, LANG, TMPDIR from
 * `base`, a fixed PATH, CLAUDE_SWITCH_ACTIVE=1 and, for a non-shared home, its
 * CLAUDE_CONFIG_DIR. Nothing else is inherited (no ANTHROPIC_*, CLAUDE_CODE_*,
 * HERDR_*): a tick run from inside a session cannot lend the probe its login.
 */
function probeEnv(kind, dir, base = process.env) {
  const env = {};
  for (const k of PROBE_INHERIT) if (base && typeof base[k] === 'string') env[k] = base[k];
  env.PATH = PROBE_PATH;
  env.CLAUDE_SWITCH_ACTIVE = '1';
  if (kind !== 'shared') env.CLAUDE_CONFIG_DIR = dir;
  return env;
}

/**
 * Default probe runner, execFile-shaped (bin, args, opts, cb): its own process
 * group, no pipes (nothing can hold this process open), and on timeout the
 * whole group is killed (the CLI spawns helpers of its own).
 */
function spawnGroup(bin, args, opts, cb) {
  let done = false;
  let child;
  const finish = (err) => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    cb(err, '', '');
  };
  const killGroup = (sig) => {
    try {
      process.kill(-child.pid, sig);
    } catch (_) {
      try {
        child.kill(sig);
      } catch (_) {
        /* gone */
      }
    }
  };
  const timer = setTimeout(() => {
    killGroup('SIGTERM');
    setTimeout(() => killGroup('SIGKILL'), 3000).unref();
    const e = new Error('timed out');
    e.killed = true;
    finish(e);
  }, opts.timeout || PROBE_TIMEOUT_MS);
  child = childProcess.spawn(bin, args, { cwd: opts.cwd, env: opts.env, detached: true, stdio: 'ignore' });
  if (child.pid) cofounderMod.liveGroups.add(child.pid);
  child.on('exit', () => cofounderMod.liveGroups.delete(child.pid));
  child.on('error', (e) => finish(e));
  child.on('exit', (code, signal) => {
    if (code === 0) return finish(null);
    const e = new Error(`exit ${code}`);
    e.code = code;
    e.signal = signal;
    finish(e);
  });
  return child;
}

function runProbe(kind, dir, deps = {}) {
  const exec = deps.probeExec || spawnGroup;
  const cwd = path.join(cfg.switchHome, 'probe');
  return new Promise((resolve) => {
    try {
      ensureDir(cwd, 0o700);
      const child = exec(PROBE_BIN, PROBE_ARGS.slice(), { cwd, env: probeEnv(kind, dir, deps.env), timeout: PROBE_TIMEOUT_MS, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 }, (err) => {
        if (!err) return resolve({ ok: true, error: null });
        resolve({ ok: false, error: err.killed ? 'timed out after 120 s' : `exit ${err.code != null ? err.code : '?'}` });
      });
      // stdin ignored: closed at once, as subprocess.DEVNULL in the Python original.
      if (child && child.stdin) child.stdin.end();
    } catch (e) {
      resolve({ ok: false, error: `spawn: ${String((e && e.message) || e)}`.slice(0, 200) });
    }
  });
}

/**
 * Probe one Keychain login that is read natively (not through the COFOUNDER
 * feed): run the probe in its dir, then measure it through its Keychain item.
 * The Keychain's new expiry decides whether the probe renewed the token, not
 * the turn's exit code. -> MeasureResult-like {login, state, stateReason, probed, probeOk, ...}
 */
async function probeHome(loginId, { now = Date.now(), deps } = {}) {
  const out = { login: loginId, state: 'unknown', stateReason: null, probed: false, probeOk: false, probeError: null, via: loginId, identity: { email: null, accountUuid: null, matches: null } };
  let b;
  try {
    b = await build({ now, deps });
  } catch (e) {
    return Object.assign(out, { stateReason: String((e && e.message) || e) });
  }
  const login = b.internal.logins.get(loginId);
  if (!login || login.internal.source !== 'native' || (login.rec.kind !== 'shared' && login.rec.kind !== 'env')) {
    return Object.assign(out, { stateReason: 'not a natively read Keychain login' });
  }
  const acc = b.data.accounts.find((a) => a.logins.some((l) => l.id === loginId));
  const t0 = Date.now();
  const ran = await runProbe(login.rec.kind, login.internal.dir, deps || {});
  out.probed = true;
  out.probeOk = ran.ok;
  out.probeError = ran.error;
  const kc = await keychainOauth(login.internal.service, b.d);
  const r = await measureKeychainOauth({ def: { id: loginId }, found: kc.found, error: kc.error, oauth: kc.oauth || {} }, acc, { now: now + (Date.now() - t0), d: b.d, via: `${loginId} (Keychain, after probe)` });
  return Object.assign(out, { state: r.state, stateReason: r.stateReason || null, via: r.via || out.via, identity: r.identity || out.identity, throttled: !!r.throttled });
}

module.exports = {
  collect,
  measure,
  autoMeasure,
  probeHome,
  probeEnv,
  dueForMeasure,
  sessionOwner,
  PROBE_BIN,
  PROBE_ARGS,
  // the vault-write discipline, shared with src/shared-login.js
  resolveDeps,
  takeRefreshLock,
  releaseRefreshLock,
  otherVaultWriter,
  // exported for tests and the CLI
  mergeWindows,
  attributeSamples,
  envService,
  kindLabel,
  planMeasure,
  fmtLocal,
  MEASURED_FRESH_MS,
  SAMPLE_FRESH_MS,
};
