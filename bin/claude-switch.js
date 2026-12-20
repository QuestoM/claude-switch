#!/usr/bin/env node
'use strict';

/**
 * claude-switch — unattended multi-account switcher for the Claude Code CLI.
 *
 * Commands:
 *   add <label>       Capture the currently-live account into the vault as <label>.
 *   list              Show accounts, the active one, and per-account reset times.
 *   use <label>       Switch the live login to <label> now (manual override).
 *   remove <label>    Delete <label> from the vault.
 *   capture           Re-save the live token into the active account.
 *   run [-- args]     Unattended mode: wrap `claude`, auto-switch on limit (route mode: same as exec).
 *   exec [--need fable|any] -- args   Start the real claude in the routed home.
 *   home <cmd>        list | add <vault id> [--name n] | sync [name] | remove <name>.
 *   watch [--once] [--dry-run]  Headless monitor loop (used by the launchd service).
 *   check [--refresh <label>]   Verify every stored login (refresh dormant ones).
 *   sessions          Show what is mid-turn right now (the swap gate's view).
 *   rc-reconnect [--dry-run]    Re-run /remote-control in idle panes that lost it.
 *   service <cmd>     install | uninstall | status of the launchd user agent.
 *   ui [--serve|--url|--stop|--demo|--browser]  The panel: open it, or run/inspect its local server.
 *   app <cmd>         install | uninstall | status of /Applications/Claude Switch.app.
 *   usage [label]     Accounts and their windows, measured, with origin and age.
 *   statusline        (internal) statusLine relay — invoked by Claude Code.
 *   statusline-install / statusline-uninstall / statusline-status
 *   help
 */

// `exec` runs on every typed `claude`: dispatch it before loading anything else.
if (require.main === module && process.argv[2] === 'exec') {
  require('../src/exec').cli(process.argv.slice(3));
  return;
}

const cfg = require('../src/config');
const vault = require('../src/vault');
const swap = require('../src/swap');
const creds = require('../src/creds');
const statusline = require('../src/statusline');
const runner = require('../src/runner');
const { fmtWhen, nowMs } = require('../src/util');

function die(msg, code = 1) {
  process.stderr.write(msg + '\n');
  process.exit(code);
}

async function cmdAdd(label, opts) {
  if (!label) die('Usage: claude-switch add <label>');
  const v = vault.load();
  const existing = vault.getAccount(v, label);
  if (existing && existing.credentials && !opts.force) {
    die(`Account "${label}" already exists. Use --force to overwrite.`);
  }
  let identity;
  try {
    ({ identity } = await swap.addFromLive(v, label));
  } catch (e) {
    die(e.message);
  }
  process.stdout.write(
    `Added "${label}" (${creds.identityLabel(identity)})${v.activeId === label ? ' — now active' : ''}.\n`
  );
}

/** One line per account from the panel's accounts reader: measured windows and their age. */
const LIST_SHORT = { five_hour: '5 שעות', weekly_all: 'שבועי' };
function listHeAge(ms) {
  return `לפני ${require('../src/ui/cli-usage').heDuration(ms)}`;
}
function listMeasuredLine(acc, now) {
  if (!acc || !Array.isArray(acc.windows)) return null;
  const ws = acc.windows.filter((w) => (w.provenance === 'measured' || w.provenance === 'sample') && w.percent != null && !w.expired);
  if (!ws.length) return null;
  const at = Math.max(...ws.map((w) => w.at || 0));
  const fmtPct = (p) => `${Math.round(p * 10) / 10}%`;
  const parts = ws.map((w) => `${LIST_SHORT[w.kind] || (w.kind.startsWith('weekly_scoped:') ? (w.label || '').replace(/^שבועי\s*/, '') || w.kind.slice(14) : w.label || w.kind)} ${fmtPct(w.percent)}`);
  const binding = ws.slice().sort((a, b) => b.percent - a.percent)[0];
  let reset = '';
  if (binding.resetsAt) {
    const d = new Date(binding.resetsAt);
    const p2 = (n) => String(n).padStart(2, '0');
    reset = `, איפוס ${d.getDate()}.${d.getMonth() + 1} ${p2(d.getHours())}:${p2(d.getMinutes())}`;
  }
  return `${at ? `נמדד ${listHeAge(now - at)}` : 'נמדד'}: ${parts.join(', ')}${reset}`;
}

