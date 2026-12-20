'use strict';

/**
 * Homes: a Claude config dir with its own login (SPEC 12.2, contract section 5).
 *
 *   shared              ~/.claude, Keychain service "Claude Code-credentials".
 *                       Never passed as CLAUDE_CONFIG_DIR.
 *   <name>              ~/.claude-envs/<name>, Keychain service
 *                       "Claude Code-credentials-" + sha256(<literal dir>)[:8].
 *
 * The dir string is built in one place (`dirOf`) and used exactly as written:
 * Claude Code keys the Keychain item on the literal path (SPEC 12.1 item 7).
 *
 * `add` moves one vault account into a home of its own so there is still one
 * holder of its tokens; `remove` moves it back. Neither ever prints, logs or
 * puts a token on argv: the Keychain item is written through `security -i` on
 * stdin with `-X <hex>`, and every comparison of tokens happens in memory.
 *
 * Measured on this Mac (19.12.2026): `security -i` reads at most 4095 bytes
 * per line. A longer line fails, LEAVES A PARTIAL ITEM behind, and echoes the
 * overflow (hex of the secret) on stderr. So the writer refuses a line over
 * 4000 bytes, never surfaces security's output, and the caller deletes the
 * item whenever the read-back does not match.
 */

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const cfg = require('./config');
const vaultMod = require('./vault');
const { ensureDir, log } = require('./util');

const SHARED = 'shared';
const ENV_PREFIX = 'Claude Code-credentials-';
const MARKER = '.claude-switch-home.json';
// Shared with ~/.claude by symlink (ops/fable_env.py LINKS).
const LINKS = ['settings.json', 'CLAUDE.md', 'hooks', 'agents', 'skills', 'commands', 'plugins', 'projects', 'keybindings.json'];
// Machine-setup keys of ~/.claude.json copied into the home's own .claude.json
// (ops/fable_env.py HOME_KEYS, plus the Chrome intro flag: a new dir shows that
// intro once otherwise, spec 72 section 6).
const HOME_KEYS = [
  'mcpServers', 'projects', 'hasCompletedOnboarding', 'lastOnboardingVersion', 'theme', 'autoUpdates',
  'bypassPermissionsModeAccepted', 'hasAcknowledgedCostThreshold', 'editorMode', 'preferredNotifChannel',
  'autoConnectIde', 'claudeInChromeDefaultEnabled', 'hasCompletedClaudeInChromeOnboarding',
];
const MIN_ACCESS_LEFT_MS = 3600 * 1000;
const SECURITY_LINE_MAX = 4000; // measured hard limit 4095 bytes per line
// Every claude-switch command that loads and saves the whole vault.
const WRITER_RE = /claude-switch(\.js)? (run|watch|check|use|switch|add|remove|rm|capture|usage|home|login)\b/;
const LOCK_STALE_MS = 60 * 1000; // same lock and staleness as the panel's refreshes (src/ui/accounts.js)
const VERIFY_TRIES = 3;
const VERIFY_GAP_MS = 200;

// --- deps ----------------------------------------------------------------------

function sha8(s) {
  return crypto.createHash('sha256').update(s).digest('hex').slice(0, 8);
}

/** Throwaway prefix for tests: every service then starts with it, shared included. */
function servicePrefixOverride() {
  const p = process.env.CLAUDE_SWITCH_HOME_SERVICE_PREFIX;
  return p && p.trim() ? p.trim() : null;
}

function defaultServiceOf(dir) {
  const p = servicePrefixOverride();
  if (dir == null) return p ? `${p}shared` : cfg.KEYCHAIN_SERVICE;
  return (p || ENV_PREFIX) + sha8(dir);
}

function securityAccount() {
  return cfg.keychainAccount;
}

/** The real Keychain, through `security`. No secret ever reaches argv or a log. */
const realKeychain = {
  exists(service) {
    // Attributes only (no -w): nothing secret is read.
    const r = spawnSync('security', ['find-generic-password', '-s', service, '-a', securityAccount()], { encoding: 'utf8', timeout: 10000 });
    if (r.error) return null;
    if (r.status === 0) return true;
    if (r.status === 44) return false;
    return null;
  },
  read(service) {
    const r = spawnSync('security', ['find-generic-password', '-s', service, '-a', securityAccount(), '-w'], {
      encoding: 'utf8',
      timeout: 10000,
      maxBuffer: 4 * 1024 * 1024,
    });
    if (r.error) return { found: null, error: `security: ${r.error.code || 'spawn failed'}` };
    if (r.status === 44) return { found: false };
    if (r.status !== 0) return { found: null, error: `security exit ${r.status}` };
    const blob = String(r.stdout || '').replace(/\n$/, '');
    if (!blob.trim()) return { found: null, error: 'empty item' };
    return { found: true, blob };
  },
  write(service, blob) {
    const acct = securityAccount();
    if (/["\n\\]/.test(service) || /["\n\\]/.test(acct)) return { ok: false, error: 'service or account name has a quote or newline' };
    const line = `add-generic-password -U -s "${service}" -a "${acct}" -X ${Buffer.from(blob, 'utf8').toString('hex')}\n`;
    if (line.length > SECURITY_LINE_MAX) return { ok: false, error: `the login is too long for security -i (${Buffer.byteLength(blob, 'utf8')} bytes)` };
    // stdout/stderr are dropped on purpose: on failure they can echo the hex.
    const r = spawnSync('security', ['-i'], { input: line, encoding: 'utf8', timeout: 10000 });
    if (r.error) return { ok: false, error: `security: ${r.error.code || 'spawn failed'}` };
    return r.status === 0 ? { ok: true } : { ok: false, error: `security -i exit ${r.status}` };
  },
  remove(service) {
    const r = spawnSync('security', ['delete-generic-password', '-s', service, '-a', securityAccount()], { encoding: 'utf8', timeout: 10000 });
    if (r.error) return { ok: false, error: `security: ${r.error.code || 'spawn failed'}` };
    if (r.status === 0) return { ok: true };
    if (r.status === 44) return { ok: false, notFound: true };
    return { ok: false, error: `security exit ${r.status}` };
  },
};

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return !!(e && e.code === 'EPERM');
  }
}

function psList(withEnv) {
  const args = withEnv ? ['-axEww', '-o', 'pid=,command='] : ['-axww', '-o', 'pid=,ppid=,command='];
  const r = spawnSync('ps', args, { encoding: 'utf8', timeout: 5000, maxBuffer: 64 * 1024 * 1024 });
  if (r.error || r.status !== 0 || !String(r.stdout || '').trim()) throw new Error('ps failed');
  return String(r.stdout);
}

