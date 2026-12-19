'use strict';

/**
 * The freeing rules of SPEC section 6, in one place.
 *
 *   isProtected(p)            inside a protected path, or an ancestor of one
 *   neverReason(p)            the "never" list: system trees, home, work, logins
 *   validate(rule)            per verb, re-run at catalog, preview and apply
 *   catalog / preview / apply mark, review, commit
 *
 * The client never names a path: it sends ids this module issued. Each id maps
 * to an internal rule; preview and apply rebuild from the rule, re-validate and
 * re-measure. Deletion is done with fs (no shell); a symlink root is only ever
 * unlinked; nothing under a protected path is stat'ed, listed or sized.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const cfg = require('../config');
const machine = require('./machine');

const NEOCORTEX = '/Users/home/Code/questo/neocortex';
const CASE_FOLD = process.platform === 'darwin';

/**
 * protectedPaths from <switchHome>/config.json. cfg.config() passes unknown
 * keys through (Object.assign over DEFAULTS), so it is read there; re-read at
 * most every 5 s so a path added while the panel runs takes effect.
 */
let cfgProt = { at: 0, list: [] };
function configProtected() {
  const now = Date.now();
  if (now - cfgProt.at < 5000) return cfgProt.list;
  let list = [];
  try {
    const c = cfg.config();
    list = Array.isArray(c.protectedPaths) ? c.protectedPaths.filter((x) => typeof x === 'string' && x.startsWith('/')).map((x) => path.resolve(x)) : [];
  } catch (_) {
    list = [];
  }
  cfgProt = { at: now, list };
  return list;
}

/** The default protected list (config entries are added on every call). */
const PROTECTED = [NEOCORTEX];

const REGEN_NAMES = ['node_modules', '.next', 'dist', 'build', 'target', '.venv', '__pycache__', '.gradle', 'Pods', 'DerivedData'];
const TMP_RE = /^\.[A-Za-z0-9._-]+\.tmp-\d+$/;
const TMP_MIN_AGE_MS = 10 * 60 * 1000;
const LOG_MAX_BYTES = 20 * 1024 * 1024;
const LOG_KEEP_BYTES = 5 * 1024 * 1024;
const SCRATCH_MIN_AGE_MS = 7 * 24 * 3600 * 1000; // nothing in its first two levels changed for 7 days
const SCRATCH_WALK_CAP = 2000;
const PLAN_TTL_MS = 5 * 60 * 1000;
const TRASH_APP = '/Applications/Claude Switch.app/Contents/MacOS/ClaudeSwitch';

// --- paths -------------------------------------------------------------------

function key(p) {
  let s = path.resolve(String(p));
  if (s.length > 1 && s.endsWith('/')) s = s.slice(0, -1);
  return CASE_FOLD ? s.toLowerCase() : s;
}

/** a is b or inside b. */
function within(a, b) {
  const ka = key(a);
  const kb = key(b);
  if (kb === '/') return true;
  return ka === kb || ka.startsWith(kb + '/');
}

function homeOf(deps = {}) {
  return deps.home || os.homedir();
}

function fsOf(deps = {}) {
  return deps.fs || fs;
}

/** The protected list for this call: defaults, config, and deps (tests). */
function protectedList(deps = {}) {
  return [...PROTECTED, ...configProtected(), ...(deps.protectedPaths || [])];
}

/**
 * Resolve symlinks component by component with lstat/readlink, stopping the
 * moment the accumulated path enters a protected tree (so nothing inside it is
 * ever touched). -> {real, hit, missing, error}
 */
function safeReal(abs, deps = {}) {
  const f = fsOf(deps);
  const prots = protectedList(deps);
  let parts = path.resolve(abs).split('/').filter(Boolean);
  let cur = '/';
  let hops = 0;
  while (parts.length) {
    const next = path.join(cur, parts.shift());
    if (prots.some((pr) => within(next, pr))) return { real: path.join(next, ...parts), hit: true, missing: false };
    let st;
    try {
      st = f.lstatSync(next);
    } catch (_) {
      return { real: path.join(next, ...parts), hit: false, missing: true };
    }
    if (st.isSymbolicLink()) {
      if (++hops > 40) return { real: next, hit: false, missing: false, error: 'too many symlinks' };
      let t;
      try {
        t = f.readlinkSync(next);
      } catch (_) {
        return { real: next, hit: false, missing: true };
      }
      parts = [...path.resolve(cur, t).split('/').filter(Boolean), ...parts];
      cur = '/';
      continue;
    }
    cur = next;
  }
  return { real: cur, hit: false, missing: false };
}

/** Real form of each protected path, resolved through its parent only. */
let realMemo = { key: null, at: 0, out: null };
function protectedReal(deps = {}) {
  const list = protectedList(deps);
  const k = list.join('\0');
  if (realMemo.key === k && Date.now() - realMemo.at < 3000 && !deps.fs) return realMemo.out;
  const out = [];
  for (const p of list) {
    out.push(path.resolve(p));
    const parent = safeReal(path.dirname(path.resolve(p)), Object.assign({}, deps, { protectedPaths: [] }));
    const entry = path.join(parent.real, path.basename(p));
    out.push(entry);
    // the entry itself may be a symlink: protect its target too (one lstat/readlink of the entry, nothing inside it)
    try {
      const f = fsOf(deps);
      if (f.lstatSync(entry).isSymbolicLink()) {
        const tgt = path.resolve(path.dirname(entry), f.readlinkSync(entry));
        out.push(tgt);
        const tp = safeReal(path.dirname(tgt), Object.assign({}, deps, { protectedPaths: [] }));
        out.push(path.join(tp.real, path.basename(tgt)));
      }
    } catch (_) {
      /* absent entry: nothing more to protect */
    }
  }
  realMemo = { key: k, at: Date.now(), out };
  return out;
}

/**
 * True when `absPath` (lexically, or after resolving symlinks) is inside a
 * protected path or is an ancestor of one. Never stats inside the tree.
 */
function isProtected(absPath, { deps = {} } = {}) {
  if (!absPath || typeof absPath !== 'string') return false;
  const abs = path.resolve(absPath);
  const prots = protectedReal(deps);
  const touches = (x) => prots.some((pr) => within(x, pr) || within(pr, x));
  if (touches(abs)) return true;
  const r = safeReal(abs, deps);
  if (r.hit) return true;
  return touches(r.real);
}

/** 'inside' (in or equal to a protected path), 'ancestor' (contains one), or null. */
function protectedRelation(absPath, { deps = {} } = {}) {
  if (!absPath || typeof absPath !== 'string') return null;
  const abs = path.resolve(absPath);
  const prots = protectedReal(deps);
  const r = safeReal(abs, deps);
  if (r.hit || prots.some((pr) => within(abs, pr) || within(r.real, pr))) return 'inside';
  if (prots.some((pr) => within(pr, abs) || within(pr, r.real))) return 'ancestor';
  return null;
}

