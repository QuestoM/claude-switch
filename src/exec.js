'use strict';

/**
 * `claude-switch exec -- <claude args>`: start the real claude binary in the
 * home the route chose (SPEC 12.2, contract section 5). What the shell's
 * `claude` function calls.
 *
 * It never swaps a login and never relaunches: it picks a config dir, sets the
 * environment and hands the terminal to claude. Node has no exec(2), so the
 * parent stays as a thin waiter: stdio is inherited (claude owns the TTY),
 * terminal-generated signals (SIGINT, SIGQUIT, SIGTSTP, SIGWINCH) already
 * reach claude through the foreground process group and are NOT forwarded
 * (a forwarded second SIGINT would read as a double Ctrl-C), signals sent to
 * this pid alone (SIGTERM, SIGHUP, SIGUSR1, SIGUSR2) are forwarded, and the
 * parent exits with the child's code, or re-raises the child's signal.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const homes = require('./homes');

const BIN_CANDIDATES = ['/opt/homebrew/bin/claude', '/usr/local/bin/claude'];
const RESUME_FLAGS = ['--resume', '-r', '--continue', '-c'];
const PRINT_FLAGS = ['-p', '--print'];
const SWITCH_FLAG = '--allow-account-switch';
const FORK_FLAG = '--fork-session';
const REPO_ROOT = path.resolve(__dirname, '..');

function defaultResolve() {
  try {
    const m = require('./policy-tick');
    return m && typeof m.resolve === 'function' ? m.resolve : null;
  } catch (_) {
    return null;
  }
}

function isExecutableFile(p) {
  try {
    const st = fs.statSync(p);
    if (!st.isFile()) return false;
    fs.accessSync(p, fs.constants.X_OK);
    return true;
  } catch (_) {
    return false;
  }
}

/** True for anything that is this tool rather than Claude Code. */
function isWrapper(p) {
  let real = p;
  try {
    real = fs.realpathSync(p);
  } catch (_) {}
  if (real === path.join(REPO_ROOT, 'bin', 'claude-switch.js') || real.startsWith(REPO_ROOT + path.sep)) return true;
  if (/claude-switch/.test(path.basename(real))) return true;
  // A small shell script named claude that hands over to claude-switch.
  try {
    const st = fs.statSync(real);
    if (st.size < 64 * 1024) {
      const head = fs.readFileSync(real, 'utf8');
      if (head.startsWith('#!') && /claude-switch/.test(head)) return true;
    }
  } catch (_) {}
  return false;
}

/** The real claude binary: first existing candidate, then PATH (files only: shell functions are not on PATH). */
function findBinary({ candidates = BIN_CANDIDATES, pathEnv = process.env.PATH || '', isExec = isExecutableFile } = {}) {
  for (const c of candidates) if (isExec(c) && !isWrapper(c)) return c;
  for (const dir of String(pathEnv).split(path.delimiter)) {
    if (!dir) continue;
    const p = path.join(dir, 'claude');
    if (isExec(p) && !isWrapper(p)) return p;
  }
  return null;
}

function settingsModel(file) {
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    return j && typeof j.model === 'string' ? j.model : null;
  } catch (_) {
    return null;
  }
}

/** "fable" when this run needs Fable, else "any". */
function needOf(argv, { deps = {} } = {}) {
  const env = deps.env || process.env;
  const forced = String(env.CLAUDE_SWITCH_NEED || '').trim().toLowerCase();
  if (forced === 'fable' || forced === 'any') return forced;
  const args = argv || [];
  let model = null;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--') break;
    if (a === '--model' && i + 1 < args.length) model = String(args[i + 1]);
    else if (typeof a === 'string' && a.startsWith('--model=')) model = a.slice('--model='.length);
  }
  if (model != null) return /fable/i.test(model) ? 'fable' : 'any';
  if (env.ANTHROPIC_MODEL && /fable/i.test(env.ANTHROPIC_MODEL)) return 'fable';
  if (env.ANTHROPIC_MODEL) return 'any';
  const file = deps.settingsFile || path.join(deps.homeDir || os.homedir(), '.claude', 'settings.json');
  const m = settingsModel(file);
  return m && /fable/i.test(m) ? 'fable' : 'any';
}

function isResume(args) {
  for (const a of args) {
    if (a === '--') break;
    if (RESUME_FLAGS.includes(a) || a.startsWith('--resume=')) return true;
  }
  return false;
}