const WRITER_SUBCOMMANDS = ['run', 'watch', 'check', 'use', 'switch', 'add', 'remove', 'rm', 'capture', 'usage', 'home', 'login'];
// Launchers that carry the command text in their own argv but are not the writer.
const NOT_WRITER_ARGV0 = /^(sh|bash|zsh|dash|fish|env|sudo|timeout|nohup)$/;
const NODE_ARGV0 = /^node(\d+(\.\d+)*)?$/;
const BIN_RE = /^claude-switch(\.js)?$/;

/**
 * Is a ps command line a process that IS a vault writer? Only node running the
 * claude-switch bin (argv: node [node options] <.../claude-switch(.js)> <sub>),
 * or the bin itself as argv0 (<.../claude-switch(.js)> <sub>), with <sub> one of
 * WRITER_SUBCOMMANDS. A shell, env, sudo, timeout or nohup whose argv merely
 * contains that text is never one. Pure; exported for tests.
 */
function isWriterCommand(cmdline) {
  const t = String(cmdline || '').trim().split(/\s+/).filter(Boolean);
  if (!t.length) return false;
  const a0 = path.basename(t[0]);
  if (NOT_WRITER_ARGV0.test(a0)) return false;
  let i;
  if (BIN_RE.test(a0)) i = 1;
  else if (NODE_ARGV0.test(a0)) {
    let j = 1;
    while (j < t.length && t[j].startsWith('-')) j++; // node options before the script
    if (j >= t.length || !BIN_RE.test(path.basename(t[j]))) return false;
    i = j + 1;
  } else return false;
  return i < t.length && WRITER_SUBCOMMANDS.includes(t[i]);
}

/**
 * Another live claude-switch process that loads and saves the whole vault.
 * Excluded: this process and every ancestor of it (walked by ppid through the
 * same listing), so the shell that launched `home add` never blocks it.
 */
function defaultWriterCheck(d) {
  for (const f of [cfg.runLockFile, cfg.watchLockFile]) {
    const j = readJson(f);
    const pid = j && Number(j.pid);
    if (pid && pid !== process.pid && d.pidAlive(pid)) return { pid };
  }
  let text;
  try {
    text = d.psList(false);
  } catch (e) {
    return { error: e.message };
  }
  const rows = [];
  const parent = new Map();
  for (const line of text.split('\n')) {
    const m = line.match(/^\s*(\d+)\s+(\d+)\s+(.*)$/);
    if (!m) continue;
    rows.push({ pid: Number(m[1]), cmd: m[3] });
    parent.set(Number(m[1]), Number(m[2]));
  }
  if (!rows.length) return { error: 'ps listing has no pid/ppid rows' };
  const mine = new Set([process.pid]);
  for (let p = parent.get(process.pid); p && p > 1 && !mine.has(p); p = parent.get(p)) mine.add(p);
  if (process.ppid) mine.add(process.ppid); // even when the listing missed us
  for (const r of rows) {
    if (mine.has(r.pid)) continue;
    if (isWriterCommand(r.cmd)) return { pid: r.pid };
  }
  return null;
}

function resolveDeps(deps = {}) {
  const d = {
    homeDir: deps.homeDir || os.homedir(),
    vault: deps.vault || vaultMod,
    keychain: deps.keychain || realKeychain,
    serviceOf: deps.serviceOf || defaultServiceOf,
    pidAlive: deps.pidAlive || pidAlive,
    psList: deps.psList || psList,
    now: deps.now || Date.now,
    sleep: deps.sleep || sleepSync,
    lockFile: deps.lockFile || path.join(cfg.switchHome, 'vault-refresh.lock'),
    log: deps.log || log,
    displaceRoot: deps.displaceRoot || null,
    retiredDir: deps.retiredDir || path.join(cfg.switchHome, 'retired'),
    fault: deps.fault || (() => {}),
    spawn: deps.spawn || null,
    claudeBin: deps.claudeBin || null,
    env: deps.env || process.env,
  };
  d.writerCheck = deps.writerCheck || (() => defaultWriterCheck(d));
  return d;
}

function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch (_) {}
}

/**
 * The panel's vault lock (<state dir>/vault-refresh.lock): O_EXCL, {pid, at};
 * stale when its pid is dead or after 60 s. -> {ok} or {ok:false, pid, error}.
 */
function takeLock(d) {
  const file = d.lockFile;
  ensureDir(path.dirname(file), 0o700);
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
    const stale = Date.now() - at > LOCK_STALE_MS || !pid || !d.pidAlive(pid);
    if (!stale) return { ok: false, pid };
    try {
      fs.unlinkSync(file);
    } catch (_) {}
  }
  return { ok: false, pid: null, error: 'lock contention' };
}

function releaseLock(d) {
  const j = readJson(d.lockFile);
  if (j && Number(j.pid) === process.pid) {
    try {
      fs.unlinkSync(d.lockFile);
    } catch (_) {}
  }
}

/** Run fn under the vault lock; a held lock refuses. */
function withLock(d, fn) {
  const lk = takeLock(d);
  if (!lk.ok) {
    return {
      ok: false,
      home: null,
      error: lk.pid
        ? `הכספת נעולה על ידי תהליך אחר (pid ${lk.pid}, למשל רענון מהפאנל); נסה שוב בעוד דקה`
        : `לא ניתן לנעול את הכספת (${lk.error}); לא ממשיכים`,
    };
  }
  try {
    return fn();
  } finally {
    releaseLock(d);
  }
}

function writerText(writer) {
  return writer.pid
    ? `תהליך claude-switch אחר שכותב לכספת רץ עכשיו (pid ${writer.pid}); עצור אותו ונסה שוב`
    : `לא ניתן לקרוא את רשימת התהליכים (${writer.error}); לא ממשיכים בלי לדעת שאין claude-switch אחר שכותב לכספת`;
}

/** A call whose throw counts as "cannot tell". */
function tryCall(fn, onThrow) {
  try {
    return fn();
  } catch (e) {
    return onThrow(e);
  }
}

/** Remove an item and verify: true only when exists() says false afterwards. */
function ensureGone(d, service) {
  const rm = tryCall(() => d.keychain.remove(service), (e) => ({ ok: false, error: e.message }));
  const ex = tryCall(() => d.keychain.exists(service), () => null);
  return { gone: ex === false, rm, exists: ex === true ? true : ex === false ? false : null };
}

