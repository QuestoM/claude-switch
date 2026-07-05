'use strict';

/**
 * `claude-switch run` — the unattended loop.
 *
 * 1. Install the statusLine relay (reversibly).
 * 2. Launch `claude` as a child with the real TTY (full TUI works).
 * 3. Watch ~/.claude-switch/ratelimit.json (written by the relay). When the
 *    active account's 5-hour window crosses the threshold, record its exact
 *    reset time, pick the next AVAILABLE account, stop `claude`, swap creds,
 *    and relaunch on the new account.
 * 4. If the user quits `claude` themselves, exit and restore the statusLine.
 *
 * No PTY / native module needed: the trigger comes from the relay's state
 * file, not from scraping the child's stdout.
 */

const { spawn } = require('child_process');
const fs = require('fs');
const cfg = require('./config');
const vault = require('./vault');
const swap = require('./swap');
const creds = require('./creds');
const detect = require('./detect');
const statusline = require('./statusline');
const { log, nowMs, fmtWhen, readJsonOrNull } = require('./util');

function banner(msg) {
  const line = '─'.repeat(Math.min(60, msg.length + 4));
  process.stderr.write(`\n\x1b[36m${line}\n  ${msg}\n${line}\x1b[0m\n`);
}

/** Make sure we know which account is live; infer from identity if possible. */
function ensureActive(v) {
  if (vault.activeAccount(v)) return;
  let liveId = null;
  try {
    const live = creds.readIdentity();
    if (live) {
      const match = v.accounts.find(
        (a) =>
          a.identity &&
          (a.identity.accountUuid === live.accountUuid ||
            a.identity.emailAddress === live.emailAddress)
      );
      if (match) liveId = match.id;
    }
  } catch (_) {}
  if (liveId) {
    v.activeId = liveId;
    vault.save(v);
    log(`Inferred active account: "${liveId}".`);
  }
}

async function run(forwardArgs) {
  const v = vault.load();
  if (v.accounts.length === 0) {
    process.stderr.write(
      'No accounts registered. Log in with `claude`, then `claude-switch add <label>`.\n'
    );
    process.exit(1);
  }
  ensureActive(v);
  if (!vault.activeAccount(v)) {
    process.stderr.write(
      'Cannot tell which account is currently live. Run `claude-switch use <label>` once to set it.\n'
    );
    process.exit(1);
  }
  if (v.accounts.length < 2) {
    process.stderr.write(
      '⚠ Only one account registered — nothing to switch to. Add more with `claude-switch add`.\n'
    );
  }

  const c = cfg.config();
  statusline.install();
  log(`run: started. active="${v.activeId}", accounts=${v.accounts.length}, policy=${c.selectionPolicy}`);

  let stopped = false;
  let lastSwapAt = 0;

  const cleanup = () => {
    try {
      statusline.uninstall();
    } catch (e) {
      log(`cleanup: statusline restore failed: ${e.message}`);
    }
  };
  const onSignal = (sig) => {
    stopped = true;
    log(`run: received ${sig}, exiting.`);
    cleanup();
    process.exit(0);
  };
  process.on('SIGINT', () => onSignal('SIGINT'));
  process.on('SIGTERM', () => onSignal('SIGTERM'));
  process.on('exit', cleanup);

  // One launch → resolves with { pendingSwapId } when the child exits.
  function launchOnce() {
    return new Promise((resolve) => {
      const vv = vault.load();
      const active = vault.activeAccount(vv);
      banner(`claude-switch → running as "${active.id}" (${creds.identityLabel(active.identity)})`);

      const child = spawn(c.claudeCommand, forwardArgs, { stdio: 'inherit' });
      let pendingSwapId = null;

      const timer = setInterval(() => {
        if (stopped || pendingSwapId) return;
        // Debounce right after a swap so we don't act on the old account's stale state.
        if (nowMs() - lastSwapAt < c.swapDebounceMs) return;

        const state = readJsonOrNull(cfg.rateFile);
        if (!state) return;
        if (state.ts && state.ts < lastSwapAt) return; // stale (pre-swap) sample

        const { exhausted, resetsAtMs, blockingPct, reason } = detect.evaluateRateState(state);
        if (!exhausted) return;

        const v2 = vault.load();
        const act = vault.activeAccount(v2);
        if (!act) return;
        act.exhaustedUntil = resetsAtMs || nowMs() + c.fallbackWindowMs;
        vault.save(v2);
        const label = reason === 'seven_day' ? 'weekly limit' : reason === 'five_hour' ? '5h limit' : `${reason} limit`;
        log(
          `Active "${act.id}" hit ${label} (used ${blockingPct}%). Frees ${fmtWhen(act.exhaustedUntil)}.`
        );

        const next = vault.pickNext(v2, { excludeId: act.id });
        if (!next) {
          const soon = vault.soonestFree(v2, { excludeId: act.id });
          log(
            `No account available now. Soonest free: ${soon ? fmtWhen(soon) : 'unknown'}. ` +
              `Staying on "${act.id}"; Claude Code will show its own limit message.`
          );
          // Don't kill — let the user keep whatever they can until a window frees.
          return;
        }

        pendingSwapId = next.id;
        banner(
          `Limit hit on "${act.id}" — switching to "${next.id}" (${creds.identityLabel(next.identity)})`
        );
        // Stop the child; the swap happens once it exits.
        try {
          child.kill('SIGTERM');
        } catch (_) {}
        setTimeout(() => {
          try {
            child.kill('SIGKILL');
          } catch (_) {}
        }, 4000);
      }, c.pollIntervalMs);

      child.on('error', (e) => {
        clearInterval(timer);
        process.stderr.write(`Failed to launch "${c.claudeCommand}": ${e.message}\n`);
        resolve({ pendingSwapId: null, launchError: true });
      });
      child.on('exit', (code, sig) => {
        clearInterval(timer);
        resolve({ pendingSwapId, code, sig });
      });
    });
  }

  // Main loop.
  // eslint-disable-next-line no-constant-condition
  while (!stopped) {
    const { pendingSwapId, launchError } = await launchOnce();
    if (launchError) {
      cleanup();
      process.exit(1);
    }
    if (!pendingSwapId) {
      // User quit Claude Code normally.
      log('run: child exited with no pending swap — done.');
      break;
    }
    // Perform the swap, then relaunch.
    try {
      const v3 = vault.load();
      swap.applyAccount(v3, pendingSwapId);
      lastSwapAt = nowMs();
      // Clear stale rate state so the fresh account isn't judged by old numbers.
      try {
        fs.unlinkSync(cfg.rateFile);
      } catch (_) {}
    } catch (e) {
      process.stderr.write(`Swap failed: ${e.message}\n`);
      log(`Swap to "${pendingSwapId}" FAILED: ${e.message}`);
      break;
    }
  }

  cleanup();
}

module.exports = { run };
