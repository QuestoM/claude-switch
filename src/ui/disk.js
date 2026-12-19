'use strict';

/**
 * Disk held by AI tooling, the project folders under ~/Code with their git
 * state, regenerable folders git itself ignores, and the worktrees of the
 * repositories found.
 *
 * Sizes come from `du -sk` under `taskpolicy -b`, at most two at a time, 120 s
 * each, cached in ui-cache/du.json with the instant of every measurement.
 * collect() returns at once with cached sizes (bytes null = never measured)
 * and `scanning: true` while a background pass runs; `fresh` waits for it.
 *
 * A protected path (free.isProtected) is never listed, stat'ed, sized or
 * entered by git: it shows as one row with `protected: true`.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const cfg = require('../config');
const machine = require('./machine');
const free = require('./free');

const SIX_HOURS = 6 * 3600 * 1000;
const DU_TIMEOUT_MS = 120000;
const DU_LONG_TIMEOUT_MS = 600000;
const STRUCT_MAX_AGE_MS = 10 * 60 * 1000;
const GIT_PARALLEL = 4;
const RETRY_FAILED_MS = 30 * 60 * 1000;
const DU_PARALLEL = 2;
const WALK_DEPTH = 3;
const WALK_MAX_DIRS = 4000;

function homeOf(deps) {
  return (deps && deps.home) || os.homedir();
}
function fsOf(deps) {
  return (deps && deps.fs) || fs;
}
function nowOf(deps) {
  return machine.nowOf(deps);
}

// --- du, bounded and cached -------------------------------------------------------

let slots = DU_PARALLEL;
const waiters = [];
function acquire() {
  if (slots > 0) {
    slots--;
    return Promise.resolve();
  }
  return new Promise((r) => waiters.push(r));
}
function release() {
  const w = waiters.shift();
  if (w) w();
  else slots++;
}

function parseDu(text) {
  const out = {};
  for (const ln of String(text || '').split('\n')) {
    const m = ln.match(/^(\d+)\t(.+)$/);
    if (m) out[m[2]] = Number(m[1]) * 1024;
  }
  return out;
}

/**
 * Sizes of several paths in one `du -sk` (paths that are protected are
 * skipped). -> {path: bytes|null}; `opts.timedOut` (a Set) collects paths
 * whose call hit the time limit.
 */
async function duMany(paths, deps = {}, opts = {}) {
  const timeoutMs = opts.timeoutMs || DU_TIMEOUT_MS;
  const ok = paths.filter((p) => p && !free.isProtected(p, { deps }));
  const res = {};
  for (const p of paths) res[p] = null;
  for (let i = 0; i < ok.length; i += 40) {
    const chunk = ok.slice(i, i + 40);
    await acquire();
    try {
      const r = await machine.run(machine.bin('taskpolicy', deps), ['-b', machine.bin('du', deps), '-sk', ...chunk], { timeoutMs, deps });
      if (!r.timedOut) Object.assign(res, pick(parseDu(r.stdout), chunk));
      else if (opts.timedOut) for (const p of chunk) opts.timedOut.add(p);
    } finally {
      release();
    }
  }
  return res;
}

function pick(parsed, chunk) {
  const o = {};
  for (const p of chunk) if (parsed[p] != null) o[p] = parsed[p];
  return o;
}

/** Size of one path in bytes, or null. */
async function du(p, deps = {}, opts = {}) {
  const r = await duMany([p], deps, opts);
  return r[p];
}

function cacheFile(deps = {}) {
  return path.join(deps.cacheDir || path.join(cfg.switchHome, 'ui-cache'), 'du.json');
}

function loadCache(deps = {}) {
  try {
    const j = JSON.parse(fsOf(deps).readFileSync(cacheFile(deps), 'utf8'));
    return j && typeof j.entries === 'object' && j.entries ? j : { entries: {} };
  } catch (_) {
    return { entries: {} };
  }
}

function saveCache(c, deps = {}) {
  try {
    const util = require('../util');
    util.writeFileLocked(cacheFile(deps), JSON.stringify(c) + '\n');
  } catch (_) {
    /* a cache that cannot be written is only slower */
  }
}