/** The fixed paths the never-rules name, for one home. */
function lists(deps = {}) {
  const home = homeOf(deps);
  const sw = deps.switchHome || cfg.switchHome;
  const f = fsOf(deps);
  const configDirs = [path.join(home, '.claude')];
  try {
    for (const e of f.readdirSync(path.join(home, '.claude-envs'))) configDirs.push(path.join(home, '.claude-envs', e));
  } catch (_) {
    /* no envs */
  }
  const cofounder = deps.cofounderDir || '/Users/home/Code/COFOUNDER';
  return {
    home,
    switchHome: sw,
    configDirs,
    scratchRoot: deps.scratchRoot || `/private/tmp/claude-${process.getuid ? process.getuid() : 501}`,
    work: [
      ...configDirs.map((d) => path.join(d, 'projects')),
      ...configDirs.map((d) => path.join(d, 'history.jsonl')),
      path.join(home, '.codex', 'sessions'),
      path.join(cofounder, 'state'),
      path.join(cofounder, 'records'),
    ],
    secrets: [
      path.join(sw, 'vault.json'),
      path.join(sw, 'retired'),
      path.join(sw, 'estimates'),
      path.join(sw, 'history'),
      path.join(home, '.claude.json'),
      ...configDirs.map((d) => path.join(d, '.credentials.json')),
      path.join(home, 'Library', 'Keychains'),
    ],
    caches: [
      path.join(home, '.npm', '_cacache'),
      path.join(home, '.cache', 'uv'),
      path.join(home, 'Library', 'Caches', 'pip'),
      path.join(home, 'Library', 'Caches', 'claude-cli-nodejs'),
      path.join(home, '.gradle', 'caches'),
      path.join(home, 'Library', 'Caches', 'ms-playwright'),
    ],
    huggingface: path.join(home, '.cache', 'huggingface'),
    rateDir: path.join(sw, 'rate'),
    logs: [path.join(sw, 'service.log'), path.join(sw, 'switch.log')],
    locks: [path.join(sw, 'run.lock'), path.join(sw, 'watch.lock')],
    allowRoots: [home, deps.scratchRoot || `/private/tmp/claude-${process.getuid ? process.getuid() : 501}`, ...(deps.allowRoots || [])],
  };
}

const SYSTEM_TREES = ['/System', '/usr', '/bin', '/sbin', '/Library', '/Applications', '/private/etc', '/etc', '/opt', '/cores', '/dev', '/Volumes', '/Network'];

/**
 * The never-list, on a real absolute path. Returns a Hebrew reason, or null
 * when none of the never-rules applies. Verb-specific rules come after this.
 */
function neverReason(real, deps = {}) {
  const L = lists(deps);
  const f = fsOf(deps);
  if (isProtected(real, { deps })) return 'מוגן: בתוך neocortex או מכיל אותו';
  if (key(real) === '/') return 'שורש הדיסק';
  if (within(L.home, real)) return 'תיקיית הבית או תיקייה שמכילה אותה';
  if (key(real) === key(path.join(L.home, 'Code'))) return 'תיקיית הפרויקטים ~/Code';
  if (!L.allowRoots.some((r) => within(real, r) && key(real) !== key(r))) return 'מחוץ לתיקיות שמותר לפנות בהן';
  if (SYSTEM_TREES.some((s) => within(real, s))) return 'עץ מערכת';
  if (real.split('/').includes('.git')) return 'תיקיית .git';
  for (const w of L.work) if (within(real, w) || within(w, real)) return 'עבודה: העותק היחיד (תמלילים, היסטוריה, state)';
  for (const s of L.secrets) if (within(real, s) || within(s, real)) return 'כניסה או סוד';
  if (path.basename(real) === '.credentials.json' || path.basename(real) === 'vault.json') return 'כניסה או סוד';
  let st;
  try {
    st = f.lstatSync(real);
  } catch (_) {
    return 'הנתיב לא קיים';
  }
  try {
    const pst = f.lstatSync(path.dirname(real));
    if (!st.isSymbolicLink() && pst.dev !== st.dev) return 'נקודת עיגון';
  } catch (_) {
    return 'אי אפשר לקרוא את התיקייה שמעליו';
  }
  if (st.isDirectory()) {
    try {
      f.lstatSync(path.join(real, '.git'));
      return 'מכיל מאגר git (.git)';
    } catch (_) {
      /* no .git inside: fine */
    }
  }
  return null;
}

/**
 * Common root checks for any path verb: absolute, real path equals the
 * lexical one except for symlinked ancestors, never-list clear.
 *   -> {ok, reason, real, isLink, st}
 */
function checkPath(p, deps = {}) {
  if (typeof p !== 'string' || !path.isAbsolute(p)) return { ok: false, reason: 'נתיב לא מוחלט' };
  const abs = path.resolve(p);
  if (isProtected(abs, { deps })) return { ok: false, reason: 'מוגן: בתוך neocortex או מכיל אותו' };
  const f = fsOf(deps);
  // Resolve the parent (symlinked ancestors are allowed) but never the root itself.
  const parent = safeReal(path.dirname(abs), deps);
  if (parent.hit) return { ok: false, reason: 'מוגן: מצביע אל neocortex' };
  if (parent.missing || parent.error) return { ok: false, reason: 'הנתיב לא קיים' };
  const real = path.join(parent.real, path.basename(abs));
  let st;
  try {
    st = f.lstatSync(real);
  } catch (_) {
    return { ok: false, reason: 'הנתיב לא קיים' };
  }
  const isLink = st.isSymbolicLink();
  if (isLink) {
    // A link is at most unlinked; still refuse a link that sits in a never place.
    const r = neverReasonLink(real, deps);
    if (r) return { ok: false, reason: r };
    return { ok: true, reason: null, real, isLink, st };
  }
  const nr = neverReason(real, deps);
  if (nr) return { ok: false, reason: nr };
  return { ok: true, reason: null, real, isLink, st };
}

function neverReasonLink(real, deps) {
  const L = lists(deps);
  if (!L.allowRoots.some((r) => within(real, r) && key(real) !== key(r))) return 'מחוץ לתיקיות שמותר לפנות בהן';
  if (real.split('/').includes('.git')) return 'תיקיית .git';
  for (const w of [...L.work, ...L.secrets]) if (within(real, w)) return 'עבודה או כניסה';
  return null;
}

// --- git ---------------------------------------------------------------------------

const GIT_SAFE = [
  '-c', 'core.hooksPath=/dev/null',
  '-c', 'core.fsmonitor=false',
  '-c', 'core.attributesFile=/dev/null',
  '-c', 'protocol.file.allow=never',
  '-c', 'diff.external=',
  '-c', 'core.pager=cat',
  '--no-pager',
  '--no-optional-locks',
];
// status of a worktree being validated: everything untracked, submodules included
const WT_STATUS = ['status', '--porcelain', '--untracked-files=all', '--ignore-submodules=none'];

/**
 * A repository's own config can name filters that `git status` would run
 * (filter.<x>.clean); flags cannot neutralise them, so such a repo is not
 * checked from here. Read-only: `git config --local --get-regexp`.
 * -> true (has filters), false, or null (unknown).
 */
async function repoHasFilters(repo, deps = {}) {
  const r = await git(repo, ['config', '--local', '--get-regexp', '^filter\\.'], deps);
  if (r.ok) return r.stdout.trim().length > 0;
  if (r.code === 1) return false; // no match
  return null;
}