/** Load the vault up to VERIFY_TRIES times. -> {v} or {error}. */
function loadRetry(d) {
  let err = null;
  for (let i = 0; i < VERIFY_TRIES; i++) {
    if (i > 0) d.sleep(VERIFY_GAP_MS);
    try {
      return { v: d.vault.load() };
    } catch (e) {
      err = e;
    }
  }
  return { error: String((err && err.message) || err) };
}

function deleteCmd(service) {
  return `security delete-generic-password -s "${service}" -a "${cfg.keychainAccount}"`;
}

// --- small file helpers -------------------------------------------------------------

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (_) {
    return null;
  }
}

/** -> {exists, obj} or throws when the file exists but is not a JSON object. */
function readJsonStrict(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return { exists: false, obj: {}, raw: null };
    throw e;
  }
  const obj = JSON.parse(raw);
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new Error(`${file} is not a JSON object`);
  return { exists: true, obj, raw };
}

function writeJsonAtomic(file, obj) {
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.tmp-${process.pid}`);
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, file);
}

function writeRawAtomic(file, raw) {
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.tmp-${process.pid}`);
  fs.writeFileSync(tmp, raw, { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, file);
}

function isDir(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch (_) {
    return false;
  }
}

function lstatOrNull(p) {
  try {
    return fs.lstatSync(p);
  } catch (_) {
    return null;
  }
}

function oauthOf(blob) {
  try {
    const o = JSON.parse(blob);
    const oauth = o && o[cfg.OAUTH_KEY];
    return oauth && typeof oauth === 'object' ? oauth : null;
  } catch (_) {
    return null;
  }
}

// --- names and dirs -------------------------------------------------------------------

function validName(name) {
  return typeof name === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name) && name !== SHARED;
}

/** Absolute dir of a home, or null for "shared". Pure; the one place the string is built. */
function dirOf(name, { deps } = {}) {
  if (name === SHARED || name == null) return null;
  if (!validName(name)) throw new Error(`bad home name: ${JSON.stringify(name)}`);
  const homeDir = (deps && deps.homeDir) || os.homedir();
  return path.join(homeDir, '.claude-envs', name);
}

function sharedPath(d) {
  return path.join(d.homeDir, '.claude');
}

function linkedState(d, dir) {
  const shared = sharedPath(d);
  for (const n of LINKS) {
    const src = path.join(shared, n);
    if (!fs.existsSync(src)) continue;
    const st = lstatOrNull(path.join(dir, n));
    if (!st || !st.isSymbolicLink()) return false;
    try {
      if (fs.readlinkSync(path.join(dir, n)) !== src) return false;
    } catch (_) {
      return false;
    }
  }
  return true;
}

/** Every home: shared first, then each directory under <home>/.claude-envs. */
function list({ deps } = {}) {
  const d = resolveDeps(deps);
  const out = [];
  const sp = sharedPath(d);
  out.push(describe(d, SHARED, null, sp));
  const root = path.join(d.homeDir, '.claude-envs');
  let names = [];
  try {
    names = fs.readdirSync(root).sort();
  } catch (_) {
    names = [];
  }
  for (const n of names) {
    if (n.startsWith('.') || !validName(n)) continue;
    const dir = dirOf(n, { deps: d });
    if (!isDir(dir)) continue;
    out.push(describe(d, n, dir, dir));
  }
  return out;
}

function describe(d, name, dir, where) {
  const ident = readJson(name === SHARED ? path.join(d.homeDir, '.claude.json') : path.join(where, '.claude.json'));
  const acct = (ident && ident.oauthAccount) || null;
  const service = d.serviceOf(dir);
  let hasItem = null;
  try {
    hasItem = d.keychain.exists(service);
  } catch (_) {
    hasItem = null;
  }
  // The account is what the home's own credential says (its accountUuid, read
  // in memory only); the identity file's email counts only when it names that
  // same account. No credential readable: the identity file, as before.
  let blobUuid = null;
  try {
    const r = hasItem === false ? null : d.keychain.read(service);
    const o = r && r.found === true ? oauthOf(r.blob) : null;
    blobUuid = o && typeof o.accountUuid === 'string' ? o.accountUuid : null;
  } catch (_) {
    blobUuid = null;
  }
  const fileUuid = acct && typeof acct.accountUuid === 'string' ? acct.accountUuid : null;
  const fileEmail = acct && typeof acct.emailAddress === 'string' ? acct.emailAddress : null;
  const accountUuid = blobUuid || fileUuid;
  const email = !blobUuid || fileUuid === blobUuid ? fileEmail : knownEmail(blobUuid);
  const marker = name === SHARED ? null : readJson(path.join(where, MARKER));
  return {
    name,
    dir,
    path: where,
    removePending: !!(marker && marker.removePending === true),
    addIncomplete: !!(marker && marker.addIncomplete === true),
    service,
    exists: isDir(where),
    linked: name === SHARED ? true : linkedState(d, where),
    hasItem: hasItem === true ? true : hasItem === false ? false : null,
    email,
    accountUuid,
    identityFileStale: !!(blobUuid && fileUuid && blobUuid !== fileUuid),
    managed: name === SHARED ? false : fs.existsSync(path.join(where, MARKER)),
  };
}

/**
 * An account's email by accountUuid, from what claude-switch read from a
 * credential: the measurement store (profile answer), else shared-login.json.
 */
function knownEmail(uuid) {
  if (!uuid) return null;
  try {
    const dir = path.join(cfg.switchHome, 'usage');
    const j = readJson(path.join(dir, `${uuid.replace(/[^A-Za-z0-9._-]/g, '_')}.json`));
    if (j && j.identity && j.identity.accountUuid === uuid && j.identity.email) return j.identity.email;
  } catch (_) {}
  const sl = readJson(path.join(cfg.switchHome, 'shared-login.json'));
  if (sl) {
    if (sl.current && sl.current.accountUuid === uuid && sl.current.email) return sl.current.email;
    for (const g of Object.values(sl.generations || {})) if (g && g.accountUuid === uuid && g.email) return g.email;
  }
  return null;
}

// --- sync ---------------------------------------------------------------------------------

function displaceRoot(d) {
  if (d.displaceRoot) return d.displaceRoot;
  const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
  return `/private/tmp/claude-${uid}`;
}