async function cmdList() {
  const v = vault.load();
  if (v.accounts.length === 0) {
    process.stdout.write('No accounts yet. `claude` login, then `claude-switch add <label>`.\n');
    return;
  }
  const now = nowMs();
  const estimate = require('../src/estimate');
  // The panel's reader (local reads only, never a measurement); on any failure the old output stands.
  let panel = null;
  try {
    panel = await require('../src/ui/accounts').collect({ now });
    if (!panel || !Array.isArray(panel.accounts)) panel = null;
  } catch (_) {
    panel = null;
  }
  const accFor = (id) => (panel ? panel.accounts.find((a) => (a.logins || []).some((l) => l.id === `vault:${id}`)) : null);
  process.stdout.write(`Accounts (${v.accounts.length}), policy=${cfg.config().selectionPolicy}:\n`);
  for (const a of v.accounts) {
    const active = a.id === v.activeId ? '➜' : ' ';
    let avail = vault.isAvailable(a, now) ? 'available' : `exhausted, frees ${fmtWhen(a.exhaustedUntil)}`;
    if (vault.isInvalid(a)) {
      avail = `INVALID login since ${new Date(a.invalidSince).toISOString().slice(0, 16)} (${a.invalidReason}); /login as it to repair`;
    }
    process.stdout.write(
      ` ${active} ${a.id.padEnd(14)} ${creds.identityLabel(a.identity).padEnd(28)} ${avail}\n`
    );
    let measured = null;
    try {
      measured = panel ? listMeasuredLine(accFor(a.id), now) : null;
    } catch (_) {
      measured = null;
    }
    const est = estimate.load(a.id);
    if (est && (est.fhPct != null || est.sdPct != null)) {
      const bits = [];
      if (est.fhPct != null) bits.push(`5h ${Math.round(est.fhPct)}%`);
      if (est.sdPct != null) bits.push(`7d ${Math.round(est.sdPct)}%`);
      if (est.burnFhPerHour != null) bits.push(`burn ${est.burnFhPerHour}%/h`);
      if (est.etaCapMs != null) bits.push(`~${Math.round(est.etaCapMs / 60000)}m to cap`);
      const age = Math.round((now - (est.updatedAt || now)) / 60000);
      if (panel && !measured) {
        // The estimate is the only thing known: say so, with its age.
        process.stdout.write(`     └ הערכה, ${listHeAge(now - (est.updatedAt || now))}, לא נמדד: ${bits.join(' · ')}\n`);
      } else {
        process.stdout.write(`     └ ${bits.join(' · ')}${age > 1 ? ` (as of ${age}m ago)` : ''}\n`);
      }
    }
    if (measured) process.stdout.write(`     └ ${measured}\n`);
  }
}