function git(repo, args, deps = {}, timeoutMs = 20000) {
  if (isProtected(repo, { deps })) return Promise.resolve({ ok: false, code: null, stdout: '', stderr: '', error: 'protected' });
  return machine.run(machine.bin('git', deps), [...GIT_SAFE, '-C', repo, ...args], {
    timeoutMs,
    deps,
    env: Object.assign({}, process.env, { GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' }),
  });
}

/** Nearest ancestor (exclusive of the path) that holds a `.git`, below home. */
function repoOf(real, deps = {}) {
  const f = fsOf(deps);
  const home = homeOf(deps);
  let d = path.dirname(real);
  while (d && d !== '/' && within(d, home) && key(d) !== key(home)) {
    try {
      f.lstatSync(path.join(d, '.git'));
      return d;
    } catch (_) {
      /* up */
    }
    d = path.dirname(d);
  }
  return null;
}

/** Git confirms it ignores `real` and tracks nothing under it. -> {ok, reason, repo} */
async function gitIgnored(real, deps = {}) {
  const repo = repoOf(real, deps);
  if (!repo) return { ok: false, reason: 'לא בתוך מאגר git', repo: null };
  const rel = path.relative(repo, real);
  const ci = await git(repo, ['check-ignore', '-q', '--', rel], deps);
  if (ci.code === 1) return { ok: false, reason: 'קובץ של מאגר git שאינו מוחרג (git לא מתעלם ממנו)', repo };
  if (!ci.ok) return { ok: false, reason: 'git לא אישר שהתיקייה מוחרגת: ' + (ci.stderr || ci.error || '').trim().slice(0, 200), repo };
  const ls = await git(repo, ['ls-files', '-z', '--', rel], deps);
  if (!ls.ok) return { ok: false, reason: 'git ls-files נכשל', repo };
  if (ls.stdout.length) return { ok: false, reason: 'git עוקב אחרי קבצים בתוכה', repo };
  return { ok: true, reason: null, repo };
}

// --- validators (per rule kind) ------------------------------------------------------

function ok(extra) {
  return Object.assign({ ok: true, reason: null }, extra);
}
function no(reason) {
  return { ok: false, reason };
}

function nowOf(deps) {
  return machine.nowOf(deps);
}

/** One leftover temp file. */
function validateTmpFile(p, deps = {}) {
  const L = lists(deps);
  const c = checkPath(p, deps);
  if (!c.ok) return c;
  const rateReal = safeReal(L.rateDir, deps).real;
  if (key(path.dirname(c.real)) !== key(rateReal)) return no('לא בתיקיית rate');
  if (!TMP_RE.test(path.basename(c.real))) return no('השם אינו של קובץ זמני שנשאר');
  if (c.isLink || !c.st.isFile()) return no('לא קובץ רגיל');
  if (nowOf(deps) - c.st.mtimeMs < TMP_MIN_AGE_MS) return no('צעיר מ-10 דקות: אולי נכתב עכשיו');
  return ok({ real: c.real, bytes: c.st.size });
}

function scanTmp(deps = {}) {
  const L = lists(deps);
  const f = fsOf(deps);
  let names = [];
  try {
    names = f.readdirSync(L.rateDir);
  } catch (_) {
    return [];
  }
  const out = [];
  for (const n of names) {
    if (!TMP_RE.test(n)) continue;
    const v = validateTmpFile(path.join(L.rateDir, n), deps);
    if (v.ok) out.push(v);
  }
  return out;
}

function validateLog(p, deps = {}) {
  const L = lists(deps);
  const c = checkPath(p, deps);
  if (!c.ok) return c;
  if (!L.logs.some((x) => key(path.join(safeReal(path.dirname(x), deps).real, path.basename(x))) === key(c.real))) return no('לא אחד מקבצי היומן של claude-switch');
  if (c.isLink || !c.st.isFile()) return no('לא קובץ רגיל');
  if (c.st.size <= LOG_MAX_BYTES) return no('קטן מ-20 MB');
  return ok({ real: c.real, bytes: c.st.size - LOG_KEEP_BYTES });
}

function pidAlive(pid, deps = {}) {
  const kill = deps.kill || process.kill.bind(process);
  try {
    kill(pid, 0);
    return true;
  } catch (e) {
    return !(e && e.code === 'ESRCH');
  }
}

function validateLock(p, deps = {}) {
  const L = lists(deps);
  const c = checkPath(p, deps);
  if (!c.ok) return c;
  if (!L.locks.some((x) => key(path.join(safeReal(path.dirname(x), deps).real, path.basename(x))) === key(c.real))) return no('לא קובץ נעילה של claude-switch');
  if (c.isLink || !c.st.isFile()) return no('לא קובץ רגיל');
  let j = null;
  try {
    j = JSON.parse(fsOf(deps).readFileSync(c.real, 'utf8'));
  } catch (_) {
    return no('תוכן הנעילה לא נקרא');
  }
  const pid = j && Number(j.pid);
  if (!Number.isInteger(pid) || pid <= 1) return no('אין מזהה תהליך בנעילה');
  if (pidAlive(pid, deps)) return no('התהליך שמחזיק את הנעילה חי');
  return ok({ real: c.real, bytes: c.st.size, pid });
}

function validateCache(p, deps = {}) {
  const L = lists(deps);
  const c = checkPath(p, deps);
  if (!c.ok) return c;
  if (!L.caches.some((x) => key(x) === key(c.real) || key(path.join(safeReal(path.dirname(x), deps).real, path.basename(x))) === key(c.real))) {
    return no('לא ברשימה הסגורה של מטמוני החבילות');
  }
  if (c.isLink) return ok({ real: c.real, isLink: true });
  if (!c.st.isDirectory()) return no('לא תיקייה');
  return ok({ real: c.real });
}

/**
 * Which tool, if any, is using one of the closed-list caches right now,
 * judged from the live process list. -> Hebrew reason or null. Pure.
 * `live.commands` [{argv0, cmd}] missing -> refused (unreadable).
 */
function cacheInUse(cachePath, live, deps = {}) {
  if (!live || !Array.isArray(live.commands)) return 'רשימת התהליכים לא נקראה: לא ידוע מי משתמש במטמון';
  const L = lists(deps);
  const idx = L.caches.findIndex((x) => key(x) === key(cachePath) || key(idTarget(x, deps)) === key(cachePath));
  const cmds = live.commands;
  const any = (fn) => cmds.some((c) => fn(c.argv0 || '', ` ${c.cmd || ''} `));
  const busy = (tool) => `${tool} רץ עכשיו ומשתמש במטמון הזה`;
  switch (idx) {
    case 0: // ~/.npm/_cacache
      return any((a, c) => a === 'npm' || a === 'npx' || (/^node$/.test(a) && (c.includes('/npm-cli.js') || c.includes('/npx-cli.js')))) ? busy('npm') : null;
    case 1: // ~/.cache/uv
      return any((a) => a === 'uv' || a === 'uvx') ? busy('uv') : null;
    case 2: // ~/Library/Caches/pip
      return any((a, c) => a === 'pip' || a === 'pip3' || c.includes(' -m pip ')) ? busy('pip') : null;
    case 3: // ~/Library/Caches/claude-cli-nodejs
      if (live.claudeAlive == null) return 'לא ידוע אם Claude Code רץ';
      return live.claudeAlive ? busy('Claude Code') : null;
    case 4: // ~/.gradle/caches
      return any((a, c) => /gradle/i.test(c)) ? busy('gradle') : null;
    case 5: // ~/Library/Caches/ms-playwright
      return any((a, c) => c.includes('ms-playwright') || /playwright/i.test(c)) ? busy('playwright') : null;
    default:
      return 'לא ברשימה הסגורה של מטמוני החבילות';
  }
}

/**
 * Something alive in the repository of a regenerable folder: a live session
 * cwd or process PWD inside the repo (worktree) root, or a live command line
 * naming a path inside the folder itself. -> Hebrew reason or null. Pure.
 */
function regenBusy(regenReal, root, live) {
  const reason = 'משהו חי עובד בפרויקט הזה עכשיו';
  if (!live || !Array.isArray(live.commands)) return 'רשימת התהליכים לא נקראה: לא ידוע אם משהו רץ בפרויקט';
  const pre = prepLive(live);
  if (root) {
    const kr = key(root);
    for (const k of pre.occ) if (k === kr || k.startsWith(kr + '/')) return reason;
  }
  const exact = key(regenReal);
  const needle = exact + '/';
  if (pre.text.includes(needle) || pre.tokens.has(exact)) return reason;
  return null;
}

/** Normalised occupancy and command text, computed once per live snapshot. */
function prepLive(live) {
  if (live._prep) return live._prep;
  const occ = [...(live.cwds || []), ...(live.pwds || [])].filter(Boolean).map(key);
  const cmds = (live.commands || []).map((c) => (CASE_FOLD ? String(c.cmd || '').toLowerCase() : String(c.cmd || '')));
  const tokens = new Set();
  for (const c of cmds) for (const t of c.split(/\s+/)) if (t.startsWith('/')) tokens.add(t);
  const prep = { occ, cmds, text: cmds.join('\n'), tokens };
  Object.defineProperty(live, '_prep', { value: prep, enumerable: false, configurable: true });
  return prep;
}

const REGEN_WALK_CAP = 50000;

/**
 * Walk a whole tree looking for any entry named `.git`, never following a
 * symlink, stopping at the first hit or after `cap` entries.
 * -> {hasGit, over, entries, ms} or null when the root cannot be read.
 */
function gitWalk(dir, deps = {}, cap = REGEN_WALK_CAP) {
  const f = fsOf(deps);
  const t0 = Date.now();
  let n = 0;
  const stack = [dir];
  try {
    if (!f.lstatSync(dir).isDirectory()) return null;
  } catch (_) {
    return null;
  }
  while (stack.length) {
    const d = stack.pop();
    let ents;
    try {
      ents = f.readdirSync(d, { withFileTypes: true });
    } catch (_) {
      continue;
    }
    for (const e of ents) {
      if (e.name === '.git') return { hasGit: true, over: false, entries: n, ms: Date.now() - t0, at: path.join(d, e.name) };
      if (++n > cap) return { hasGit: false, over: true, entries: n, ms: Date.now() - t0 };
      if (e.isDirectory() && !e.isSymbolicLink()) stack.push(path.join(d, e.name));
    }
  }
  return { hasGit: false, over: false, entries: n, ms: Date.now() - t0 };
}

/** Reason a regen folder fails the nested-.git rule, or null. */
function gitWalkReason(w) {
  if (!w) return 'אי אפשר לקרוא את התיקייה';
  if (w.over) return 'גדולה מדי לבדיקה מלאה';
  if (w.hasGit) return 'יש בתוכה מאגר git (.git): ייתכן שיש בו עבודה';
  return null;
}

async function validateRegen(p, deps = {}, live) {
  const c = checkPath(p, deps);
  if (!c.ok) return c;
  if (!REGEN_NAMES.includes(path.basename(c.real))) return no('שם התיקייה אינו ברשימת התיקיות שנבנות מחדש');
  if (c.isLink) return no('קישור סימבולי, לא תיקייה');
  if (!c.st.isDirectory()) return no('לא תיקייה');
  const g = await gitIgnored(c.real, deps);
  if (!g.ok) return no(g.reason);
  const wr = gitWalkReason(gitWalk(c.real, deps));
  if (wr) return no(wr);
  live = live === undefined ? await liveRefs(deps) : live;
  const busy = regenBusy(c.real, g.repo, live);
  if (busy) return no(busy);
  return ok({ real: c.real, repo: g.repo });
}

/**
 * Walk a scratch folder: newest mtime of the folder and its first two levels,
 * any entry named `.git` at depth 1-3, child names; capped at 2,000 entries
 * (over the cap -> `over: true`, never offered). lstat only, no symlink followed.
 */
function scratchWalk(dir, deps = {}) {
  const f = fsOf(deps);
  let n = 0;
  let over = false;
  let hasGit = false;
  let changedAt = null;
  let children = [];
  const bump = (m) => {
    if (changedAt == null || m > changedAt) changedAt = m;
  };
  try {
    bump(f.lstatSync(dir).mtimeMs);
  } catch (_) {
    return null;
  }
  const walk = (d, depth) => {
    if (over || hasGit) return;
    let ents;
    try {
      ents = f.readdirSync(d, { withFileTypes: true });
    } catch (_) {
      return;
    }
    if (depth === 1) children = ents.map((e) => e.name);
    for (const e of ents) {
      if (++n > SCRATCH_WALK_CAP) {
        over = true;
        return;
      }
      if (e.name === '.git') {
        hasGit = true;
        return;
      }
      const p = path.join(d, e.name);
      if (depth <= 2) {
        try {
          bump(f.lstatSync(p).mtimeMs);
        } catch (_) {
          /* vanished */
        }
      }
      if (depth < 3 && e.isDirectory() && !e.isSymbolicLink()) walk(p, depth + 1);
    }
  };
  walk(dir, 1);
  return { changedAt, hasGit, over, children: children.slice(0, 500), entries: n };
}

/** The scratch rule on walk data and occupancy. -> reason or null. Pure. */
function scratchReason(dirReal, w, live, now) {
  if (!w) return 'אי אפשר לקרוא את התיקייה';
  if (w.over) return 'יותר מ-2,000 פריטים: לא נבדקת, לא מפנים';
  if (w.hasGit) return 'יש בה מאגר git (.git): ייתכן שיש בה עבודה';
  if (w.changedAt == null || now - w.changedAt < SCRATCH_MIN_AGE_MS) return 'השתנתה ב-7 הימים האחרונים';
  if (!live) return 'לא ידוע אילו סשנים חיים';
  if ((w.children || []).some((k) => live.sessionIds.has(k))) return 'שייכת לסשן חי';
  for (const x of [...(live.cwds || []), ...(live.pwds || [])]) if (x && within(x, dirReal)) return 'סשן או תהליך חי עובד בתוכה';
  for (const s of live.mentions || []) if (s.toLowerCase().includes(dirReal.toLowerCase())) return 'תהליך חי מזכיר אותה';
  return null;
}

function validateScratch(p, live, deps = {}) {
  const L = lists(deps);
  const c = checkPath(p, deps);
  if (!c.ok) return c;
  if (c.isLink || !c.st.isDirectory()) return no('לא תיקייה');
  const rootReal = safeReal(L.scratchRoot, deps).real;
  const parent = path.dirname(c.real);
  const isS = key(parent) === key(path.join(rootReal, 's'));
  if (!isS && key(parent) !== key(rootReal)) return no('לא תיקיית scratch');
  if (!isS && path.basename(c.real) === 's') return no('תיקיית האב של כל ה-scratch');
  if (!live) return no('לא ידוע אילו סשנים חיים');
  const r = scratchReason(c.real, scratchWalk(c.real, deps), live, nowOf(deps));
  return r ? no(r) : ok({ real: c.real });
}

/** Live references, read fresh: session ids and cwds of live session files, and ps -E text. */
async function liveRefs(deps = {}) {
  if (deps.liveRefs !== undefined) return deps.liveRefs;
  try {
    const sessions = require('./sessions');
    const [ps, ag] = await Promise.all([machine.readPs(deps), machine.herdr(['agent', 'list'], deps)]);
    if (!ps.envText || !ps.statsText) return null;
    const files = sessions.readSessionFiles(deps, new Set(machine.parsePsStats(ps.statsText).map((p) => p.pid)));
    const mentions = [];
    for (const ln of ps.envText.split('\n')) if (ln.includes('/claude-')) mentions.push(ln);
    const pwds = [];
    for (const p of machine.parsePsEnv(ps.envText)) {
      const v = machine.envOf(p.args, 'PWD');
      if (v) pwds.push(v);
    }
    const agents = ag.ok && ag.result && Array.isArray(ag.result.agents) ? ag.result.agents : [];
    const cwds = files.map((x) => x.cwd).filter(Boolean);
    for (const a of agents) for (const c of [a.cwd, a.foreground_cwd]) if (c) cwds.push(c);
    const stats = machine.parsePsStats(ps.statsText);
    const commands = machine.commandsOf(stats);
    const claudeAlive = files.length > 0 || agents.some((a) => a.agent === 'claude') || stats.some((p) => machine.isClaudeCmd(p.cmd));
    return { sessionIds: new Set(files.map((x) => x.sessionId).filter(Boolean)), cwds, pwds, mentions, commands, claudeAlive };
  } catch (_) {
    return null;
  }
}

function scratchCandidates(deps = {}) {
  const L = lists(deps);
  const f = fsOf(deps);
  const out = [];
  const add = (dir) => {
    let names = [];
    try {
      names = f.readdirSync(dir);
    } catch (_) {
      return;
    }
    for (const n of names) {
      if (dir === L.scratchRoot && n === 's') continue;
      const p = path.join(dir, n);
      try {
        const st = f.lstatSync(p);
        if (st.isDirectory() && !st.isSymbolicLink()) out.push(p);
      } catch (_) {
        /* gone */
      }
    }
  };
  if (isProtected(L.scratchRoot, { deps })) return [];
  add(L.scratchRoot);
  add(path.join(L.scratchRoot, 's'));
  return out;
}

async function scanScratch(deps = {}, live) {
  live = live === undefined ? await liveRefs(deps) : live;
  if (!live) return [];
  return scratchCandidates(deps)
    .map((p) => validateScratch(p, live, deps))
    .filter((v) => v.ok);
}

const WORKTREE_QUIET_MS = 24 * 3600 * 1000;

/** The worktree's admin dir (<repo>/.git/worktrees/<name>) from its `.git` file, or null. */
function worktreeAdmin(real, deps) {
  try {
    const t = fsOf(deps).readFileSync(path.join(real, '.git'), 'utf8');
    const m = t.match(/^gitdir:\s*(.+)\s*$/m);
    return m ? path.resolve(real, m[1].trim()) : null;
  } catch (_) {
    return null;
  }
}

/**
 * A worktree may go to the Trash only when ALL hold: a listed, non-main,
 * unlocked worktree of `repo`; `git status --porcelain` empty (clean, nothing
 * untracked); not protected; no live session cwd and no live process PWD
 * inside it; its directory, its `.git` file and its admin HEAD unmodified for
 * 24 h. -> {ok, reason, real, branch}
 */
async function validateWorktree(wt, repo, deps = {}, live) {
  if (typeof wt !== 'string' || !path.isAbsolute(wt) || typeof repo !== 'string' || !path.isAbsolute(repo)) return no('נתיב לא מוחלט');
  if (isProtected(wt, { deps }) || isProtected(repo, { deps })) return no('מוגן: בתוך neocortex או מכיל אותו');
  const c = checkPath(wt, deps);
  if (!c.ok && c.reason !== 'מכיל מאגר git (.git)') return c;
  const real = c.real || path.join(safeReal(path.dirname(wt), deps).real, path.basename(wt));
  let st;
  try {
    st = fsOf(deps).lstatSync(real);
  } catch (_) {
    return no('הנתיב לא קיים');
  }
  if (st.isSymbolicLink() || !st.isDirectory()) return no('לא תיקייה');
  const list = await git(repo, ['worktree', 'list', '--porcelain'], deps);
  if (!list.ok) return no('git worktree list נכשל');
  const wts = parseWorktrees(list.stdout);
  const idx = wts.findIndex((w) => key(w.path) === key(wt) || key(w.path) === key(real));
  if (idx < 0) return no('git לא מכיר את זה כ-worktree של המאגר');
  if (idx === 0) return no('זה העץ הראשי של המאגר');
  if (wts[idx].locked) return no('ה-worktree נעול');
  const filt = await repoHasFilters(real, deps);
  if (filt !== false) return no('למאגר יש פילטרים משלו; לא נבדק מכאן');
  live = live === undefined ? await liveRefs(deps) : live;
  if (!live) return no('לא ידוע אילו סשנים ותהליכים חיים');
  for (const x of [...(live.cwds || []), ...(live.pwds || [])]) {
    if (x && (within(x, real) || within(x, wt))) return no('סשן או תהליך חי עובד בתוכו');
  }
  const now = nowOf(deps);
  const admin = worktreeAdmin(real, deps);
  const stamps = [real, path.join(real, '.git')];
  if (admin) stamps.push(path.join(admin, 'HEAD'));
  for (const p of stamps) {
    try {
      if (now - fsOf(deps).lstatSync(p).mtimeMs < WORKTREE_QUIET_MS) return no('השתנה ב-24 השעות האחרונות');
    } catch (_) {
      /* a missing stamp is not a change */
    }
  }
  const gs = await git(real, WT_STATUS, deps);
  if (!gs.ok) return no('git status נכשל בתוך ה-worktree');
  if (gs.stdout.trim()) return no('יש בו שינויים או קבצים שלא נשמרו');
  return ok({ real, branch: wts[idx].branch });
}

function parseWorktrees(text) {
  const out = [];
  let cur = null;
  for (const ln of String(text || '').split('\n')) {
    if (ln.startsWith('worktree ')) {
      cur = { path: ln.slice(9), head: null, branch: null, bare: false, detached: false, locked: false, prunable: false };
      out.push(cur);
    } else if (!cur) continue;
    else if (ln.startsWith('HEAD ')) cur.head = ln.slice(5);
    else if (ln.startsWith('branch ')) cur.branch = ln.slice(7).replace(/^refs\/heads\//, '');
    else if (ln === 'bare') cur.bare = true;
    else if (ln === 'detached') cur.detached = true;
    else if (ln.startsWith('locked')) cur.locked = true;
    else if (ln.startsWith('prunable')) cur.prunable = true;
  }
  return out;
}

/** Rule -> validation, async. Each rule kind is one row of SPEC section 6. */
async function validateRule(rule, deps = {}) {
  switch (rule.kind) {
    case 'tmp_glob': {
      const files = scanTmp(deps);
      return files.length ? ok({ files, bytes: files.reduce((a, x) => a + x.bytes, 0), count: files.length }) : no('אין קבצים זמניים ישנים');
    }
    case 'log':
      return validateLog(rule.path, deps);
    case 'lock':
      return validateLock(rule.path, deps);
    case 'cache': {
      const v = validateCache(rule.path, deps);
      if (!v.ok) return v;
      const busy = cacheInUse(rule.path, await liveRefs(deps), deps);
      return busy ? no(busy) : v;
    }
    case 'regen':
      return validateRegen(rule.path, deps);
    case 'scratch_glob': {
      const dirs = await scanScratch(deps);
      return dirs.length ? ok({ dirs, count: dirs.length }) : no('אין תיקיות scratch יתומות');
    }
    case 'worktree':
      return validateWorktree(rule.path, rule.repo, deps);
    default:
      return no('סוג פריט לא מוכר');
  }
}

// --- measuring ---------------------------------------------------------------------

async function measure(rule, v, deps = {}) {
  const disk = require('./disk');
  if (rule.kind === 'tmp_glob') return { bytes: v.bytes, count: v.count };
  if (rule.kind === 'log' || rule.kind === 'lock') return { bytes: v.bytes, count: 1 };
  if (rule.kind === 'scratch_glob') {
    const r = await disk.duMany(v.dirs.map((d) => d.real), deps);
    let sum = 0;
    let known = 0;
    for (const d of v.dirs) if (r[d.real] != null) (sum += r[d.real]), known++;
    return { bytes: known ? sum : null, count: v.dirs.length };
  }
  if (v.isLink) return { bytes: 0, count: 1 };
  const b = await disk.du(v.real || rule.path, deps);
  return { bytes: b, count: 1 };
}

// --- catalog -------------------------------------------------------------------------

const issued = new Map(); // id -> {item, rule, at}
const plans = new Map(); // planId -> {entries, createdAt, used}

function idFor(verb, target) {
  return crypto.createHash('sha1').update(verb + ':' + target).digest('hex').slice(0, 20);
}

const KIND_OF = {
  tmp_glob: 'leftover_tmp',
  log: 'log',
  lock: 'lock',
  cache: 'package_cache',
  regen: 'ignored_dir',
  scratch_glob: 'scratch',
  worktree: 'worktree',
};

function mk(rule, item) {
  const id = idFor(item.verb, rule.target);
  const full = Object.assign(
    { id, kind: KIND_OF[rule.kind] || rule.kind, parent: rule.parent || null, path: null, bytes: null, count: null, preselected: item.group === 'leftover' },
    item
  );
  issued.set(id, { item: full, rule, at: Date.now() });
  return full;
}

/** Real path used for ids of path items: resolved parent + basename. */
function idTarget(p, deps) {
  const parent = safeReal(path.dirname(path.resolve(p)), deps);
  return path.join(parent.real, path.basename(p));
}

/**
 * FreeItems, built only from what the collectors reported and the closed
 * lists. Never throws.
 */
async function limitMap(list, n, fn) {
  const out = new Array(list.length);
  let i = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, list.length) }, async () => {
      while (i < list.length) {
        const k = i++;
        try {
          out[k] = await fn(list[k], k);
        } catch (_) {
          out[k] = null;
        }
      }
    })
  );
  return out;
}