let pass = null; // the running background measurement, or null

/** Measure `paths` (one per du call, two at a time), folding each into the cache as it lands. */
function startPass(paths, deps = {}) {
  if (pass) return pass;
  const list = [...new Set(paths)];
  pass = (async () => {
    let i = 0;
    const worker = async () => {
      while (i < list.length) {
        const p = list[i++];
        const before = loadCache(deps).entries[p];
        // a path that hit the default limit once gets the long one on its retry
        const timeoutMs = before && before.timedOut ? deps.duLongTimeoutMs || DU_LONG_TIMEOUT_MS : deps.duTimeoutMs || DU_TIMEOUT_MS;
        const timedOut = new Set();
        const b = await du(p, deps, { timeoutMs, timedOut });
        const c = loadCache(deps);
        const prev = c.entries[p];
        c.entries[p] =
          b != null
            ? { bytes: b, measuredAt: nowOf(deps), error: null }
            : // a failed measurement keeps the last good size and its instant
              {
                bytes: prev ? prev.bytes : null,
                measuredAt: prev ? prev.measuredAt : null,
                error: timedOut.has(p) ? `du timed out after ${timeoutMs / 1000} s` : 'du failed',
                failedAt: nowOf(deps),
                timedOut: timedOut.has(p) || !!(prev && prev.timedOut),
              };
        saveCache(c, deps);
      }
    };
    await Promise.all(Array.from({ length: DU_PARALLEL }, worker));
  })()
    .catch(() => {})
    .finally(() => {
      pass = null;
    });
  return pass;
}

// --- AI locations -----------------------------------------------------------------

function locationDefs(deps = {}) {
  const home = homeOf(deps);
  const L = free.lists(deps);
  const h = (...p) => path.join(home, ...p);
  const out = [
    { id: 'claude_transcripts', label: 'תמלילי Claude Code (משותף)', path: h('.claude', 'projects'), what: 'שיחות הסשנים: העותק היחיד', tier: 'work' },
  ];
  for (const d of L.configDirs.slice(1)) {
    const e = path.basename(d);
    out.push({ id: `env_transcripts_${e}`, label: `תמלילי Claude Code (${e})`, path: path.join(d, 'projects'), what: 'שיחות הסשנים של הסביבה: העותק היחיד', tier: 'work' });
  }
  out.push(
    { id: 'claude_history', label: 'היסטוריית פקודות Claude', path: h('.claude', 'history.jsonl'), what: 'כל ההנחיות שנכתבו', tier: 'work' },
    { id: 'claude_file_history', label: 'גיבויי קבצים של Claude Code', path: h('.claude', 'file-history'), what: 'עותקי קבצים לפני עריכה (חזרה אחורה)', tier: 'review' },
    { id: 'codex_sessions', label: 'שיחות Codex', path: h('.codex', 'sessions'), what: 'שיחות Codex: העותק היחיד', tier: 'work' },
    { id: 'huggingface', label: 'מטמון מודלים huggingface', path: L.huggingface, what: 'מודלים שהורדו. ייתכן ששרשרת האימון של NeoCortex משתמשת בהם, ולכן לא מפנים מכאן', tier: 'review' },
    { id: 'uv_cache', label: 'מטמון uv', path: h('.cache', 'uv'), what: 'חבילות Python שהורדו', tier: 'cache', verb: 'delete' },
    { id: 'npm_cache', label: 'מטמון npm', path: h('.npm', '_cacache'), what: 'חבילות npm שהורדו', tier: 'cache', verb: 'delete' },
    { id: 'pip_cache', label: 'מטמון pip', path: h('Library', 'Caches', 'pip'), what: 'חבילות pip שהורדו', tier: 'cache', verb: 'delete' },
    { id: 'claude_cli_cache', label: 'מטמון Claude CLI', path: h('Library', 'Caches', 'claude-cli-nodejs'), what: 'מטמון של Claude Code', tier: 'cache', verb: 'delete' },
    { id: 'gradle_cache', label: 'מטמון Gradle', path: h('.gradle', 'caches'), what: 'תלויות Gradle שהורדו', tier: 'cache', verb: 'delete' },
    { id: 'playwright_cache', label: 'דפדפני Playwright', path: h('Library', 'Caches', 'ms-playwright'), what: 'דפדפנים ש-Playwright הוריד', tier: 'cache', verb: 'delete' },
    { id: 'claude_scratch', label: 'scratch של סשנים', path: L.scratchRoot, what: 'קבצים זמניים של סשנים; היתומים מופיעים בפינוי', tier: 'review' },
    { id: 'cofounder_worktrees', label: 'worktrees של COFOUNDER', path: h('Code', '.cofounder-worktrees'), what: 'עצי עבודה; כל אחד מופיע בנפרד', tier: 'work' },
    { id: 'cofounder_state', label: 'COFOUNDER state', path: '/Users/home/Code/COFOUNDER/state', what: 'מצב המערכת: העותק היחיד', tier: 'work' },
    { id: 'cofounder_records', label: 'COFOUNDER records', path: '/Users/home/Code/COFOUNDER/records', what: 'רשומות: העותק היחיד', tier: 'work' },
    { id: 'android', label: 'Android SDK ואמולטורים', path: h('.android'), what: 'תמונות אמולטור והגדרות; לא ברשימה הסגורה', tier: 'review' },
    { id: 'claude_desktop', label: 'נתוני אפליקציית Claude', path: h('Library', 'Application Support', 'Claude'), what: 'נתוני האפליקציה, כולל Claude Code מובנה', tier: 'review' },
    { id: 'grok', label: 'Grok', path: h('.grok'), what: 'נתוני Grok CLI', tier: 'review' },
    { id: 'claude_switch', label: 'claude-switch', path: cfg.switchHome, what: 'כספת, יומנים ושאריות; השאריות מופיעות בפינוי', tier: 'work' }
  );
  for (const p of free.protectedList(deps)) {
    out.push({ id: `protected_${path.basename(p)}`, label: `${path.basename(p)} - מוגן, לא נסרק`, path: p, what: 'מוגן: לא נסרק ולא נמדד', tier: 'protected' });
  }
  return out;
}