async function cmdUse(label, opts) {
  if (!label) die('Usage: claude-switch use <label> [--wait] [--max-wait <sec>] [--dry-run] [--force]');
  const v = vault.load();
  const target = vault.getAccount(v, label);
  if (!target) die(`No such account: "${label}"`);
  const c = cfg.config();
  const health = require('../src/health');
  const busy = require('../src/busy');
  const service = require('../src/service');
  const nowTs = nowMs();

  // 0. Every live session on the shared home stalls at its next message (SPEC 12.1).
  const live = require('../src/homes').liveSessions('shared');
  process.stdout.write(
    `רצים עכשיו ${live.count} סשנים חיים על הבית המשותף (~/.claude); ` +
      `אחרי ההחלפה כל אחד מהם יתבקש לבחור חשבון בהודעה הבאה שלו, ותור שרץ ייעצר בבקשה הבאה שלו.\n`
  );
  if (c.mode === 'route' && live.count > 0 && !opts.force) {
    die(`לא מחליפים: ${live.count} סשנים חיים על הבית המשותף (pid ${live.pids.join(', ')}). להחלפה בכל זאת: --force`);
  }

  // 1. The target's stored login must actually work (refreshes it if needed).
  if (!opts.force) {
    const r = await health.verifyAccount(target, { now: nowTs });
    vault.save(v);
    if (r.state === 'invalid') die(`Refusing to switch: "${label}" has dead credentials (${r.reason}). Log in as it with \`claude\` and retry.`);
    process.stdout.write(`credentials of "${label}": ${r.state}${r.refreshed ? ' (token refreshed)' : ''}\n`);
  }

  // 2. Never swap under a running turn. Headless `claude -p` is a hard stop
  //    (it reads the keychain fresh); interactive turns are waited for with
  //    --wait, or warned about.
  const maxWaitMs = opts.maxWaitSec != null ? opts.maxWaitSec * 1000 : c.swapDeferMaxMs;
  const started = nowMs();
  for (;;) {
    const a = busy.assess({ config: c, now: nowMs() });
    const gate = service.gateSwap({ busy: a.busy, headless: a.headless, deferredMs: nowMs() - started, mode: null, config: Object.assign({}, c, { swapDeferMaxMs: maxWaitMs }) });
    if (gate.proceed) {
      if (gate.reason !== 'idle') process.stdout.write(`proceeding: ${gate.reason}\n`);
      break;
    }
    if (a.headless.length && !opts.force && !opts.wait) {
      die(`Refusing to switch: a headless claude -p is running (pid ${a.headless.map((h) => h.id).join(',')}). Wait for it (--wait) or --force.`);
    }
    if (!opts.wait) {
      process.stdout.write(`warning: ${gate.reason} [${busy.describe(a.busy)}]; switching anyway (use --wait to wait for idle).\n`);
      break;
    }
    process.stdout.write(`waiting: ${gate.reason} [${busy.describe(a.busy)}] (${Math.round((nowMs() - started) / 1000)}s)\n`);
    await new Promise((r) => setTimeout(r, c.pollIntervalMs));
  }

  if (opts.dryRun) {
    process.stdout.write(`DRY RUN: would switch the live login to "${label}" now; keychain untouched.\n`);
    return;
  }
  try {
    await swap.applyAccount(v, label);
  } catch (e) {
    die(`Switch failed: ${e.message}`);
  }
  process.stdout.write(`Now live as "${label}". Running sessions adopt it on their next request; new ones start on it.\n`);
  if (c.remoteControlReconnect) {
    // Claude Code drops Remote Control a few seconds after the login changes;
    // give it a moment, then repair idle panes that show the banner.
    await new Promise((r) => setTimeout(r, 6000));
    const notify = require('../src/notify');
    const report = notify.reconnectRemoteControl({ config: c });
    if (report) process.stdout.write(`remote control: ${notify.summarize(report)}\n`);
  }
}

function cmdRemove(label) {
  if (!label) die('Usage: claude-switch remove <label>');
  const v = vault.load();
  if (!vault.removeAccount(v, label)) die(`No such account: "${label}"`);
  vault.save(v);
  try {
    require('../src/history').drop(label);
    require('../src/estimate').drop(label);
  } catch (_) {
    /* history/estimate cleanup is best-effort */
  }
  process.stdout.write(`Removed "${label}".\n`);
}

async function cmdCapture() {
  const v = vault.load();
  let ok;
  try {
    // Into the slot of the account the live login belongs to, whatever activeId says.
    ok = await swap.captureActiveWithIdentity(v, { strict: true });
  } catch (e) {
    die(`capture: ${e.message}`);
  }
  process.stdout.write(ok ? `Re-captured live token into "${v.activeId}".\n` : 'Nothing captured.\n');
}

async function cmdCheck(opts) {
  const v = vault.load();
  const health = require('../src/health');
  const creds2 = require('../src/creds');
  const now = nowMs();
  if (opts.refreshId) {
    const a = vault.getAccount(v, opts.refreshId);
    if (!a) die(`No such account: "${opts.refreshId}"`);
    const r = await creds2.refreshBlob(a.credentials, { now });
    if (r && r.ok) {
      a.credentials = r.blob;
      a.lastCapturedAt = now;
      a.lastRefreshAttemptAt = now;
      vault.clearInvalid(a);
      vault.save(v);
      process.stdout.write(`refreshed "${a.id}": new access token expires ${new Date(creds2.tokenMeta(r.blob).expiresAt).toISOString()}\n`);
    } else if (r && r.invalid) {
      vault.markInvalid(a, `refresh rejected (${r.status || r.reason})`, now);
      vault.save(v);
      process.stdout.write(`refresh of "${a.id}" REJECTED (${r.status || r.reason}); marked invalid.\n`);
    } else {
      process.stdout.write(`refresh of "${a.id}": endpoint unreachable; nothing changed.\n`);
    }
    return;
  }
  const rows = await health.checkAll(v, { now, allowRefresh: !opts.noRefresh });
  const fmt = (ms) => (ms == null ? '-' : new Date(ms).toISOString().slice(0, 16));
  process.stdout.write(`Credential health (${rows.length} account${rows.length === 1 ? '' : 's'}):\n`);
  for (const r of rows) {
    process.stdout.write(
      ` ${r.active ? '➜' : ' '} ${r.id.padEnd(14)} ${r.state.toUpperCase().padEnd(8)} ${r.reason}${r.refreshed ? ' [token refreshed]' : ''}\n` +
        `     └ access token until ${fmt(r.accessExpiresAt)}, refresh token until ${fmt(r.refreshExpiresAt)}\n`
    );
  }
}