/** Move a file/dir/link out of the way, never delete it. -> destination. */
function displace(d, p, ts) {
  const destRoot = path.join(displaceRoot(d), `claude-switch-displaced-${ts}`);
  fs.mkdirSync(destRoot, { recursive: true, mode: 0o700 });
  let dest = path.join(destRoot, path.basename(p));
  for (let i = 1; fs.existsSync(dest) || lstatOrNull(dest); i++) dest = path.join(destRoot, `${path.basename(p)}.${i}`);
  fs.renameSync(p, dest); // EXDEV throws: then nothing is moved and sync stops
  return dest;
}

/** Make a home share the shared setup. Idempotent. -> string[] report. */
function sync(name, { deps } = {}) {
  const d = resolveDeps(deps);
  if (!validName(name)) throw new Error(`cannot sync ${JSON.stringify(name)}: not a home name (the shared dir is the source)`);
  const dir = dirOf(name, { deps: d });
  const ownFile = path.join(dir, '.claude.json');
  const own = readJsonStrict(ownFile); // a corrupt own file stops sync before anything moves
  ensureDir(path.dirname(dir), 0o700);
  if (!isDir(dir)) fs.mkdirSync(dir, { mode: 0o700 });
  const shared = sharedPath(d);
  const ts = d.now();
  const report = [];
  for (const n of LINKS) {
    const src = path.join(shared, n);
    const dst = path.join(dir, n);
    if (!fs.existsSync(src)) continue;
    const st = lstatOrNull(dst);
    if (st && st.isSymbolicLink()) {
      let target = null;
      try {
        target = fs.readlinkSync(dst);
      } catch (_) {}
      if (target === src) continue;
      report.push(`displaced link ${n} -> ${displace(d, dst, ts)}`);
    } else if (st) {
      report.push(`displaced ${n} -> ${displace(d, dst, ts)}`);
    }
    fs.symlinkSync(src, dst);
    report.push(`linked ${n}`);
  }
  const home = readJson(path.join(d.homeDir, '.claude.json')) || {};
  const merged = Object.assign({}, own.obj);
  for (const k of HOME_KEYS) if (Object.prototype.hasOwnProperty.call(home, k)) merged[k] = home[k];
  if (JSON.stringify(merged) !== JSON.stringify(own.obj) || !own.exists) {
    writeJsonAtomic(ownFile, merged);
    report.push(`merged .claude.json (${HOME_KEYS.filter((k) => Object.prototype.hasOwnProperty.call(home, k)).join(', ')})`);
  }
  return report;
}

// --- add ------------------------------------------------------------------------------------

function refuse(error) {
  return { ok: false, home: null, error };
}

/**
 * Every Keychain item of a home, read for the refresh-token comparison.
 * -> {items: [{name, rt}]} or {error} when any read fails (never "not held").
 */
function homeRefreshTokens(d) {
  const items = [];
  for (const h of list({ deps: d })) {
    const r = d.keychain.read(h.service);
    if (!r || r.found === null || r.found === undefined) return { error: `לא ניתן לקרוא את פריט ה-Keychain של ${h.name} (${(r && r.error) || 'שגיאה'})` };
    if (r.found === false) continue;
    const oauth = oauthOf(r.blob);
    if (!oauth) return { error: `פריט ה-Keychain של ${h.name} אינו כניסה קריאה` };
    items.push({ name: h.name, rt: typeof oauth.refreshToken === 'string' ? oauth.refreshToken : null });
  }
  return { items };
}

/**
 * A vault account -> a home of its own (SPEC 12.2). Each precondition refuses
 * with nothing changed; each step is verified before the next; any failure
 * after the Keychain write deletes the item and leaves the vault as it was.
 */
function add(vaultId, { name, deps } = {}) {
  const d = resolveDeps(deps);
  return withLock(d, () => addLocked(vaultId, name, d));
}