function dirMtime(p, deps) {
  try {
    return fsOf(deps).lstatSync(p).mtimeMs;
  } catch (_) {
    return null;
  }
}

function exists(p, deps) {
  try {
    fsOf(deps).lstatSync(p);
    return true;
  } catch (_) {
    return false;
  }
}

// --- projects ------------------------------------------------------------------------

function gitDirOf(dir, deps) {
  try {
    fsOf(deps).lstatSync(path.join(dir, '.git'));
    return true;
  } catch (_) {
    return false;
  }
}

/** Project roots one or two levels below ~/Code (dot entries skipped). */
function findProjects(deps = {}) {
  const f = fsOf(deps);
  const root = deps.codeRoot || path.join(homeOf(deps), 'Code');
  const out = [];
  const seen = new Set();
  const consider = (p, depth) => {
    if (seen.has(p)) return;
    const rel = free.protectedRelation(p, { deps });
    if (rel === 'inside') {
      seen.add(p);
      out.push({ path: p, protected: true });
      return;
    }
    let st;
    try {
      st = f.lstatSync(p);
    } catch (_) {
      return;
    }
    if (!st.isDirectory() || st.isSymbolicLink()) return;
    if (gitDirOf(p, deps)) {
      seen.add(p);
      // a repository that contains a protected tree cannot be sized or scanned safely
      out.push({ path: p, protected: rel === 'ancestor' });
      return;
    }
    if (depth >= 2) return;
    let names = [];
    try {
      names = f.readdirSync(p);
    } catch (_) {
      return;
    }
    for (const n of names.sort()) if (!n.startsWith('.')) consider(path.join(p, n), depth + 1);
  };
  let top = [];
  try {
    top = f.readdirSync(root);
  } catch (_) {
    return out;
  }
  for (const n of top.sort()) if (!n.startsWith('.')) consider(path.join(root, n), 1);
  return out;
}