/** Lexical protection check (no fs): inside or an ancestor of a protected path. */
function lexProtected(p, deps = {}) {
  return protectedList(deps).some((pr) => within(p, pr) || within(pr, p));
}

/**
 * Occupancy from what the collectors handed over (no subprocess):
 * live session ids and folders from SessionsData, process PWDs from
 * MachineData.occupiedCwds. null when either is missing: then nothing that
 * depends on occupancy (scratch, worktrees) is offered. deps.liveRefs overrides.
 */
function liveFrom({ sessions, machine: mach, deps = {} }) {
  if (deps.liveRefs !== undefined) return deps.liveRefs;
  if (!sessions || !Array.isArray(sessions.sessions) || !mach || !Array.isArray(mach.occupiedCwds)) return null;
  const ids = new Set();
  const cwds = [];
  for (const s of sessions.sessions) {
    if (s.sessionId) ids.add(s.sessionId);
    if (s.cwd) cwds.push(s.cwd);
  }
  const commands = Array.isArray(mach.commands) ? mach.commands : null;
  const claudeAlive = sessions.sessions.some((s) => s.agent === 'claude') || (commands ? commands.some((c) => machine.isClaudeCmd(c.cmd)) : null);
  return { sessionIds: ids, cwds, pwds: mach.occupiedCwds, mentions: [], commands, claudeAlive };
}