function addLocked(vaultId, name, d) {
  const homeName = name || vaultId;
  const now = d.now();
  if (!validName(homeName)) return refuse(`שם בית לא תקין: ${JSON.stringify(homeName)} (אותיות לטיניות, ספרות, . _ -; לא shared)`);

  const v0 = d.vault.load();
  const entry = d.vault.getAccount(v0, vaultId);
  if (!entry) return refuse(`אין בכספת חשבון בשם ${vaultId}`);
  if (d.vault.isInvalid(entry)) return refuse(`החשבון ${vaultId} מסומן בכספת ככניסה מתה (${entry.invalidReason || 'ללא סיבה'}); אין מה להעביר`);
  const activeId = d.vault.readActiveId();
  if (vaultId === activeId || vaultId === v0.activeId) {
    return refuse(`החשבון ${vaultId} הוא הכניסה הפעילה של ~/.claude; אותה כניסה לא תוחזק בשני מקומות`);
  }
  const oauth = oauthOf(entry.credentials);
  if (!oauth || typeof oauth.refreshToken !== 'string' || !oauth.refreshToken || typeof oauth.accessToken !== 'string' || !oauth.accessToken) {
    return refuse(`לרשומה ${vaultId} בכספת אין ${cfg.OAUTH_KEY} עם טוקן גישה וטוקן רענון`);
  }
  const left = typeof oauth.expiresAt === 'number' ? oauth.expiresAt - now : null;
  if (left == null || left <= MIN_ACCESS_LEFT_MS) {
    const h = left == null ? 'לא ידוע' : `${Math.max(0, Math.round(left / 60000))} דקות`;
    return refuse(`לטוקן הגישה של ${vaultId} נשארה פחות משעה (${h}); סשן שיתחיל עליו ירענן אותו מיד. מדוד עם רענון קודם`);
  }

  const dir = dirOf(homeName, { deps: d });
  const service = d.serviceOf(dir);
  const ownFile = path.join(dir, '.claude.json');
  const existsBefore = isDir(dir);
  let ownBefore;
  try {
    ownBefore = readJsonStrict(ownFile);
  } catch (e) {
    return refuse(`הקובץ ${ownFile} אינו JSON תקין; לא נוגעים בו`);
  }
  if (ownBefore.obj.oauthAccount) return refuse(`בבית ${homeName} כבר רשומה כניסה (oauthAccount ב-.claude.json)`);
  const has = d.keychain.exists(service);
  if (has === true) return refuse(`לבית ${homeName} כבר יש פריט Keychain (${service})`);
  if (has !== false) return refuse(`לא ניתן לבדוק את פריט ה-Keychain של ${homeName}; לא ממשיכים בלי לדעת`);

  const held = homeRefreshTokens(d);
  if (held.error) return refuse(`${held.error}; לא ממשיכים בלי לדעת שהכניסה לא מוחזקת כבר`);
  const twin = held.items.find((it) => it.rt && it.rt === oauth.refreshToken);
  if (twin) return refuse(`אותו טוקן רענון כבר מוחזק בבית ${twin.name}; שני מחזיקים מבטלים זה את זה`);

  const writer = d.writerCheck();
  if (writer) return refuse(writerText(writer));

  // 1. The dir, linked to the shared setup.
  let report;
  try {
    report = sync(homeName, { deps: d });
    fs.chmodSync(dir, 0o700); // it is about to hold a login
  } catch (e) {
    return refuse(`הכנת התיקייה ${dir} נכשלה: ${e.message}`);
  }
  if (!linkedState(d, dir)) return refuse(`התיקייה ${dir} לא קושרה להגדרות המשותפות`);

  // 2. The Keychain item: claudeAiOauth only, on stdin, read back and compared in memory.
  const blob = JSON.stringify({ [cfg.OAUTH_KEY]: oauth });
  const w = tryCall(() => d.keychain.write(service, blob), (e) => ({ ok: false, error: e.message }));
  const back = tryCall(() => d.keychain.read(service), (e) => ({ found: null, error: e.message }));
  const backOauth = back && back.found === true ? oauthOf(back.blob) : null;
  if (!w || !w.ok || !backOauth || backOauth.refreshToken !== oauth.refreshToken) {
    // Whatever the write did (a failed long write leaves a partial item; a read
    // that cannot tell may hide a full one): remove, and only exists()==false counts.
    const g = ensureGone(d, service);
    const why = (w && !w.ok && w.error) || (back && back.found === null ? `הקריאה החוזרת לא הצליחה: ${back.error || 'שגיאה'}` : 'הקריאה החוזרת לא תאמה');
    if (!g.gone) {
      d.log(`home add: ${vaultId} -> ${homeName}: keychain item ${service} may remain after a failed write (exists: ${g.exists}); check by hand: ${deleteCmd(service)}`);
      return refuse(`כתיבת פריט ה-Keychain נכשלה (${why}). פריט ה-Keychain ${service} אולי נשאר: בדוק ידנית (${deleteCmd(service)}). הרשומה בכספת לא שונתה`);
    }
    return refuse(`כתיבת פריט ה-Keychain ${service} נכשלה (${why}); הפריט לא קיים והכספת לא שונתה`);
  }

  const markerFile = path.join(dir, MARKER);
  const retiredDir = d.retiredDir;
  let retiredFile = path.join(retiredDir, `${vaultId}.vault-entry.json`);
  let wroteRetired = false;
  let wroteMarker = false;
  const markerBody = { v: 1, createdBy: 'claude-switch home add', vaultId, name: homeName, service, at: now, dirExistedBefore: existsBefore };
  const email = (entry.identity && entry.identity.emailAddress) || '?';

  /** Before the point of no return: undo, but a retired copy goes only once the vault is seen to hold the login. */
  const rollback = (why) => {
    const g = ensureGone(d, service);
    const lv = loadRetry(d);
    const ev = lv.v ? d.vault.getAccount(lv.v, vaultId) : null;
    const vaultHolds = !!(ev && oauthOf(ev.credentials) && oauthOf(ev.credentials).refreshToken === oauth.refreshToken);
    if (g.gone) {
      try {
        if (ownBefore.exists) writeRawAtomic(ownFile, ownBefore.raw);
        else fs.unlinkSync(ownFile);
      } catch (_) {}
      if (wroteMarker) {
        try {
          fs.unlinkSync(markerFile);
        } catch (_) {}
      }
    } else {
      // The home may still hold the login: say so in the marker so `home list` shows it.
      try {
        writeJsonAtomic(markerFile, Object.assign({}, markerBody, { addIncomplete: true }));
      } catch (_) {}
    }
    if (wroteRetired && vaultHolds) {
      try {
        fs.unlinkSync(retiredFile);
      } catch (_) {}
    }
    const kcHe = g.gone ? 'פריט ה-Keychain נמחק' : `פריט ה-Keychain ${service} אולי נשאר: בדוק ידנית (${deleteCmd(service)})`;
    const vHe = vaultHolds ? 'הכספת מחזיקה את הכניסה כפי שהייתה' : lv.v ? 'הרשומה לא נמצאה בכספת' : `לא ניתן לקרוא את הכספת (${lv.error})`;
    const retHe = wroteRetired ? (vaultHolds ? 'העותק ב-retired נמחק' : `העותק ב-retired נשמר: ${retiredFile}`) : '';
    d.log(`home add: ${vaultId} -> ${homeName} FAILED (${why}); keychain item ${g.gone ? 'deleted' : `MAY REMAIN (${deleteCmd(service)})`}; vault ${vaultHolds ? 'holds the login' : lv.v ? 'has no such entry' : 'unreadable'}; retired copy ${wroteRetired ? (vaultHolds ? 'deleted' : 'kept') : 'not written'}`);
    return refuse([why, kcHe, vHe, retHe].filter(Boolean).join('; '));
  };

  try {
    // 3. oauthAccount into the home's own .claude.json.
    d.fault('identity');
    const ident = Object.assign({}, entry.identity || {});
    delete ident.source;
    const cur = readJsonStrict(ownFile).obj;
    cur.oauthAccount = ident;
    writeJsonAtomic(ownFile, cur);
    const check = readJsonStrict(ownFile).obj;
    if (!check.oauthAccount || JSON.stringify(check.oauthAccount) !== JSON.stringify(ident)) throw new Error('oauthAccount did not read back');

    // 4. The marker: this home was made by claude-switch.
    d.fault('marker');
    writeJsonAtomic(markerFile, markerBody);
    wroteMarker = true;

    // 5. The retired copy of the vault entry (0600). An older copy is kept.
    d.fault('retired');
    ensureDir(retiredDir, 0o700);
    if (fs.existsSync(retiredFile)) retiredFile = path.join(retiredDir, `${vaultId}.vault-entry.${now}.json`);
    writeJsonAtomic(retiredFile, entry);
    wroteRetired = true;
    const rcheck = readJson(retiredFile);
    if (!rcheck || rcheck.credentials !== entry.credentials) throw new Error('retired copy did not read back');
  } catch (e) {
    return rollback(`שלב נכשל: ${e.message}`);
  }

  // 6. Remove the entry from the vault (fresh load, that one account).
  let v1;
  try {
    d.fault('vault');
    v1 = d.vault.load();
    const e1 = d.vault.getAccount(v1, vaultId);
    if (!e1) throw new Error('the vault entry disappeared meanwhile');
    const o1 = oauthOf(e1.credentials);
    if (!o1 || o1.refreshToken !== oauth.refreshToken) throw new Error('the vault entry changed meanwhile');
    if (v1.activeId === vaultId) throw new Error('the vault entry became the active login meanwhile');
    d.vault.removeAccount(v1, vaultId);
  } catch (e) {
    return rollback(`שלב נכשל: ${e.message}`);
  }

  // The point of no return: from the save on, nothing is undone unless the
  // vault is read and seen to still hold the login.
  let saveError = null;
  try {
    d.fault('save');
    d.vault.save(v1);
  } catch (e) {
    saveError = e.message;
  }
  let lv = null;
  try {
    d.fault('verify');
    lv = { v: d.vault.load() };
  } catch (_) {
    lv = null;
  }
  if (!lv) lv = loadRetry(d);
  if (lv.v) {
    const e2 = d.vault.getAccount(lv.v, vaultId);
    const o2 = e2 ? oauthOf(e2.credentials) : null;
    if (e2 && o2 && o2.refreshToken === oauth.refreshToken) {
      return rollback(`השמירה לכספת לא נקלטה${saveError ? ` (${saveError})` : ''}`);
    }
    if (e2) {
      d.log(`home add: ${vaultId} -> ${homeName}: the vault entry changed during the save; keychain item ${service} and retired copy ${retiredFile} kept`);
      return { ok: false, home: homeName, dir, service, retired: retiredFile, error: `הרשומה ${vaultId} בכספת השתנתה תוך כדי (טוקן רענון אחר). הבית ${homeName} מחזיק את הכניסה הקודמת (${service}), העותק נשמר ב-${retiredFile}; לא נמחק דבר. בדוק ידנית` };
    }
    d.log(`home add: vault "${vaultId}" (${email}) -> home "${homeName}" ${dir}, keychain ${service}; vault entry retired to ${retiredFile} and removed`);
    return { ok: true, home: homeName, dir, service, retired: retiredFile, report, error: null };
  }
  const warning = `הבית נוצר והפריט נכתב; לא אומת שהרשומה הוסרה מהכספת (${lv.error}). בדוק עם claude-switch list; העותק נשמר ב-${retiredFile}`;
  d.log(`home add: vault "${vaultId}" (${email}) -> home "${homeName}", keychain ${service} written; vault removal NOT VERIFIED (${lv.error}); everything kept`);
  return { ok: true, home: homeName, dir, service, retired: retiredFile, report, error: null, warning };
}