/** Candidate regenerable folders (by name) inside a project, bounded walk, no symlinks. */
function regenCandidates(root, deps = {}) {
  const f = fsOf(deps);
  const out = [];
  let visited = 0;
  const walk = (dir, depth) => {
    if (visited++ > WALK_MAX_DIRS) return;
    let ents = [];
    try {
      ents = f.readdirSync(dir, { withFileTypes: true });
    } catch (_) {
      return;
    }
    for (const e of ents) {
      if (!e.isDirectory() || e.isSymbolicLink()) continue;
      if (e.name === '.git') continue;
      const p = path.join(dir, e.name);
      if (free.REGEN_NAMES.includes(e.name)) {
        out.push(p);
        continue;
      }
      if (depth < WALK_DEPTH && !e.name.startsWith('.')) {
        if (free.isProtected(p, { deps })) continue;
        walk(p, depth + 1);
      }
    }
  };
  walk(root, 1);
  return out;
}

async function limitMap(items, n, fn) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, items.length) }, async () => {
      while (i < items.length) {
        const k = i++;
        try {
          out[k] = await fn(items[k], k);
        } catch (_) {
          out[k] = null;
        }
      }
    })
  );
  return out;
}

async function projectGit(dir, deps) {
  const g = (args, t) => free.git(dir, args, deps, t);
  // a repository whose own config names filters is never asked for `status` (it would run them)
  const filters = await free.repoHasFilters(dir, deps);
  const noStatus = Promise.resolve({ ok: false, code: null, stdout: '', stderr: '', error: 'repo filters' });
  const [br, st, up, rem, lg, wt] = await Promise.all([
    g(['rev-parse', '--abbrev-ref', 'HEAD']),
    filters === false ? g(['status', '--porcelain'], 30000) : noStatus,
    g(['rev-list', '--count', '@{u}..HEAD']),
    g(['remote']),
    g(['log', '-1', '--format=%ct']),
    g(['worktree', 'list', '--porcelain']),
  ]);
  const gitState = br.ok
    ? {
        branch: br.stdout.trim() || null,
        dirty: st.ok ? st.stdout.split('\n').filter((x) => x.trim()).length : null,
        unpushed: up.ok ? Number(up.stdout.trim()) || 0 : null,
        hasRemote: rem.ok ? rem.stdout.trim().length > 0 : null,
      }
    : null;
  const last = lg.ok && /^\d+$/.test(lg.stdout.trim()) ? Number(lg.stdout.trim()) * 1000 : null;
  if (gitState && filters !== false) gitState.filters = filters === true ? true : null;
  return { git: gitState, lastCommitAt: last, worktrees: wt.ok ? free.parseWorktrees(wt.stdout) : [], filters };
}

/** Regenerable candidates that git confirms it ignores. */
async function ignoredOf(dir, cands, deps) {
  if (!cands.length) return [];
  const rel = cands.map((c) => path.relative(dir, c));
  const r = await free.git(dir, ['check-ignore', '--', ...rel], deps);
  if (r.code !== 0 && r.code !== 1) return [];
  const ign = new Set(r.stdout.split('\n').map((x) => x.trim()).filter(Boolean));
  return cands.filter((c, i) => ign.has(rel[i]));
}

/** Newest mtime of a worktree's folder, its `.git` file and its HEAD in the admin dir (lstat only). */
function worktreeChangedAt(wt, deps = {}) {
  const f = fsOf(deps);
  const stamps = [wt, path.join(wt, '.git')];
  const admin = free.worktreeAdmin(wt, deps);
  if (admin) stamps.push(path.join(admin, 'HEAD'));
  let newest = null;
  for (const p of stamps) {
    try {
      const m = f.lstatSync(p).mtimeMs;
      if (newest == null || m > newest) newest = m;
    } catch (_) {
      /* a missing stamp is not a change */
    }
  }
  return newest;
}

