'use strict';

/**
 * Transparent `claude` wrapper. We install a shell function named `claude`
 * into the user's shell rc so that typing `claude` becomes
 * `claude-switch exec -- ...`: the real binary, started in the home the route
 * chose (SPEC 12.2). Older installs carry the `run` form (kill + relaunch on
 * a limit); `status()` tells the two apart.
 *
 * The block is delimited by markers so uninstall is exact and reversible. A
 * guard env var (CLAUDE_SWITCH_ACTIVE) prevents any re-entry: the runner exports
 * it to the child, so a nested `claude` inside a wrapped session runs the plain
 * binary. (Node's spawn resolves `claude` via PATH to the real binary, not the
 * shell function, so the runner itself never recurses — the guard is defense in
 * depth and also covers subshells that do source the rc.)
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const BEGIN = '# >>> claude-switch wrapper >>>';
const END = '# <<< claude-switch wrapper <<<';
const GUARD = 'CLAUDE_SWITCH_ACTIVE';

/** The rc file for the user's login shell (zsh default on modern macOS). */
function rcFile(shell = process.env.SHELL || '') {
  const home = os.homedir();
  if (/zsh/.test(shell)) return path.join(home, '.zshrc');
  if (/bash/.test(shell)) {
    // Prefer an existing ~/.bashrc, else ~/.bash_profile (macOS login shells).
    const rc = path.join(home, '.bashrc');
    const prof = path.join(home, '.bash_profile');
    if (fs.existsSync(rc)) return rc;
    if (fs.existsSync(prof)) return prof;
    return rc;
  }
  // Fish and others have different function syntax; not auto-supported.
  return path.join(home, '.zshrc');
}

/** The form a fresh install writes: `exec` in route mode (SPEC 12.2), else the old `run`. */
function defaultForm() {
  try {
    return require('./config').config().mode === 'route' ? 'exec' : 'run';
  } catch (_) {
    return 'run';
  }
}

/** The wrapper block. `claude` runs the real binary when already wrapped. */
function block(form = defaultForm()) {
  const verb = form === 'exec' ? 'exec' : 'run';
  return [
    BEGIN,
    'claude() {',
    `  if [ -n "$${GUARD}" ]; then command claude "$@"; return; fi`,
    `  command claude-switch ${verb} -- "$@"`,
    '}',
    END,
    '',
  ].join('\n');
}

function hasBlock(text) {
  return text.includes(BEGIN);
}

/**
 * Strip our wrapper block from text, restoring the original byte-for-byte.
 * install() inserts `<separator \n> BEGIN…END \n`, so we remove the block, the
 * single newline right after END, and the one separator newline before BEGIN.
 */
function withoutBlock(text) {
  const start = text.indexOf(BEGIN);
  if (start === -1) return text;
  const endIdx = text.indexOf(END, start);
  if (endIdx === -1) return text; // malformed; leave as-is
  let after = endIdx + END.length;
  if (text[after] === '\n') after += 1; // newline right after END
  let before = start;
  if (before > 0 && text[before - 1] === '\n') before -= 1; // separator newline
  return text.slice(0, before) + text.slice(after);
}

/** Install the wrapper into the shell rc. Idempotent. Returns { rc, changed }. */
function install(shell = process.env.SHELL) {
  const rc = rcFile(shell);
  let text = '';
  try {
    text = fs.readFileSync(rc, 'utf8');
  } catch (_) {
    /* new rc file */
  }
  const base = hasBlock(text) ? withoutBlock(text) : text;
  const next = (base.endsWith('\n') || base === '' ? base : base + '\n') + '\n' + block();
  fs.writeFileSync(rc, next, { mode: 0o644 });
  return { rc, changed: true };
}

/** Remove the wrapper from the shell rc. Returns { rc, removed }. */
function uninstall(shell = process.env.SHELL) {
  const rc = rcFile(shell);
  let text;
  try {
    text = fs.readFileSync(rc, 'utf8');
  } catch (_) {
    return { rc, removed: false };
  }
  if (!hasBlock(text)) return { rc, removed: false };
  fs.writeFileSync(rc, withoutBlock(text), { mode: 0o644 });
  return { rc, removed: true };
}

/** Which form an installed block has: 'exec' (route), 'run' (old swap loop), 'unknown', or null. */
function blockForm(text) {
  const start = String(text || '').indexOf(BEGIN);
  if (start === -1) return null;
  const end = text.indexOf(END, start);
  const body = text.slice(start, end === -1 ? undefined : end);
  if (/command claude-switch exec\b/.test(body)) return 'exec';
  if (/command claude-switch run\b/.test(body)) return 'run';
  return 'unknown';
}

function status(shell = process.env.SHELL) {
  const rc = rcFile(shell);
  let installed = false;
  let form = null;
  try {
    const text = fs.readFileSync(rc, 'utf8');
    installed = hasBlock(text);
    form = blockForm(text);
  } catch (_) {}
  return { rc, installed, form };
}

module.exports = { install, uninstall, status, rcFile, block, blockForm, defaultForm, withoutBlock, hasBlock, BEGIN, END, GUARD };
