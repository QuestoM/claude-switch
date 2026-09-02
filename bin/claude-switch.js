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
 *   run [-- args]     Unattended mode: wrap `claude`, auto-switch on limit.
 *   watch [--once] [--dry-run]  Headless monitor loop (used by the launchd service).
 *   check [--refresh <label>]   Verify every stored login (refresh dormant ones).
 *   sessions          Show what is mid-turn right now (the swap gate's view).
 *   rc-reconnect [--dry-run]    Re-run /remote-control in idle panes that lost it.
 *   service <cmd>     install | uninstall | status of the launchd user agent.
 *   statusline        (internal) statusLine relay — invoked by Claude Code.
 *   statusline-install / statusline-uninstall / statusline-status
 *   help
 */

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
  let blob;
  try {
    blob = creds.readActive();
  } catch (e) {
    die(`Cannot read the live credentials: ${e.message}`);
  }
  creds.parseAndValidate(blob);
  // Identity comes from the token itself (profile endpoint) so the label
  // always matches the credentials, even if the identity file is stale.
  const identity = (await creds.buildIdentity(blob)) || creds.readIdentity();
  vault.upsertAccount(v, label, {
    credentials: blob,
    identity,
    lastCapturedAt: nowMs(),
    exhaustedUntil: null,
  });
  // If this is the account that's currently live, mark it active.
  if (!v.activeId) v.activeId = label;
  vault.save(v);
  process.stdout.write(
    `Added "${label}" (${creds.identityLabel(identity)})${v.activeId === label ? ' — now active' : ''}.\n`
  );
}

function cmdList() {
  const v = vault.load();
  if (v.accounts.length === 0) {
    process.stdout.write('No accounts yet. `claude` login, then `claude-switch add <label>`.\n');
    return;
  }
  const now = nowMs();
  const estimate = require('../src/estimate');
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
    const est = estimate.load(a.id);
    if (est && (est.fhPct != null || est.sdPct != null)) {
      const bits = [];
      if (est.fhPct != null) bits.push(`5h ${Math.round(est.fhPct)}%`);
      if (est.sdPct != null) bits.push(`7d ${Math.round(est.sdPct)}%`);
      if (est.burnFhPerHour != null) bits.push(`burn ${est.burnFhPerHour}%/h`);
      if (est.etaCapMs != null) bits.push(`~${Math.round(est.etaCapMs / 60000)}m to cap`);
      const age = Math.round((now - (est.updatedAt || now)) / 60000);
      process.stdout.write(`     └ ${bits.join(' · ')}${age > 1 ? ` (as of ${age}m ago)` : ''}\n`);
    }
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
    swap.applyAccount(v, label);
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
  if (!vault.activeAccount(v)) die('No active account to capture into. Use `add` or `use` first.');
  const ok = await swap.captureActiveWithIdentity(v);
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

function help() {
  process.stdout.write(
    `claude-switch — unattended multi-account switcher for Claude Code\n\n` +
      `  claude-switch add <label>       capture the logged-in account as <label>\n` +
      `  claude-switch list              show accounts + reset windows\n` +
      `  claude-switch use <label> [--wait] [--max-wait s] [--dry-run] [--force]\n` +
      `                                  switch live login now (verifies the login; waits for idle with --wait)\n` +
      `  claude-switch capture           re-save the live token into the active account\n` +
      `  claude-switch remove <label>    delete an account\n` +
      `  claude-switch run [-- args]     unattended: wrap claude, auto-switch on limit\n` +
      `  claude-switch watch [--once] [--dry-run]  headless monitor (what the service runs); --once evaluates one tick\n` +
      `  claude-switch check [--refresh <label>]   verify every stored login; refresh dormant tokens\n` +
      `  claude-switch sessions          what is mid-turn right now (herdr panes, headless -p, transcripts)\n` +
      `  claude-switch rc-reconnect [--dry-run]    re-run /remote-control in idle panes that lost it\n` +
      `  claude-switch service install   install the always-on launchd watcher\n` +
      `  claude-switch service status    watcher state + recent log lines\n` +
      `  claude-switch service uninstall remove the launchd watcher\n` +
      `  claude-switch statusline-status statusLine relay install state\n` +
      `  claude-switch sl [mode]         cycle/set statusline view (compact|detail|full);\n` +
      `                                  clicking the statusline does the same\n` +
      `  claude-switch wrap install      make plain \`claude\` auto-switch (no need to type \`run\`)\n` +
      `  claude-switch wrap uninstall    remove the transparent \`claude\` wrapper\n` +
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
        return process.stdout.write(
          `Installed transparent \`claude\` wrapper into ${r.rc}.\n` +
            `Open a new terminal (or run \`source ${r.rc}\`) and just type \`claude\` as usual —\n` +
            `it now auto-switches accounts on limit. Undo any time with \`claude-switch wrap uninstall\`.\n`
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
        return process.stdout.write(`wrapper installed: ${r.installed} (${r.rc})\n`);
      }
      return die('Usage: claude-switch wrap <install|uninstall|status>');
    }
    case 'help':
    case '--help':
    case '-h':
    case undefined:
      return help();
    default:
      return die(`Unknown command: ${cmd}\nRun \`claude-switch help\`.`);
  }
}

Promise.resolve(main()).catch((e) => {
  process.stderr.write(`claude-switch: ${e && e.message ? e.message : e}\n`);
  process.exit(1);
});