/** Disk items only: verbs delete, truncate, trash. Panes close from the sessions screen; processes are never signalled. */
async function catalog({ disk = null, sessions = null, machine: mach = null, now, deps = {} } = {}) {
  if (now != null && !deps.now) deps = Object.assign({}, deps, { now: () => now });
  const L = lists(deps);
  const f = fsOf(deps);
  const items = [];
  // occupancy and the process list, as handed by the collectors (null -> nothing that depends on them)
  const live = liveFrom({ sessions, machine: mach, deps });
  const now0 = nowOf(deps);
  const safe = async (fn) => {
    try {
      await fn();
    } catch (_) {
      /* one bad source never empties the catalog */
    }
  };

  // leftovers: temp files (one item), oversized logs, stale locks
  await safe(async () => {
    const files = scanTmp(deps);
    if (!files.length) return;
    items.push(
      mk(
        { kind: 'tmp_glob', target: idTarget(L.rateDir, deps) + '/.*.tmp-*' },
        {
          verb: 'delete',
          group: 'leftover',
          label: 'קבצים זמניים שנשארו',
          detail: `${files.length} קבצי .tmp ישנים בתיקיית rate של claude-switch`,
          path: L.rateDir,
          bytes: files.reduce((a, x) => a + x.bytes, 0),
          count: files.length,
          why: 'שאריות של כתיבה אטומית שנקטעה; אף תהליך לא קורא אותם',
          consequence: 'נמחקים לצמיתות. לא אובד שום מידע',
        }
      )
    );
  });
  for (const lg of L.logs) {
    await safe(async () => {
      const v = validateLog(lg, deps);
      if (!v.ok) return;
      items.push(
        mk(
          { kind: 'log', path: lg, target: idTarget(lg, deps) },
          {
            verb: 'truncate',
            group: 'leftover',
            label: `קיצור ${path.basename(lg)}`,
            detail: 'היומן גדול מ-20 MB; נשארים 5 MB האחרונים',
            path: lg,
            bytes: v.bytes,
            count: 1,
            why: 'יומן שגדל בלי גבול',
            consequence: 'השורות הישנות נמחקות; 5 MB האחרונים נשמרים. אם ה-watcher רץ, הוא ימשיך לכתוב לסוף הקובץ המקוצר',
          }
        )
      );
    });
  }
  for (const lk of L.locks) {
    await safe(async () => {
      const v = validateLock(lk, deps);
      if (!v.ok) return;
      items.push(
        mk(
          { kind: 'lock', path: lk, target: idTarget(lk, deps) },
          {
            verb: 'delete',
            group: 'leftover',
            label: `נעילה ישנה ${path.basename(lk)}`,
            detail: `התהליך ${v.pid} שהחזיק אותה כבר לא חי`,
            path: lk,
            bytes: v.bytes,
            count: 1,
            why: 'נעילה של תהליך מת',
            consequence: 'נמחקת; ההפעלה הבאה תיצור חדשה',
          }
        )
      );
    });
  }

  // package caches: the closed list, as disk reported them
  const locs = (disk && disk.locations) || [];
  const sizeOf = (p) => {
    const l = locs.find((x) => x.path && key(x.path) === key(p));
    return l ? l.bytes : null;
  };
  for (const cp of L.caches) {
    await safe(async () => {
      const v = validateCache(cp, deps);
      if (!v.ok || cacheInUse(cp, live, deps)) return;
      items.push(
        mk(
          { kind: 'cache', path: cp, target: idTarget(cp, deps) },
          {
            verb: 'delete',
            group: 'cache',
            label: `מטמון ${cp.replace(L.home, '~')}`,
            detail: 'מטמון הורדות של כלי חבילות',
            path: cp,
            bytes: sizeOf(cp),
            count: 1,
            why: 'הכלי מוריד אותו מחדש בפעם הבאה שצריך',
            consequence: 'נמחק לצמיתות; ההתקנה הבאה תהיה איטית יותר',
          }
        )
      );
    });
  }

  // review: regenerable folders inside projects, scratch, worktrees (the model cache has no button)
  // From here on the catalog only assembles what disk.collect cached (git verdicts, mtimes)
  // and the occupancy it is handed; no subprocess runs. preview/apply re-run the full rule.
  for (const pr of (disk && disk.projects) || []) {
    if (pr.protected || lexProtected(pr.path, deps)) continue;
    for (const rc of pr.reclaimable || []) {
      if (!REGEN_NAMES.includes(path.basename(rc.path)) || lexProtected(rc.path, deps)) continue;
      if (rc.nestedGit !== false || rc.walkOver !== false) continue; // nested .git, too big, or not walked
      if (regenBusy(rc.path, pr.path, live)) continue;
      items.push(
        mk(
          { kind: 'regen', path: rc.path, parent: pr.path, target: idTarget(rc.path, deps) },
          {
            verb: 'trash',
            group: 'review',
            label: `${rc.kind} ב-${pr.name}`,
            detail: rc.path.replace(L.home, '~'),
            path: rc.path,
            bytes: rc.bytes,
            count: 1,
            why: 'git מתעלם ממנה; היא נבנית מחדש מהקוד',
            consequence: 'עוברת לפח; הבנייה או ההתקנה הבאה תיצור אותה מחדש',
          }
        )
      );
    }
  }
  await safe(async () => {
    if (!live || !disk || !disk.scratch) return;
    const dirs = (disk.scratch.candidates || []).filter((c) => !lexProtected(c.path, deps) && !scratchReason(c.path, c, live, now0));
    if (!dirs.length) return;
    let sum = 0;
    let known = 0;
    for (const d of dirs) if (d.bytes != null) (sum += d.bytes), known++;
    items.push(
      mk(
        { kind: 'scratch_glob', target: idTarget(L.scratchRoot, deps) + '/*' },
        {
          verb: 'trash',
          group: 'review',
          label: 'תיקיות scratch של סשנים שנגמרו',
          detail: `${dirs.length} תיקיות תחת ${L.scratchRoot} שאף סשן חי לא משתמש בהן ולא השתנו 7 ימים`,
          path: L.scratchRoot,
          bytes: known ? sum : null,
          count: dirs.length,
          why: 'קבצי עבודה זמניים של סשנים שכבר אינם רצים',
          consequence: 'עוברות לפח. המקום חוזר רק כשמרוקנים את הפח',
        }
      )
    );
  });
  if (live) {
    for (const wt of (disk && disk.worktrees) || []) {
      if (wt.protected || wt.main || wt.clean !== true || wt.locked || wt.filters) continue;
      if (wt.changedAt == null || now0 - wt.changedAt < WORKTREE_QUIET_MS) continue;
      if ([...live.cwds, ...(live.pwds || [])].some((x) => x && within(x, wt.path))) continue;
      if (lexProtected(wt.path, deps) || lexProtected(wt.repo, deps)) continue;
      items.push(
        mk(
          { kind: 'worktree', path: wt.path, repo: wt.repo, parent: wt.repo, target: idTarget(wt.path, deps) },
          {
            verb: 'trash',
            group: 'review',
            label: `worktree ${path.basename(wt.path)}`,
            detail: `${wt.branch || 'detached'} של ${path.basename(wt.repo)}`,
            path: wt.path,
            bytes: wt.bytes,
            count: 1,
            why: 'העץ נקי, לא נעול, אף סשן לא עובד בו ולא השתנה 24 שעות',
            consequence: 'התיקייה עוברת לפח ו-git שוכח אותה (worktree prune). הענף וה-commits נשארים במאגר; התיקייה בפח עד שמרוקנים אותו',
          }
        )
      );
    }
  }
  void f;
  return items;
}