// --- login: renew or create a login in a home of its own ----------------------------------

/** What a home's own credential says: {found, accountUuid, loginEndsAt}. In memory; no token leaves. */
function credentialFacts(d, service) {
  let r = null;
  try {
    r = d.keychain.read(service);
  } catch (e) {
    return { found: null, accountUuid: null, loginEndsAt: null, error: e.message };
  }
  if (!r || r.found !== true) return { found: r ? (r.found === false ? false : null) : null, accountUuid: null, loginEndsAt: null, error: (r && r.error) || null };
  const o = oauthOf(r.blob) || {};
  return {
    found: true,
    accountUuid: typeof o.accountUuid === 'string' ? o.accountUuid : null,
    loginEndsAt: typeof o.refreshTokenExpiresAt === 'number' ? o.refreshTokenExpiresAt : null,
  };
}

function heDate(ms) {
  const x = new Date(ms);
  return `${x.getDate()}.${x.getMonth() + 1}.${x.getFullYear()}`;
}

function defaultSpawn(bin, args, opts) {
  const r = spawnSync(bin, args, { stdio: 'inherit', env: opts.env, cwd: opts.cwd });
  return { status: r.status, error: r.error ? r.error.message : null };
}

/**
 * `claude-switch login <name> [--email a] [--force]`: the owner logs in again
 * (or for the first time) in a home of its own, which stops no running
 * session. A missing home is prepared as `home add` prepares one (mode 700,
 * the shared links, the marker), without a Keychain item. Then `claude auth
 * login --claudeai --email <a>` runs in that dir (stdio inherited) and the
 * home's account is read back from its own credential. claude-switch itself
 * never writes the login. A dead vault slot of that account keeps its stored
 * credential and gets `livesInHome: {home, at}`.
 * -> {ok, line (Hebrew), error, home, email, accountUuid, loginEndsAt, matches}
 */