function cmdSessions() {
  const busy = require('../src/busy');
  const a = busy.assess({ config: cfg.config(), now: nowMs() });
  process.stdout.write(`herdr: ${a.herdrAvailable ? 'available' : 'not available'}\n`);
  if (a.agents) {
    for (const p of a.agents) {
      if (p.agent !== 'claude') continue;
      process.stdout.write(`  pane ${String(p.pane).padEnd(8)} ${p.status.padEnd(8)} ${p.name || p.cwd}\n`);
    }
  }
  process.stdout.write(`headless claude -p processes: ${a.headless.length}\n`);
  for (const h of a.headless) process.stdout.write(`  pid ${h.id} (${Math.round((h.etimeMs || 0) / 1000)}s) ${h.detail}\n`);
  const live = a.sessions.length;
  const openTurns = a.busy.filter((b) => b.kind === 'transcript');
  process.stdout.write(`live sessions (fresh samples): ${live}; open turns by transcript: ${openTurns.length}\n`);
  for (const t of openTurns) process.stdout.write(`  ${t.id} ${t.detail}\n`);
  process.stdout.write(`busy: ${a.busy.length ? busy.describe(a.busy, 20) : 'none (safe to swap)'}\n`);
}

function cmdRcReconnect(opts) {
  const notify = require('../src/notify');
  const report = notify.reconnectRemoteControl({ config: cfg.config(), dryRun: !!opts.dryRun });
  if (!report) return process.stdout.write('herdr not available; nothing to do.\n');
  for (const r of report) {
    process.stdout.write(`  ${String(r.pane).padEnd(8)} ${r.action.padEnd(6)} ${r.reason}${r.detail ? ' (' + r.detail + ')' : ''}\n`);
  }
  process.stdout.write(`${opts.dryRun ? 'DRY RUN: ' : ''}${notify.summarize(report)}\n`);
}

// --- panel: `ui`, `app`, `usage` -------------------------------------------

const APP_PATH = '/Applications/Claude Switch.app';
const APP_BUNDLE_ID = 'local.claude-switch.panel';
const REPO_ROOT = require('path').resolve(__dirname, '..');

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/** A live panel server, spawning a detached one when none answers. */
async function ensureUiServer(demo) {
  const server = require('../src/ui/server');
  const live = await server.liveEndpoint({ demo });
  if (live) return live;
  const { spawn } = require('child_process');
  const args = [__filename, 'ui', '--serve'];
  if (demo) args.push('--demo');
  const child = spawn(process.execPath, args, { detached: true, stdio: 'ignore' });
  child.unref();
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    await sleep(60);
    const ep = await server.liveEndpoint({ demo });
    if (ep) return ep;
  }
  die('The panel server did not come up within 8 s.');
  return null;
}