// --- preview / apply ---------------------------------------------------------------

function newPlanId() {
  return crypto.randomBytes(16).toString('hex');
}

/** Re-validate and re-measure the chosen ids; issue a single-use plan. */
async function preview(ids, { deps = {} } = {}) {
  const items = [];
  const refused = [];
  const entries = [];
  for (const id of Array.isArray(ids) ? ids : []) {
    const hit = issued.get(String(id));
    if (!hit) {
      refused.push({ id, reason: 'מזהה שלא הונפק על ידי הקטלוג' });
      continue;
    }
    let v;
    try {
      v = await validateRule(hit.rule, deps);
    } catch (e) {
      v = no('הבדיקה נכשלה: ' + e.message);
    }
    if (!v.ok) {
      refused.push({ id, reason: v.reason });
      continue;
    }
    let m = { bytes: null, count: null };
    try {
      m = await measure(hit.rule, v, deps);
    } catch (_) {
      /* unmeasured */
    }
    const it = Object.assign({}, hit.item, { bytes: m.bytes, count: m.count });
    items.push(it);
    const e = { id: it.id, rule: hit.rule, item: it };
    // bind a glob item to the exact paths validated now
    if (hit.rule.kind === 'tmp_glob') e.paths = v.files.map((x) => x.real);
    if (hit.rule.kind === 'scratch_glob') e.paths = v.dirs.map((x) => x.real);
    entries.push(e);
  }
  let planId = null;
  if (entries.length) {
    planId = newPlanId();
    plans.set(planId, { entries, createdAt: nowOf(deps), used: false });
  }
  return { planId, items, totalBytes: items.reduce((a, x) => a + (x.bytes || 0), 0), refused };
}