/** Scratch candidates with the walk data of free.scratchWalk (two levels of mtimes, .git at depth 1-3, cap). */
function readScratch(deps = {}) {
  const out = [];
  let cands = [];
  try {
    cands = free.scratchCandidates(deps);
  } catch (_) {
    return out;
  }
  for (const p of cands) {
    const w = free.scratchWalk(p, deps);
    if (w) out.push({ path: p, changedAt: w.changedAt, children: w.children, hasGit: w.hasGit, over: w.over });
  }
  return out;
}

// --- structure (git state), cached ------------------------------------------------------

function structFile(deps = {}) {
  return path.join(deps.cacheDir || path.join(cfg.switchHome, 'ui-cache'), 'disk-structure.json');
}

function loadStruct(deps = {}) {
  try {
    const j = JSON.parse(fsOf(deps).readFileSync(structFile(deps), 'utf8'));
    return j && Array.isArray(j.projects) && Array.isArray(j.worktrees) ? j : null;
  } catch (_) {
    return null;
  }
}

function saveStruct(st, deps = {}) {
  try {
    require('../util').writeFileLocked(structFile(deps), JSON.stringify(st) + '\n');
  } catch (_) {
    /* only slower */
  }
}

/**
 * Read the git structure: projects with their git state and git-ignored
 * regenerable folders, and every non-main worktree with clean/locked. Git runs
 * read-only with hooks, fsmonitor, pager and optional locks off.
 */
async function readStructure(deps = {}) {
  const t0 = nowOf(deps);
  const found = findProjects(deps);
  const gits = await limitMap(found, GIT_PARALLEL, async (pr) => {
    if (pr.protected) return null;
    const pg = await projectGit(pr.path, deps);
    const ign = await ignoredOf(pr.path, regenCandidates(pr.path, deps), deps);
    // the nested-.git rule, recorded here so the catalog stays cheap (enforced again at preview/apply)
    const walks = {};
    for (const p of ign) {
      const w = free.gitWalk(p, deps);
      walks[p] = w ? { hasGit: w.hasGit, over: w.over, entries: w.entries, ms: w.ms } : null;
      await new Promise((r) => setImmediate(r)); // let the server breathe between walks
    }
    return { pg, ign, walks };
  });
  const projects = [];
  const repoWts = [];
  found.forEach((pr, i) => {
    if (pr.protected) {
      projects.push({ path: pr.path, protected: true });
      return;
    }
    const g = gits[i] || { pg: { git: null, lastCommitAt: null, worktrees: [], filters: null }, ign: [], walks: {} };
    projects.push({ path: pr.path, protected: false, git: g.pg.git, lastCommitAt: g.pg.lastCommitAt, reclaimable: g.ign, walks: g.walks, filters: g.pg.filters });
    for (const w of g.pg.worktrees.slice(1)) repoWts.push({ repo: pr.path, w, filters: g.pg.filters });
  });
  const seen = new Set();
  const list = repoWts.filter(({ w }) => (seen.has(w.path) ? false : seen.add(w.path)));
  const worktrees = await limitMap(list, GIT_PARALLEL, async ({ repo, w, filters }) => {
    if (free.isProtected(w.path, { deps })) return { path: w.path, repo, branch: w.branch, clean: null, locked: !!w.locked, prunable: !!w.prunable, protected: true };
    let clean = null;
    if (exists(w.path, deps) && filters === false) {
      const st = await free.git(w.path, free.WT_STATUS, deps, 30000);
      clean = st.ok ? st.stdout.trim() === '' : null;
    }
    return { path: w.path, repo, branch: w.branch, clean, locked: !!w.locked, prunable: !!w.prunable, protected: false, main: false, changedAt: worktreeChangedAt(w.path, deps), filters: filters !== false };
  });
  // regen walk statistics (for the operator: how heavy the nested-.git rule is)
  const stats = { folders: 0, totalMs: 0, worstMs: 0, worstPath: null, worstEntries: 0, over: 0, hasGit: 0 };
  for (const g of gits) {
    for (const [p, w] of Object.entries((g && g.walks) || {})) {
      if (!w) continue;
      stats.folders++;
      stats.totalMs += w.ms;
      if (w.over) stats.over++;
      if (w.hasGit) stats.hasGit++;
      if (w.ms > stats.worstMs) Object.assign(stats, { worstMs: w.ms, worstPath: p, worstEntries: w.entries });
    }
  }
  return { readAt: t0, tookMs: nowOf(deps) - t0, projects, worktrees: worktrees.filter(Boolean), scratch: readScratch(deps), regenWalk: stats };
}