async function cmdUi(argv) {
  const server = require('../src/ui/server');
  const has = (f) => argv.includes(f);
  const val = (f) => {
    const i = argv.indexOf(f);
    return i >= 0 && argv[i + 1] != null ? argv[i + 1] : null;
  };
  const demo = has('--demo');
  if (has('--serve')) {
    const portArg = val('--port');
    const port = portArg == null ? 0 : Number(portArg);
    if (!Number.isInteger(port) || port < 0 || port > 65535) die('Usage: claude-switch ui --serve [--demo] [--port n]');
    const r = await server.serve({ demo, port, demoVariant: val('--demo-variant') || undefined });
    process.stdout.write(`${r.url}\n`);
    if (r.reused) process.exit(0);
    return new Promise(() => {}); // runs until idle exit, /api/quit or a signal
  }
  if (has('--url')) {
    const ep = await server.liveEndpoint({ demo });
    if (!ep) die('No panel server is running. Start one with `claude-switch ui`.');
    return process.stdout.write(`${server.urlOf(ep)}\n`);
  }
  if (has('--stop')) {
    const ep = await server.liveEndpoint({ demo });
    if (!ep) return process.stdout.write('No panel server is running.\n');
    const r = await server.request(ep, 'POST', '/api/quit', {});
    return process.stdout.write(r && r.status === 200 ? `Stopped the panel server (pid ${ep.pid}).\n` : 'The panel server did not answer the stop request.\n');
  }
  const ep = await ensureUiServer(demo);
  const url = server.urlOf(ep);
  const { execFileSync } = require('child_process');
  const fs = require('fs');
  if (!has('--browser') && !demo && fs.existsSync(APP_PATH)) {
    execFileSync('/usr/bin/open', ['-a', 'Claude Switch'], { stdio: 'ignore' });
    return process.stdout.write('Opened Claude Switch.\n');
  }
  execFileSync('/usr/bin/open', [url], { stdio: 'ignore' });
  return process.stdout.write(`Opened ${url.replace(/\?t=.*/, '')} in the browser.\n`);
}

function plistValue(key) {
  const { spawnSync } = require('child_process');
  const r = spawnSync('/usr/bin/plutil', ['-extract', key, 'raw', '-o', '-', `${APP_PATH}/Contents/Info.plist`], { encoding: 'utf8' });
  return r.status === 0 ? r.stdout.trim() : null;
}

function cmdApp(sub) {
  const fs = require('fs');
  const path = require('path');
  if (sub === 'install') {
    const script = path.join(REPO_ROOT, 'app', 'build.sh');
    if (!fs.existsSync(script)) die(`Cannot install: ${script} does not exist yet.`);
    const { spawnSync } = require('child_process');
    const r = spawnSync('/bin/bash', [script, process.execPath, REPO_ROOT, '/Applications'], { stdio: 'inherit' });
    if (r.error) die(`build.sh failed to start: ${r.error.message}`);
    return process.exit(r.status == null ? 1 : r.status);
  }
  if (sub === 'uninstall') {
    if (!fs.existsSync(APP_PATH)) return process.stdout.write('Claude Switch.app is not installed.\n');
    const id = plistValue('CFBundleIdentifier');
    if (id !== APP_BUNDLE_ID) die(`Refusing to remove ${APP_PATH}: its bundle id is ${id || 'unreadable'}, not ${APP_BUNDLE_ID}.`);
    fs.rmSync(APP_PATH, { recursive: true, force: false });
    return process.stdout.write(`Removed ${APP_PATH}.\n`);
  }
  if (sub === 'status') {
    if (!fs.existsSync(APP_PATH)) return process.stdout.write(`not installed (${APP_PATH} does not exist)\n`);
    const id = plistValue('CFBundleIdentifier');
    return process.stdout.write(
      `installed: ${APP_PATH}\n` +
        `bundle id: ${id || '(unreadable)'}${id && id !== APP_BUNDLE_ID ? ' (NOT ours)' : ''}\n` +
        `node:      ${plistValue('CSNodePath') || '(missing)'}\n` +
        `repo:      ${plistValue('CSRepoPath') || '(missing)'}\n`
    );
  }
  return die('Usage: claude-switch app <install|uninstall|status>');
}

// --- homes: `home list|add|sync|remove` ---------------------------------------