function isPrint(args) {
  for (const a of args) {
    if (a === '--') break;
    if (PRINT_FLAGS.includes(a)) return true;
  }
  return false;
}

/**
 * claude args with --allow-account-switch added once for a headless resume
 * (-p/--print with a resume flag; the CLI documents the flag as --print only),
 * never beside --fork-session. An interactive resume gets nothing: the CLI
 * shows its own chooser, which is the owner's click (SPEC 12.5).
 */
function withSwitchFlag(argv) {
  const args = (argv || []).map(String);
  if (!isResume(args) || !isPrint(args)) return args;
  if (args.includes(SWITCH_FLAG) || args.includes(FORK_FLAG)) return args;
  return [SWITCH_FLAG, ...args];
}

/** Is a home dir usable: present, and its links to the shared setup intact? */
function homeProblem(dir, homeDir) {
  try {
    if (!fs.statSync(dir).isDirectory()) return 'not a directory';
  } catch (_) {
    return 'missing';
  }
  const shared = path.join(homeDir, '.claude');
  for (const n of ['settings.json', 'projects']) {
    if (fs.existsSync(path.join(shared, n)) && !fs.existsSync(path.join(dir, n))) return `${n} is not linked`;
  }
  return null;
}

function finish({ r, argv, env0, need, deps, fallbackWhy }) {
  const homeDir = deps.homeDir || os.homedir();
  const env = Object.assign({}, env0);
  env.CLAUDE_SWITCH_ACTIVE = '1';
  let home = 'shared';
  let email = null;
  let rule = null;
  let why = null;
  let logLine = null;
  if (r && r.home != null && r.home !== 'shared') {
    let dir = null;
    try {
      dir = typeof r.home === 'string' ? homes.dirOf(r.home, { deps: { homeDir } }) : null;
    } catch (_) {
      dir = null;
    }
    const problem = dir ? homeProblem(dir, homeDir) : null;
    if (!dir) {
      // A name homes.js would refuse is never entered (no path built from it).
      logLine = `exec: route names an invalid home ${JSON.stringify(r.home)}; refused, starting on the shared dir`;
      why = `claude-switch: המסלול מציין בית בשם לא תקין ${JSON.stringify(r.home)}; לא נכנסים אליו, מתחיל על התיקייה המשותפת`;
    } else if (problem) {
      logLine = `exec: route home "${r.home}" unusable (${problem}); starting on the shared dir`;
      why = `claude-switch: הבית ${r.home} לא שמיש (${problem}); מתחיל על התיקייה המשותפת`;
    } else {
      home = r.home;
      email = r.email || null;
      rule = r.rule || r.why || r.source || null;
      env.CLAUDE_CONFIG_DIR = dir;
    }
  } else if (r) {
    email = r.email || null;
    rule = r.rule || r.why || r.source || null;
  }
  if (home === 'shared') delete env.CLAUDE_CONFIG_DIR; // absent or empty: an empty value must not reach claude
  env.CLAUDE_SWITCH_HOME = home;
  if (!why) {
    const ruleTxt = fallbackWhy || rule || 'לא ידוע';
    why = `claude-switch: חשבון ${email || 'לא ידוע'} (${home}), כלל ${ruleTxt}`;
  }
  return { bin: deps.bin !== undefined ? deps.bin : findBinary(deps.findBinary || {}), args: withSwitchFlag(argv), env, home, need, why, log: logLine };
}

/**
 * -> { bin, args, env, home, need, why, log }. Pure given deps (deps.env,
 * deps.resolve, deps.homeDir, deps.bin). Returns a Promise only when the
 * injected resolve does.
 */