function login(name, { email, force = false, deps } = {}) {
  const d = resolveDeps(deps);
  const now = d.now();
  const shared = name === SHARED;
  if (!shared && !validName(name)) return { ok: false, error: `שם בית לא תקין: ${JSON.stringify(name)} (אותיות לטיניות, ספרות, . _ -)` };
  const dir = shared ? sharedPath(d) : dirOf(name, { deps: d });
  const service = d.serviceOf(shared ? null : dir);
  const existed = isDir(dir);
  const before = existed ? describe(d, name, shared ? null : dir, dir) : null;
  const cur = before && before.hasItem !== false ? credentialFacts(d, service) : { found: false };
  const curEmail = cur.found === true && before ? before.email : null;

  let v = null;
  try {
    v = d.vault.load();
  } catch (_) {
    v = null;
  }
  const slot = v ? d.vault.getAccount(v, name) : null;
  const expected = email || curEmail || (slot && slot.identity && slot.identity.emailAddress) || null;
  if (!expected) return { ok: false, error: `לא ידוע בתור איזה חשבון להיכנס בבית ${name}; צריך --email <כתובת>` };

  if (shared && !force) {
    const same = curEmail && curEmail.toLowerCase() === String(expected).toLowerCase();
    if (!same) {
      const live = liveSessions(SHARED, { deps: d });
      return {
        ok: false,
        error: `לא נכנסים בתיקייה המשותפת בתור ${expected}: היא מחזיקה עכשיו ${curEmail ? `את ${curEmail}` : 'חשבון לא ידוע'}, ו-${live.count} סשנים חיים עליה יתבקשו לבחור חשבון בהודעה הבאה שלהם. להמשיך בכל זאת: --force. בלי לעצור אף סשן: claude-switch login <שם בית חדש> --email ${expected}`,
      };
    }
  }
  const writer = d.writerCheck();
  if (writer) return { ok: false, error: writerText(writer) };

  if (!existed) {
    try {
      ensureDir(path.dirname(dir), 0o700);
      fs.mkdirSync(dir, { mode: 0o700 });
      sync(name, { deps: d });
      fs.chmodSync(dir, 0o700);
      writeJsonAtomic(path.join(dir, MARKER), { v: 1, createdBy: 'claude-switch login', name, service, at: now, dirExistedBefore: false });
    } catch (e) {
      return { ok: false, error: `הכנת התיקייה ${dir} נכשלה: ${e.message}` };
    }
    if (!linkedState(d, dir)) return { ok: false, error: `התיקייה ${dir} לא קושרה להגדרות המשותפות` };
  }

  const bin = d.claudeBin || require('./exec').findBinary();
  if (!bin) return { ok: false, error: 'לא נמצא קובץ ההפעלה של claude' };
  const env = Object.assign({}, d.env, { CLAUDE_SWITCH_ACTIVE: '1' });
  if (shared) delete env.CLAUDE_CONFIG_DIR;
  else env.CLAUDE_CONFIG_DIR = dir;
  const ran = (d.spawn || defaultSpawn)(bin, ['auth', 'login', '--claudeai', '--email', String(expected)], { env, cwd: dir });

  const after = describe(d, name, shared ? null : dir, dir);
  const facts = credentialFacts(d, service);
  const base = { home: name, dir, expected, email: after.email, accountUuid: facts.accountUuid, loginEndsAt: facts.loginEndsAt };
  if (facts.found !== true || !facts.accountUuid) {
    const why = ran && ran.status ? ` (claude auth login יצא בקוד ${ran.status})` : ran && ran.error ? ` (${ran.error})` : '';
    return Object.assign(base, { ok: false, matches: null, error: `אחרי ה-login אין בבית ${name} כניסה קריאה${why}` });
  }
  const matches = !!(after.email && after.email.toLowerCase() === String(expected).toLowerCase());

  // A dead vault slot of this account keeps its stored login; it records that the account now lives here.
  if (v) {
    const deadSlots = (v.accounts || []).filter((a) => a && a.identity && a.identity.accountUuid === facts.accountUuid && a.id !== (shared ? v.activeId : null) && slotDead(a, now));
    if (deadSlots.length) {
      const lk = takeLock(d);
      if (lk.ok) {
        try {
          const v2 = d.vault.load();
          for (const a of deadSlots) {
            const a2 = d.vault.getAccount(v2, a.id);
            if (a2) a2.livesInHome = { home: name, at: now };
          }
          d.vault.save(v2);
        } catch (_) {
          /* the policy finds the account in the home anyway */
        } finally {
          releaseLock(d);
        }
      }
    }
  }
  d.log(`login: home "${name}" now holds ${after.email || facts.accountUuid} (expected ${expected}); login ends ${facts.loginEndsAt ? new Date(facts.loginEndsAt).toISOString() : 'unknown'}`);
  const until = facts.loginEndsAt ? `בתוקף עד ${heDate(facts.loginEndsAt)}` : 'מועד הסיום לא ידוע';
  const line = matches
    ? `הכניסה של ${after.email} בבית ${name} ${until}.`
    : `הבית ${name} מחזיק עכשיו את ${after.email || `החשבון ${facts.accountUuid}`}, לא את ${expected}; ${until}.`;
  return Object.assign(base, { ok: true, matches, line, error: null });
}

/** A vault slot with no living login (the policy's rule, src/policy-tick.js vaultSlotDead). */
function slotDead(a, now) {
  if (a.invalidSince) return true;
  const o = oauthOf(a.credentials || '');
  if (!o || typeof o.refreshToken !== 'string' || !o.refreshToken) return true;
  return typeof o.refreshTokenExpiresAt === 'number' && o.refreshTokenExpiresAt <= now;
}

// --- live sessions ------------------------------------------------------------------------

/**
 * Live Claude sessions of a home: session files whose pid is alive, and (with
 * withEnv) any process whose environment has CLAUDE_CONFIG_DIR=<dir>.
 * -> {count, pids, error}
 */
function liveSessions(name, { deps, withEnv = false } = {}) {
  const d = resolveDeps(deps);
  const dir = name === SHARED ? sharedPath(d) : dirOf(name, { deps: d });
  const pids = new Set();
  let names = [];
  try {
    names = fs.readdirSync(path.join(dir, 'sessions'));
  } catch (_) {
    names = [];
  }
  for (const n of names) {
    if (!n.endsWith('.json')) continue;
    const j = readJson(path.join(dir, 'sessions', n));
    const pid = Number((j && j.pid) || parseInt(n, 10));
    if (Number.isInteger(pid) && d.pidAlive(pid)) pids.add(pid);
  }
  if (withEnv && name !== SHARED) {
    let text;
    try {
      text = d.psList(true);
    } catch (e) {
      return { count: pids.size, pids: [...pids], error: e.message };
    }
    const needle = `CLAUDE_CONFIG_DIR=${dir}`;
    for (const line of text.split('\n')) {
      const m = line.match(/^\s*(\d+)\s+(.*)$/);
      if (!m || Number(m[1]) === process.pid) continue;
      let i = m[2].indexOf(needle);
      while (i >= 0) {
        const before = i === 0 ? ' ' : m[2][i - 1];
        const after = m[2][i + needle.length];
        if (/\s/.test(before) && (after === undefined || /\s/.test(after))) {
          pids.add(Number(m[1]));
          break;
        }
        i = m[2].indexOf(needle, i + 1);
      }
    }
  }
  return { count: pids.size, pids: [...pids].sort((a, b) => a - b), error: null };
}

// --- remove -------------------------------------------------------------------------------

/** A home made by `add` -> back to the vault under `name`. */
function remove(name, { deps } = {}) {
  const d = resolveDeps(deps);
  return withLock(d, () => removeLocked(name, d));
}