function cmdHome(args) {
  const homes = require('../src/homes');
  const sub = args[0];
  const json = args.includes('--json');
  const ni = args.indexOf('--name');
  const name = ni >= 0 ? args[ni + 1] : undefined;
  const pos = args.filter((a, i) => !a.startsWith('--') && !(ni >= 0 && i === ni + 1));
  if (sub === 'list' || sub === 'ls' || sub === undefined) {
    const rows = homes.list();
    if (json) return process.stdout.write(JSON.stringify(rows, null, 2) + '\n');
    const item = (h) => (h.hasItem === true ? 'יש' : h.hasItem === false ? 'אין' : 'לא ידוע');
    for (const h of rows) {
      process.stdout.write(
        `${h.name.padEnd(10)} ${h.path}\n` +
          `           Keychain ${h.service}: ${item(h)} · ${h.name === 'shared' ? 'הבית המשותף' : h.linked ? 'מקושר להגדרות המשותפות' : 'לא מקושר'}` +
          ` · ${h.email || (h.accountUuid ? `חשבון ${h.accountUuid}` : 'אין חשבון רשום')}${h.identityFileStale ? ' (לפי הכניסה עצמה; קובץ הזהות של התיקייה מציין חשבון אחר)' : ''}${h.managed ? ' · נוצר על ידי claude-switch' : ''}` +
          `${h.removePending ? ` · הסרה לא הושלמה: הכניסה גם בכספת וגם בבית; לסיום: claude-switch home remove ${h.name}` : ''}` +
          `${h.addIncomplete ? ' · הוספה לא הושלמה: ייתכן שהכניסה גם בכספת וגם בבית' : ''}\n`
      );
    }
    return;
  }
  if (sub === 'add') {
    if (!pos[1]) die('Usage: claude-switch home add <vault id> [--name n]');
    const r = homes.add(pos[1], { name });
    if (!r.ok) die(`claude-switch home add: ${r.error}`);
    for (const l of r.report || []) process.stdout.write(`  ${l}\n`);
    if (r.warning) return process.stdout.write(`הבית ${r.home} נוצר: ${r.dir}\n  אזהרה: ${r.warning}\n`);
    return process.stdout.write(`הבית ${r.home} נוצר: ${r.dir}\n  Keychain ${r.service}; עותק הרשומה: ${r.retired}; הרשומה הוסרה מהכספת.\n`);
  }
  if (sub === 'sync') {
    const targets = pos[1] ? [pos[1]] : homes.list().filter((h) => h.managed).map((h) => h.name);
    if (!targets.length) return process.stdout.write('אין בתים שנוצרו על ידי claude-switch; לסנכרון בית אחר: claude-switch home sync <name>\n');
    for (const t of targets) {
      const rep = homes.sync(t);
      process.stdout.write(`${t}: ${rep.length ? rep.join('; ') : 'כבר מסונכרן'}\n`);
    }
    return;
  }
  if (sub === 'remove' || sub === 'rm') {
    if (!pos[1]) die('Usage: claude-switch home remove <name>');
    const r = homes.remove(pos[1]);
    if (!r.ok) die(`claude-switch home remove: ${r.error}`);
    return process.stdout.write(`הכניסה של ${pos[1]} הוחזרה לכספת בשם ${pos[1]}, ופריט ה-Keychain של הבית נמחק.${r.warning ? `\n  אזהרה: ${r.warning}` : ''}\n`);
  }
  return die('Usage: claude-switch home list [--json] | add <vault id> [--name n] | sync [name] | remove <name>');
}