function plan(argv, { now = Date.now(), deps = {}, need } = {}) {
  const env0 = deps.env || process.env;
  const n = need === 'fable' || need === 'any' ? need : needOf(argv, { deps });
  // An inherited CLAUDE_CONFIG_DIR is a deliberate choice (COFOUNDER's env
  // panes, a home pinned by hand): it wins, exactly as written; no route.
  if (typeof env0.CLAUDE_CONFIG_DIR === 'string' && env0.CLAUDE_CONFIG_DIR !== '') {
    const homeDir = deps.homeDir || os.homedir();
    const given = env0.CLAUDE_CONFIG_DIR;
    const home = path.resolve(given) === path.join(homeDir, '.claude') ? 'shared' : path.basename(path.resolve(given)) || 'shared';
    const env = Object.assign({}, env0, { CLAUDE_SWITCH_ACTIVE: '1', CLAUDE_SWITCH_HOME: home });
    return {
      bin: deps.bin !== undefined ? deps.bin : findBinary(deps.findBinary || {}),
      args: withSwitchFlag(argv),
      env,
      home,
      need: n,
      why: `claude-switch: CLAUDE_CONFIG_DIR=${given} נקבע בסביבה ונשמר (${home}); המסלול לא נבדק`,
      log: null,
    };
  }
  const resolve = deps.resolve !== undefined ? deps.resolve : defaultResolve();
  if (typeof resolve !== 'function') {
    return finish({ r: null, argv, env0, need: n, deps, fallbackWhy: 'אין מדיניות (policy-tick חסר): התיקייה המשותפת' });
  }
  let r;
  try {
    r = resolve(n, { now, deps: deps.resolveDeps });
  } catch (e) {
    return finish({ r: null, argv, env0, need: n, deps, fallbackWhy: `המדיניות נכשלה (${String((e && e.message) || e).slice(0, 80)}): התיקייה המשותפת` });
  }
  if (r && typeof r.then === 'function') {
    return r.then(
      (x) => finish({ r: x, argv, env0, need: n, deps }),
      (e) => finish({ r: null, argv, env0, need: n, deps, fallbackWhy: `המדיניות נכשלה (${String((e && e.message) || e).slice(0, 80)}): התיקייה המשותפת` })
    );
  }
  return finish({ r, argv, env0, need: n, deps });
}

/** Start the real claude in the routed home and mirror its exit. */
async function main(argv, { need, deps = {} } = {}) {
  const p = await plan(argv, { need, deps });
  if (p.log) {
    try {
      require('./util').log(p.log);
    } catch (_) {}
  }
  if (!p.bin) {
    process.stderr.write('claude-switch: לא נמצא קובץ ההפעלה של claude (/opt/homebrew/bin/claude, /usr/local/bin/claude או PATH)\n');
    process.exit(127);
    return;
  }
  if (process.stderr.isTTY && !p.env.CLAUDE_SWITCH_QUIET) process.stderr.write(p.why + '\n');
  const spawn = deps.spawn || require('child_process').spawn;
  const child = spawn(p.bin, p.args, { stdio: 'inherit', env: p.env });
  const forwarded = ['SIGTERM', 'SIGHUP', 'SIGUSR1', 'SIGUSR2'];
  const fromTty = ['SIGINT', 'SIGQUIT'];
  const handlers = {};
  for (const s of forwarded) {
    handlers[s] = () => {
      try {
        child.kill(s);
      } catch (_) {}
    };
    process.on(s, handlers[s]);
  }
  for (const s of fromTty) {
    handlers[s] = () => {}; // claude got it from the terminal itself
    process.on(s, handlers[s]);
  }
  child.on('error', (e) => {
    process.stderr.write(`claude-switch: הפעלת ${p.bin} נכשלה: ${e.message}\n`);
    process.exit(127);
  });
  child.on('exit', (code, sig) => {
    for (const s of Object.keys(handlers)) process.removeListener(s, handlers[s]);
    if (sig) {
      try {
        process.kill(process.pid, sig);
      } catch (_) {}
      process.exit(128 + (os.constants.signals[sig] || 0));
      return;
    }
    process.exit(code == null ? 1 : code);
  });
}

/** `claude-switch exec [--need fable|any] -- <claude args>` (argv after "exec"). */
function cli(argv) {
  const dd = argv.indexOf('--');
  const pre = dd >= 0 ? argv.slice(0, dd) : [];
  const args = dd >= 0 ? argv.slice(dd + 1) : argv.slice();
  let need;
  const i = pre.indexOf('--need');
  if (i >= 0) need = pre[i + 1];
  if (need != null && need !== 'fable' && need !== 'any') {
    process.stderr.write('Usage: claude-switch exec [--need fable|any] -- <claude args>\n');
    process.exit(2);
  }
  return main(args, { need });
}

module.exports = { needOf, plan, main, cli, findBinary, withSwitchFlag, isResume, isWrapper, BIN_CANDIDATES };