// --- actions -----------------------------------------------------------------------

/** Remove one validated root: unlink a link or a file; rm a directory without following links. */
function removeRoot(real, deps = {}) {
  const f = fsOf(deps);
  const st = f.lstatSync(real);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    f.unlinkSync(real);
    return;
  }
  f.rmSync(real, { recursive: true, force: false, maxRetries: 0 });
}

function uniqueTrashName(dir, base, f) {
  let name = base;
  for (let i = 0; i < 1000; i++) {
    try {
      f.lstatSync(path.join(dir, name));
    } catch (_) {
      return path.join(dir, name);
    }
    const ts = new Date().toISOString().replace(/[:.]/g, '-');
    name = `${base} ${ts}${i ? '-' + i : ''}`;
  }
  throw new Error('no free name in the Trash');
}

/** Move one path to the Trash: through the app shell when present, else rename into ~/.Trash. */
async function trashPath(real, deps = {}) {
  const f = fsOf(deps);
  const app = deps.trashApp !== undefined ? deps.trashApp : TRASH_APP;
  if (app) {
    let has = false;
    try {
      f.accessSync(app, fs.constants.X_OK);
      has = true;
    } catch (_) {
      /* no app */
    }
    if (has) {
      const r = await machine.run(app, ['--trash', real], { timeoutMs: 60000, deps });
      try {
        const j = JSON.parse(r.stdout.trim().split('\n').pop());
        if (j && j.ok) return { ok: true, trashedTo: j.trashedTo || null };
        return { ok: false, error: (j && j.error) || 'trash failed' };
      } catch (_) {
        return { ok: false, error: (r.stderr || r.error || 'trash failed').trim().slice(0, 300) };
      }
    }
  }
  const trash = path.join(homeOf(deps), '.Trash');
  try {
    f.mkdirSync(trash, { recursive: true, mode: 0o700 });
    const to = uniqueTrashName(trash, path.basename(real), f);
    f.renameSync(real, to);
    return { ok: true, trashedTo: to };
  } catch (e) {
    return { ok: false, error: e.code === 'EXDEV' ? 'הפח בכרך אחר; לא מעתיק' : String(e.message || e) };
  }
}

/**
 * Keep exactly the last `keep` bytes of a log, in place, on one descriptor:
 * O_RDWR | O_NOFOLLOW (a planted symlink fails), lstat and fstat must agree on
 * a regular file with one link, read the tail, ftruncate to 0, write the tail
 * at offset 0, fsync. No temp file, so a writer holding the file open (O_APPEND,
 * as launchd's StandardOutPath) keeps writing into the same, now short, file.
 * -> bytes freed.
 */