function help() {
  process.stdout.write(
    `claude-switch — unattended multi-account switcher for Claude Code\n\n` +
      `  claude-switch add <label>       capture the logged-in account as <label>\n` +
      `  claude-switch list              show accounts + reset windows\n` +
      `  claude-switch use <label> [--wait] [--max-wait s] [--dry-run] [--force]\n` +
      `                                  switch live login now (verifies the login; waits for idle with --wait)\n` +
      `  claude-switch capture           re-save the live token into the active account\n` +
      `  claude-switch remove <label>    delete an account\n` +
      `  claude-switch run [-- args]     unattended: wrap claude, auto-switch on limit (mode "route": same as exec)\n` +
      `  claude-switch exec [--need fable|any] -- <claude args>  start the real claude in the routed home (what \`claude\` runs)\n` +
      `  claude-switch home list [--json]               every home: dir, Keychain item, links, account\n` +
      `  claude-switch home add <vault id> [--name n]   give a vault account a home of its own (moves its login out of the vault)\n` +
      `  claude-switch home sync [name]                 link a home to the shared setup (no name: every home made by add)\n` +
      `  claude-switch home remove <name>               move a home's login back into the vault\n` +
      `  claude-switch login <name> [--email a] [--force]  log in again (or first) in home <name>; a new home is prepared;\n` +
      `                                  stops no running session (shared: only a renewal of the same account without --force)\n` +
      `  claude-switch watch [--once] [--dry-run]  headless monitor (what the service runs); --once evaluates one tick; mode "route": exits, never swaps\n` +
      `  claude-switch check [--refresh <label>]   verify every stored login; refresh dormant tokens\n` +
      `  claude-switch sessions          what is mid-turn right now (herdr panes, headless -p, transcripts)\n` +
      `  claude-switch rc-reconnect [--dry-run]    re-run /remote-control in idle panes that lost it\n` +
      `  claude-switch service install   install the always-on launchd watcher\n` +
      `  claude-switch service status    watcher state + recent log lines\n` +
      `  claude-switch service uninstall remove the launchd watcher\n` +
      `  claude-switch statusline-status statusLine relay install state\n` +
      `  claude-switch sl [mode]         cycle/set statusline view (compact|detail|full);\n` +
      `                                  clicking the statusline does the same\n` +
      `  claude-switch wrap install      make plain \`claude\` go through claude-switch (mode "route": exec, else run)\n` +
      `  claude-switch wrap status       is the wrapper installed, and in which form (exec / run)\n` +
      `  claude-switch wrap uninstall    remove the transparent \`claude\` wrapper\n` +
      `  claude-switch ui [--browser]    open the panel (the app when installed, else the browser)\n` +
      `  claude-switch ui --serve [--demo] [--port n]  run the panel server in the foreground\n` +
      `  claude-switch ui --url | --stop print the panel URL (with its token) / stop the server\n` +
      `  claude-switch app install|uninstall|status    build/remove/inspect /Applications/Claude Switch.app\n` +
      `  claude-switch usage [label] [--json] [--no-measure] [--refresh]  accounts and their windows, measured\n` +
      `  claude-switch policy tick [--json] [--no-rescue]  measure, decide, write route.json, move limit-stuck panes (the policy job)\n` +
      `  claude-switch policy tick --dry-run [--measure] [--json]  the would-be route from stored readings, read only;\n` +
      `                                  --measure also measures due logins first (that writes the usage store)\n` +
      `  claude-switch policy status [--json] | explain   the route: main, Fable, next switch, every candidate\n` +
      `  claude-switch policy install|uninstall|service-status  the launchd job com.claude-switch.policy (every 5 min)\n` +
      `  claude-switch route [--need fable] [--json]      the home new work starts on (for scripts)\n` +
      `  claude-switch help\n\n` +
      `Setup (once per account):\n` +
      `  claude              # log in via browser as account 1\n` +
      `  claude-switch add work\n` +
      `  claude              # log in as account 2\n` +
      `  claude-switch add personal\n` +
      `  claude-switch run   # hands-free from here\n`
  );
}