function removeLocked(name, d) {
  const now = d.now();
  if (name === SHARED) return { ok: false, error: 'הבית המשותף ~/.claude אינו בית של claude-switch; לא מסירים אותו' };
  if (!validName(name)) return { ok: false, error: `שם בית לא תקין: ${JSON.stringify(name)}` };
  const dir = dirOf(name, { deps: d });
  if (!isDir(dir)) return { ok: false, error: `אין בית בשם ${name}` };
  const markerFile = path.join(dir, MARKER);
  const marker = readJson(markerFile);
  if (!marker || (marker.createdBy !== 'claude-switch home add' && marker.createdBy !== 'claude-switch login')) return { ok: false, error: `הבית ${name} לא נוצר על ידי claude-switch (אין ${MARKER}); לא נוגעים בו` };
  if (marker.removedAt) return { ok: false, error: `הבית ${name} כבר הוחזר לכספת` };

  const live = liveSessions(name, { deps: d, withEnv: true });
  if (live.error) return { ok: false, error: `לא ניתן לבדוק סשנים חיים בבית ${name} (${live.error}); לא ממשיכים בלי לדעת` };
  if (live.count > 0) return { ok: false, error: `בבית ${name} רצים ${live.count} סשנים חיים (pid ${live.pids.join(', ')}); הם מחזיקים את הכניסה` };
  const writer = d.writerCheck();
  if (writer) return { ok: false, error: writerText(writer) };

  const service = d.serviceOf(dir);
  const r = d.keychain.read(service);
  if (!r || r.found !== true) return { ok: false, error: r && r.found === false ? `לבית ${name} אין פריט Keychain` : `קריאת פריט ה-Keychain של ${name} נכשלה (${(r && r.error) || 'שגיאה'})` };
  const oauth = oauthOf(r.blob);
  if (!oauth || !oauth.refreshToken) return { ok: false, error: `פריט ה-Keychain של ${name} אינו כניסה עם טוקן רענון` };

  const v0 = d.vault.load();
  const sameLogin = (v) => {
    const a = d.vault.getAccount(v, name);
    const o = a ? oauthOf(a.credentials) : null;
    return !!(o && o.refreshToken === oauth.refreshToken);
  };
  // A pending remove (vault already written, item left) resumes at the delete.
  const resume = marker.removePending === true && sameLogin(v0);
  if (!resume) {
    if (d.vault.getAccount(v0, name)) return { ok: false, error: `בכספת כבר יש חשבון בשם ${name}` };
    const twin = (v0.accounts || []).find((a) => {
      const o = oauthOf(a.credentials);
      return o && o.refreshToken === oauth.refreshToken;
    });
    if (twin) return { ok: false, error: `אותו טוקן רענון כבר בכספת תחת ${twin.id}` };
  }

  const ownFile = path.join(dir, '.claude.json');
  let own;
  try {
    own = readJsonStrict(ownFile);
  } catch (e) {
    return { ok: false, error: `הקובץ ${ownFile} אינו JSON תקין` };
  }
  const identity = own.obj.oauthAccount || null;

  // 1. Vault entry: the item's ENTIRE blob (the CLI may have added keys, e.g. mcpOAuth).
  //    Never undone once it is written and read back equal.
  let saveError = null;
  if (!resume) try {
    d.fault('vault');
    const v1 = d.vault.load();
    if (d.vault.getAccount(v1, name)) return { ok: false, error: `בכספת הופיע חשבון בשם ${name} תוך כדי; הבית לא שונה` };
    d.vault.upsertAccount(v1, name, { credentials: r.blob, identity, lastCapturedAt: now, exhaustedUntil: null });
    d.vault.save(v1);
  } catch (e) {
    saveError = e.message;
  }
  let lv = null;
  if (resume) lv = { v: v0 };
  else
    try {
      d.fault('verify');
      lv = { v: d.vault.load() };
    } catch (_) {
      lv = null;
    }
  if (!lv) lv = loadRetry(d);
  if (!lv.v) {
    d.log(`home remove: home "${name}": vault write not verified (${lv.error}); keychain item ${service} kept`);
    return { ok: false, error: `לא אומת שהכניסה נכתבה לכספת (${lv.error}); פריט ה-Keychain של ${name} לא נמחק, הבית ממשיך להחזיק את הכניסה` };
  }
  if (!sameLogin(lv.v)) {
    return { ok: false, error: `כתיבת הרשומה לכספת נכשלה${saveError ? ` (${saveError})` : ''}; הבית לא שונה` };
  }

  // 2. Delete the Keychain item. The vault now holds the login: it is kept whatever happens here.
  const rm = tryCall(() => {
    d.fault('keychain-delete');
    return d.keychain.remove(service);
  }, (e) => ({ ok: false, error: e.message }));
  const ex = tryCall(() => d.keychain.exists(service), () => null);
  const email = (identity && identity.emailAddress) || '?';
  const gone = ex === false || (rm && rm.ok && ex !== true);
  if (!gone) {
    // Two holders at rest, named, with the command that finishes the move.
    try {
      writeJsonAtomic(markerFile, Object.assign({}, marker, { removePending: true, removePendingAt: now }));
    } catch (_) {}
    const state = ex === true ? 'עדיין קיים' : 'לא ידוע אם נמחק';
    d.log(`home remove: home "${name}" (${email}) -> vault "${name}" written; keychain ${service} ${ex === true ? 'STILL EXISTS' : 'state unknown'} (${(rm && rm.error) || 'remove reported ok'}); finish with: ${deleteCmd(service)}`);
    return {
      ok: false,
      pending: true,
      error: `הכניסה נכתבה לכספת בשם ${name} ונשארה שם. פריט ה-Keychain ${service} ${state} (${(rm && rm.error) || 'המחיקה דווחה כמוצלחת'}): הכניסה מוחזקת עכשיו גם בבית וגם בכספת. לסיום: ${deleteCmd(service)}`,
    };
  }

  // 3. The home no longer holds a login: drop oauthAccount, keep the marker as history.
  try {
    const cur = readJsonStrict(ownFile).obj;
    delete cur.oauthAccount;
    writeJsonAtomic(ownFile, cur);
    const m = Object.assign({}, marker, { removedAt: now });
    delete m.removePending;
    writeJsonAtomic(markerFile, m);
  } catch (_) {
    /* the login moved already; a stale oauthAccount only blocks a later add, which says so */
  }
  if (ex === null) {
    d.log(`home remove: home "${name}" (${email}) -> vault "${name}"; keychain ${service} deleted (not verified: exists() could not tell)`);
    return { ok: true, error: null, warning: `לא אומת שהפריט נמחק (${service}); בדוק עם claude-switch home list` };
  }
  d.log(`home remove: home "${name}" (${email}) -> vault "${name}"; keychain ${service} deleted`);
  return { ok: true, error: null };
}

module.exports = {
  list,
  dirOf,
  sync,
  add,
  remove,
  liveSessions,
  login,
  credentialFacts,
  // exported for tests and the CLI
  WRITER_RE,
  WRITER_SUBCOMMANDS,
  isWriterCommand,
  defaultWriterCheck,
  defaultServiceOf,
  realKeychain,
  validName,
  LINKS,
  HOME_KEYS,
  MARKER,
  SHARED,
  ENV_PREFIX,
  SECURITY_LINE_MAX,
};