function truncateTail(real, keep = LOG_KEEP_BYTES, deps = {}) {
  const f = fsOf(deps);
  const C = fs.constants;
  const fd = f.openSync(real, C.O_RDWR | C.O_NOFOLLOW);
  try {
    const lst = f.lstatSync(real);
    const fst = f.fstatSync(fd);
    if (!lst.isFile() || !fst.isFile()) throw new Error('not a regular file');
    if (fst.nlink !== 1) throw new Error('file has more than one link');
    if (lst.ino !== fst.ino || lst.dev !== fst.dev) throw new Error('file changed under us');
    const size = fst.size;
    const len = Math.min(keep, size);
    const buf = Buffer.alloc(len);
    let off = 0;
    while (off < len) {
      const n = f.readSync(fd, buf, off, len - off, size - len + off);
      if (n <= 0) break;
      off += n;
    }
    f.ftruncateSync(fd, 0);
    let w = 0;
    while (w < off) w += f.writeSync(fd, buf, w, off - w, w);
    f.fsyncSync(fd);
    return size - off;
  } finally {
    f.closeSync(fd);
  }
}

async function act(entry, deps) {
  const { rule } = entry;
  // The two glob items act only on the exact list preview validated (entry.paths),
  // re-validating each path; nothing outside that list is ever touched.
  const isGlob = rule.kind === 'tmp_glob' || rule.kind === 'scratch_glob';
  const v = isGlob ? ok({}) : await validateRule(rule, deps);
  if (!v.ok) return { ok: false, error: v.reason, bytes: 0, trashed: 0 };
  switch (rule.kind) {
    case 'tmp_glob': {
      let bytes = 0;
      let n = 0;
      const errs = [];
      for (const real of entry.paths || []) {
        const again = validateTmpFile(real, deps);
        if (!again.ok) continue;
        try {
          removeRoot(again.real, deps);
          bytes += again.bytes;
          n++;
        } catch (e) {
          errs.push(e.code || e.message);
        }
      }
      return { ok: errs.length === 0, error: errs.length ? `${errs.length} נכשלו` : null, bytes, trashed: 0, count: n };
    }
    case 'lock':
    case 'cache': {
      const b = v.isLink ? 0 : rule.kind === 'lock' ? v.bytes : entry.item.bytes;
      removeRoot(v.real, deps);
      return { ok: true, error: null, bytes: b || 0, trashed: 0 };
    }
    case 'log': {
      const freed = truncateTail(v.real, LOG_KEEP_BYTES, deps);
      return { ok: true, error: null, bytes: freed, trashed: 0 };
    }
    case 'regen': {
      const r = await trashPath(v.real, deps);
      return r.ok ? { ok: true, error: null, bytes: 0, trashed: entry.item.bytes || 0, trashedTo: r.trashedTo } : { ok: false, error: r.error, bytes: 0, trashed: 0 };
    }
    case 'scratch_glob': {
      let n = 0;
      const errs = [];
      const live = await liveRefs(deps);
      for (const real of entry.paths || []) {
        const again = validateScratch(real, live, deps);
        if (!again.ok) continue;
        const r = await trashPath(again.real, deps);
        if (r.ok) n++;
        else errs.push(r.error);
      }
      return { ok: errs.length === 0, error: errs.length ? errs[0] : null, bytes: 0, trashed: n ? entry.item.bytes || 0 : 0, count: n };
    }
    case 'worktree': {
      // Trash the folder (recoverable), then let git forget it. Never `worktree remove`:
      // that deletes git-ignored files (local outputs, .env) for good.
      const r = await trashPath(v.real, deps);
      if (!r.ok) return { ok: false, error: r.error, bytes: 0, trashed: 0 };
      const pr = await git(rule.repo, ['worktree', 'prune'], deps, 60000);
      return {
        ok: true,
        error: pr.ok ? null : 'הועבר לפח; git worktree prune נכשל: ' + (pr.stderr || pr.error || '').trim().slice(0, 200),
        bytes: 0,
        trashed: entry.item.bytes || 0,
        trashedTo: r.trashedTo,
      };
    }
    default:
      return { ok: false, error: 'סוג פריט לא מוכר', bytes: 0, trashed: 0 };
  }
}

function volumeFree(deps = {}) {
  const f = fsOf(deps);
  try {
    const s = f.statfsSync(deps.volumePath || machine.DATA_VOLUME);
    return s.bavail * s.bsize;
  } catch (_) {
    try {
      const s = f.statfsSync('/');
      return s.bavail * s.bsize;
    } catch (_) {
      return null;
    }
  }
}

/** Execute a plan once, item by item, re-validating each right before acting. */
async function apply(planId, { deps = {} } = {}) {
  const plan = plans.get(String(planId));
  if (!plan) return { results: [], volumeFreedBytes: null, trashedBytes: 0, error: 'תוכנית לא מוכרת' };
  if (plan.used) return { results: [], volumeFreedBytes: null, trashedBytes: 0, error: 'התוכנית כבר בוצעה' };
  plan.used = true;
  if (nowOf(deps) - plan.createdAt > PLAN_TTL_MS) {
    plans.delete(String(planId));
    return { results: [], volumeFreedBytes: null, trashedBytes: 0, error: 'התוכנית פגה (5 דקות); צריך סקירה חדשה' };
  }
  const before = volumeFree(deps);
  const results = [];
  let trashedBytes = 0;
  for (const e of plan.entries) {
    let r;
    try {
      r = await act(e, deps);
    } catch (err) {
      r = { ok: false, error: String(err.code || err.message || err), bytes: 0, trashed: 0 };
    }
    trashedBytes += r.trashed || 0;
    const out = { id: e.id, ok: r.ok, error: r.error, bytes: r.ok ? r.bytes || r.trashed || 0 : 0 };
    if (r.count != null) out.count = r.count;
    if (r.trashedTo) out.trashedTo = r.trashedTo;
    results.push(out);
    machine.appendAction(
      { at: nowOf(deps), verb: e.item.verb, target: e.rule.path || e.rule.target, kind: e.item.kind, bytes: out.bytes, outcome: r.ok ? 'ok' : 'failed', error: r.error || null, planId: String(planId) },
      deps
    );
  }
  const after = volumeFree(deps);
  plans.delete(String(planId));
  return { results, volumeFreedBytes: before != null && after != null ? after - before : null, trashedBytes };
}

module.exports = {
  PROTECTED,
  NEOCORTEX,
  REGEN_NAMES,
  isProtected,
  protectedRelation,
  protectedList,
  catalog,
  preview,
  apply,
  // rules, exported for the collectors and the tests
  lists,
  within,
  safeReal,
  neverReason,
  checkPath,
  validateTmpFile,
  validateLog,
  validateLock,
  validateCache,
  validateRegen,
  validateScratch,
  validateWorktree,
  validateRule,
  gitIgnored,
  git,
  GIT_SAFE,
  parseWorktrees,
  worktreeAdmin,
  cacheInUse,
  regenBusy,
  scratchWalk,
  gitWalk,
  gitWalkReason,
  repoHasFilters,
  WT_STATUS,
  REGEN_WALK_CAP,
  scratchReason,
  liveFrom,
  scanTmp,
  scanScratch,
  scratchCandidates,
  liveRefs,
  idFor,
  idTarget,
  truncateTail,
  trashPath,
  removeRoot,
  TMP_RE,
  PLAN_TTL_MS,
  _resetProtectedCache: () => {
    cfgProt = { at: 0, list: [] };
    realMemo = { key: null, at: 0, out: null };
  },
  _issued: issued,
  _plans: plans,
};