function main() {
  const argv = process.argv.slice(2);
  const cmd = argv[0];

  // Split forwarded args after `--` for `run`.
  const dashdash = argv.indexOf('--');
  const forwardArgs = dashdash >= 0 ? argv.slice(dashdash + 1) : [];
  const flagVal = (name) => {
    const i = argv.indexOf(name);
    return i >= 0 && argv[i + 1] != null ? argv[i + 1] : null;
  };
  const opts = {
    force: argv.includes('--force'),
    wait: argv.includes('--wait'),
    dryRun: argv.includes('--dry-run'),
    once: argv.includes('--once'),
    noRefresh: argv.includes('--no-refresh'),
    maxWaitSec: flagVal('--max-wait') != null ? Number(flagVal('--max-wait')) : null,
    refreshId: flagVal('--refresh'),
  };
  const flagArgs = new Set(['--max-wait', '--refresh'].map(flagVal).filter((x) => x != null));
  const positional = (dashdash >= 0 ? argv.slice(0, dashdash) : argv).filter(
    (a) => !a.startsWith('--') && !flagArgs.has(a)
  );

  switch (cmd) {
    case 'add':
      return cmdAdd(positional[1], opts);
    case 'list':
    case 'ls':
      return cmdList();
    case 'use':
    case 'switch':
      return cmdUse(positional[1], opts);
    case 'remove':
    case 'rm':
      return cmdRemove(positional[1]);
    case 'capture':
      return cmdCapture();
    case 'run':
      return runner.run(forwardArgs);
    case 'home':
      return cmdHome(argv.slice(1));
    case 'login': {
      const a = argv.slice(1);
      const ei = a.indexOf('--email');
      const name = a.find((x, i) => !x.startsWith('--') && !(ei >= 0 && i === ei + 1));
      if (!name) return die('Usage: claude-switch login <name> [--email <address>] [--force]');
      const r = require('../src/homes').login(name, { email: ei >= 0 ? a[ei + 1] : undefined, force: a.includes('--force') });
      if (!r.ok) return die(`claude-switch login: ${r.error}`);
      return process.stdout.write(r.line + '\n');
    }
    case 'watch': {
      const service = require('../src/service');
      if (!opts.once) return service.watch();
      return service.watch({ once: true, dryRun: opts.dryRun }).then((summary) => {
        process.stdout.write(JSON.stringify(summary, null, 2) + '\n');
      });
    }
    case 'check':
      return cmdCheck(opts);
    case 'sessions':
      return cmdSessions();
    case 'rc-reconnect':
      return cmdRcReconnect(opts);
    case 'service': {
      const service = require('../src/service');
      const sub = positional[1];
      if (sub === 'install') return service.serviceInstall();
      if (sub === 'uninstall') return service.serviceUninstall();
      if (sub === 'status') return service.serviceStatus();
      return die('Usage: claude-switch service <install|uninstall|status>');
    }
    case 'statusline':
      return statusline.runRelay();
    case 'sl':
    case 'view': {
      const view = require('../src/view');
      const mode = positional[1] ? view.setMode(positional[1]) : view.cycleMode();
      return process.stdout.write(`statusline view: ${mode}\n`);
    }
    case 'click-server': {
      // Internal: detached loopback server behind the statusline's OSC 8 link.
      return require('../src/clickserver').serve();
    }
    case 'statusline-install':
      statusline.install();
      return process.stdout.write('statusLine relay installed.\n');
    case 'statusline-uninstall':
      statusline.uninstall();
      return process.stdout.write('statusLine relay removed / restored.\n');
    case 'statusline-status': {
      const s = statusline.status();
      return process.stdout.write(
        `installed: ${s.installed}\ncurrent: ${JSON.stringify(s.current)}\n`
      );
    }
    case 'wrap': {
      const shell = require('../src/shell');
      const sub = positional[1];
      if (sub === 'install') {
        const r = shell.install();
        statusline.install(); // ensure the relay + service backbone is in place too
        const form = shell.status().form;
        return process.stdout.write(
          `Installed transparent \`claude\` wrapper (${form} form) into ${r.rc}.\n` +
            `Open a new terminal (or run \`source ${r.rc}\`) and just type \`claude\` as usual —\n` +
            (form === 'exec'
              ? `it now starts in the home the policy routes to. `
              : `it now auto-switches accounts on limit. `) +
            `Undo any time with \`claude-switch wrap uninstall\`.\n`
        );
      }
      if (sub === 'uninstall') {
        const r = shell.uninstall();
        return process.stdout.write(
          r.removed
            ? `Removed the \`claude\` wrapper from ${r.rc}. Open a new terminal to take effect.\n`
            : `No wrapper found in ${r.rc}; nothing to remove.\n`
        );
      }
      if (sub === 'status') {
        const r = shell.status();
        return process.stdout.write(`wrapper installed: ${r.installed} (${r.rc})${r.installed ? `, form: ${r.form}${r.form === 'run' ? ' (old: kill and relaunch on a limit)' : r.form === 'exec' ? ' (route)' : ''}` : ''}\n`);
      }
      return die('Usage: claude-switch wrap <install|uninstall|status>');
    }
    case 'ui':
      return cmdUi(argv.slice(1));
    case 'app':
      return cmdApp(positional[1]);
    case 'usage':
      return require('../src/ui/cli-usage').run(argv.slice(1));
    case 'policy':
      return require('../src/policy-tick').cli(argv.slice(1));
    case 'route':
      return require('../src/policy-tick').routeCli(argv.slice(1));
    case 'help':
    case '--help':
    case '-h':
    case undefined:
      return help();
    default:
      return die(`Unknown command: ${cmd}\nRun \`claude-switch help\`.`);
  }
}

if (require.main === module) {
  Promise.resolve(main()).catch((e) => {
    process.stderr.write(`claude-switch: ${e && e.message ? e.message : e}\n`);
    process.exit(1);
  });
}

module.exports = { listMeasuredLine };