let structPass = null;

function startStructPass(deps = {}) {
  if (structPass) return structPass;
  structPass = (async () => {
    const st = await readStructure(deps);
    saveStruct(st, deps);
    // sizes for whatever the new structure names
    const c = loadCache(deps);
    const want = sizePaths(st, deps).filter((p) => needsSize(c.entries[p], nowOf(deps), false));
    if (want.length) startPass(want, deps);
    return st;
  })()
    .catch(() => null)
    .finally(() => {
      structPass = null;
    });
  return structPass;
}

function needsSize(e, t, fresh) {
  if (e && e.failedAt && t - e.failedAt < RETRY_FAILED_MS && !fresh) return false;
  return fresh || !e || e.measuredAt == null || t - e.measuredAt > SIX_HOURS;
}

/** Every path the screen sizes, from the locations, the structure and the scratch root. */
function sizePaths(st, deps = {}) {
  const out = [];
  for (const d of locationDefs(deps)) {
    if (d.tier === 'protected' || free.isProtected(d.path, { deps }) || !exists(d.path, deps)) continue;
    try {
      if (fsOf(deps).lstatSync(d.path).isSymbolicLink()) continue;
    } catch (_) {
      continue;
    }
    out.push(d.path);
  }
  for (const pr of (st && st.projects) || []) {
    if (pr.protected) continue;
    out.push(pr.path, ...(pr.reclaimable || []));
  }
  for (const w of (st && st.worktrees) || []) if (!w.protected && exists(w.path, deps)) out.push(w.path);
  try {
    out.push(...free.scratchCandidates(deps));
  } catch (_) {
    /* none */
  }
  return out;
}

function waitForScan() {
  return Promise.all([structPass || Promise.resolve(), pass || Promise.resolve()]).then(() => (pass ? pass : null));
}

// --- collect ---------------------------------------------------------------------------

/**
 * -> DiskData (never throws). Without `fresh` it answers from the structure
 * and size caches at once, and starts one background structure pass when the
 * structure is older than 10 minutes or missing. `fresh` waits for a new
 * structure pass (not for sizes).
 */
