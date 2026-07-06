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
 *   watch             Headless monitor loop (used by the launchd service).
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
    const avail = vault.isAvailable(a, now) ? 'available' : `exhausted, frees ${fmtWhen(a.exhaustedUntil)}`;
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

function cmdUse(label) {
  if (!label) die('Usage: claude-switch use <label>');
  const v = vault.load();
  if (!vault.getAccount(v, label)) die(`No such account: "${label}"`);
  try {
    swap.applyAccount(v, label);
  } catch (e) {
    die(`Switch failed: ${e.message}`);
  }
  process.stdout.write(`Now live as "${label}". Start or restart \`claude\` to use it.\n`);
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

function help() {
  process.stdout.write(
    `claude-switch — unattended multi-account switcher for Claude Code\n\n` +
      `  claude-switch add <label>       capture the logged-in account as <label>\n` +
      `  claude-switch list              show accounts + reset windows\n` +
      `  claude-switch use <label>       switch live login now (manual)\n` +
      `  claude-switch capture           re-save the live token into the active account\n` +
      `  claude-switch remove <label>    delete an account\n` +
      `  claude-switch run [-- args]     unattended: wrap claude, auto-switch on limit\n` +
      `  claude-switch watch             headless monitor (what the service runs)\n` +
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
  const opts = { force: argv.includes('--force') };
  const positional = (dashdash >= 0 ? argv.slice(0, dashdash) : argv).filter(
    (a) => !a.startsWith('--')
  );

  switch (cmd) {
    case 'add':
      return cmdAdd(positional[1], opts);
    case 'list':
    case 'ls':
      return cmdList();
    case 'use':
    case 'switch':
      return cmdUse(positional[1]);
    case 'remove':
    case 'rm':
      return cmdRemove(positional[1]);
    case 'capture':
      return cmdCapture();
    case 'run':
      return runner.run(forwardArgs);
    case 'watch': {
      const service = require('../src/service');
      return service.watch();
    }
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