async function collect({ now, fresh = false, deps = {} } = {}) {
  if (now != null && !deps.now) deps = Object.assign({}, deps, { now: () => now });
  const t = nowOf(deps);
  const errors = [];
  let st = loadStruct(deps);
  if (fresh) {
    if (structPass) await structPass;
    st = (await startStructPass(deps)) || loadStruct(deps);
  } else if (!st || t - st.readAt > STRUCT_MAX_AGE_MS) {
    startStructPass(deps);
  }
  const cache = loadCache(deps);
  const size = (p) => {
    const e = cache.entries[p];
    return e ? { bytes: e.bytes, measuredAt: e.measuredAt } : { bytes: null, measuredAt: null };
  };

  // locations (cheap: lstat only)
  const locations = [];
  for (const d of locationDefs(deps)) {
    if (d.tier === 'protected' || free.isProtected(d.path, { deps })) {
      locations.push({ id: d.id, label: d.label, path: d.path, bytes: null, measuredAt: null, what: d.what, tier: 'protected', freeId: null, protected: true });
      continue;
    }
    if (!exists(d.path, deps)) continue;
    let linkTo = null;
    try {
      if (fsOf(deps).lstatSync(d.path).isSymbolicLink()) linkTo = fsOf(deps).readlinkSync(d.path);
    } catch (_) {
      /* not a link */
    }
    if (linkTo) {
      // e.g. an env's projects -> ~/.claude/projects: sized once, at its target
      locations.push({ id: d.id, label: d.label, path: d.path, bytes: null, measuredAt: null, what: `${d.what} (קישור אל ${linkTo})`, tier: d.tier, freeId: null, linkTo });
      continue;
    }
    const s = size(d.path);
    const freeId = d.verb ? free.idFor(d.verb, free.idTarget(d.path, deps)) : null;
    locations.push({ id: d.id, label: d.label, path: d.path, bytes: s.bytes, measuredAt: s.measuredAt, what: d.what, tier: d.tier, freeId });
  }

  // projects and worktrees from the structure cache
  const sessList = (deps.sessions && deps.sessions.sessions) || [];
  const projects = [];
  for (const pr of (st && st.projects) || []) {
    const name = path.basename(pr.path);
    if (pr.protected) {
      projects.push({ path: pr.path, name, bytes: null, measuredAt: null, lastChangeAt: null, git: null, sessionIds: [], reclaimable: [], protected: true, label: 'מוגן - לא נסרק' });
      continue;
    }
    const s = size(pr.path);
    projects.push({
      path: pr.path,
      name,
      bytes: s.bytes,
      measuredAt: s.measuredAt,
      lastChangeAt: Math.max(pr.lastCommitAt || 0, dirMtime(pr.path, deps) || 0) || null,
      git: pr.git || null,
      sessionIds: sessList.filter((x) => x.cwd && free.within(x.cwd, pr.path)).map((x) => x.id),
      reclaimable: (pr.reclaimable || []).map((p) => {
        const rs = size(p);
        const w = (pr.walks || {})[p];
        return {
          freeId: free.idFor('trash', free.idTarget(p, deps)),
          path: p,
          bytes: rs.bytes,
          kind: path.basename(p),
          measuredAt: rs.measuredAt,
          // nested-.git walk of the structure pass; null = not walked (not offered)
          nestedGit: w ? w.hasGit : null,
          walkOver: w ? w.over : null,
        };
      }),
      protected: false,
    });
  }
  const worktrees = ((st && st.worktrees) || []).map((w) => {
    const s = w.protected ? { bytes: null, measuredAt: null } : size(w.path);
    return {
      path: w.path,
      repo: w.repo,
      branch: w.branch,
      bytes: s.bytes,
      measuredAt: s.measuredAt,
      clean: w.clean,
      // a hint only: the catalog runs the full worktree rule before offering it
      freeId: !w.protected && w.clean === true && !w.locked ? free.idFor('trash', free.idTarget(w.path, deps)) : null,
      protected: !!w.protected,
      locked: w.locked || undefined,
      prunable: w.prunable || undefined,
      main: false,
      changedAt: w.changedAt == null ? null : w.changedAt,
      filters: w.filters || undefined,
    };
  });

  // scratch candidates from the structure pass (offered by free.catalog only when orphaned)
  const scratch = { root: free.lists(deps).scratchRoot, candidates: [] };
  for (const c of (st && st.scratch) || []) {
    const s = size(c.path);
    scratch.candidates.push({ path: c.path, bytes: s.bytes, measuredAt: s.measuredAt, changedAt: c.changedAt, children: c.children, hasGit: !!c.hasGit, over: !!c.over });
  }

  // sizes: one background pass for whatever is missing or older than 6 h
  if (st && !pass) {
    const want = sizePaths(st, deps).filter((p) => needsSize(cache.entries[p], t, false));
    if (want.length) startPass(want, deps);
  }
  if (!st) errors.push('structure: not read yet, a pass is running');
  return {
    scanning: !!(pass || structPass),
    structureAt: st ? st.readAt : null,
    regenWalk: st ? st.regenWalk || null : null,
    locations,
    projects,
    worktrees,
    scratch,
    error: errors.length ? errors.join('; ') : null,
  };
}

module.exports = {
  collect,
  du,
  duMany,
  waitForScan,
  // pure / helpers for tests
  parseDu,
  findProjects,
  regenCandidates,
  ignoredOf,
  locationDefs,
  loadCache,
  cacheFile,
  structFile,
  readStructure,
  DU_TIMEOUT_MS,
  DU_LONG_TIMEOUT_MS,
};
