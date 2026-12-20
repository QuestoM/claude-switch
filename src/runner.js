'use strict';

/**
 * `claude-switch run` — the unattended loop.
 *
 * 1. Install the statusLine relay (it stays installed permanently; other
 *    sessions rely on it too).
 * 2. Launch `claude` as a child with the real TTY (full TUI works).
 * 3. Watch this child's own rate samples in ~/.claude-switch/rate/. When the
 *    active account's window crosses the threshold, record its exact reset
 *    time, pick the next AVAILABLE account, stop `claude`, swap creds, and
 *    relaunch on the new account (resuming the conversation where possible).
 * 4. A background reconciler keeps the live login and the vault in agreement
 *    even while other Claude Code sessions are alive, so a stale session cannot
 *    strand the login.
 * 5. If the user quits `claude` themselves, exit.
 *
 * No PTY / native module needed: the trigger comes from the relay's per-session
 * sample files, not from scraping the child's stdout.
 */

const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const cfg = require('./config');
const vault = require('./vault');
const swap = require('./swap');
const creds = require('./creds');
const detect = require('./detect');
const estimate = require('./estimate');
const statusline = require('./statusline');
const { createReconciler } = require('./reconcile');
const { log, nowMs, fmtWhen, readJsonOrNull, writeJsonLocked, ensureSwitchHome } = require('./util');

const SESSION_FORWARD_FLAGS = ['-c', '--continue', '-r', '--resume', '-p', '--print'];
const RESUME_FAST_FAIL_MS = 5000;

function banner(msg) {
  const line = '─'.repeat(Math.min(60, msg.length + 4));
  process.stderr.write(`\n\x1b[36m${line}\n  ${msg}\n${line}\x1b[0m\n`);
}

/** True if the user already asked to continue/resume/print a session. */
function userForwardsSession(args) {
  return args.some((a) => SESSION_FORWARD_FLAGS.includes(a));
}

// --- Single-runner lock ----------------------------------------------------

/** Refuse to start if another live runner holds the lock; take it otherwise. */
function acquireRunLock() {
  ensureSwitchHome();
  const existing = readJsonOrNull(cfg.runLockFile);
  if (existing && typeof existing.pid === 'number' && existing.pid !== process.pid) {
    let alive = false;
    try {
      process.kill(existing.pid, 0);
      alive = true;
    } catch (e) {
      alive = e && e.code === 'EPERM'; // exists but not ours to signal
    }
    if (alive) {
      process.stderr.write(
        `Another \`claude-switch run\` is already active (pid ${existing.pid}). ` +
          `Only one runner may drive the login at a time.\n`
      );
      process.exit(1);
    }
    log(`run: overwriting a stale lock from dead pid ${existing.pid}.`);
  }
  writeJsonLocked(cfg.runLockFile, { pid: process.pid, ts: nowMs() });
}

function releaseRunLock() {
  try {
    const existing = readJsonOrNull(cfg.runLockFile);
    if (existing && existing.pid === process.pid) fs.unlinkSync(cfg.runLockFile);
  } catch (_) {
    /* best-effort */
  }
}

// --- Per-child rate sampling ------------------------------------------------

// pid -> { at, ppid }; cached briefly so we do not shell out to `ps` per poll.
const ppidCache = new Map();

/** Parent pid of `pid` via `ps`, cached for 30 seconds. Null if unknown. */
function parentPidOf(pid) {
  if (!pid) return null;
  const now = nowMs();
  const hit = ppidCache.get(pid);
  if (hit && now - hit.at < 30000) return hit.ppid;
  let ppid = null;
  try {
    const r = spawnSync('ps', ['-o', 'ppid=', '-p', String(pid)], { encoding: 'utf8' });
    if (r.status === 0) {
      const n = parseInt(String(r.stdout).trim(), 10);
      if (Number.isFinite(n)) ppid = n;
    }
  } catch (_) {
    /* ps unavailable — treat as unknown */
  }
  ppidCache.set(pid, { at: now, ppid });
  return ppid;
}

/**
 * Newest fresh rate sample that belongs to our child. A sample belongs to the
 * child when the reporting process is the child itself or a descendant one hop
 * down (the status line command runs under the `claude` process). Samples from
 * unrelated sessions are ignored — reacting to those was the false-trigger bug.
 */
function readChildSample(childPid, c) {
  let names;
  try {
    names = fs.readdirSync(cfg.rateDir);
  } catch (_) {
    return null;
  }
  const now = nowMs();
  let best = null;
  for (const n of names) {
    if (!n.endsWith('.json') || n.startsWith('.')) continue;
    let s;
    try {
      s = readJsonOrNull(path.join(cfg.rateDir, n));
    } catch (_) {
      continue;
    }
    if (!s || typeof s.ts !== 'number') continue;
    if (s.home && s.home !== 'shared') continue; // another home's login (SPEC 12.1 item 8)
    if (now - s.ts > c.sampleFreshMs) continue; // stale
    const spid = s.ppid;
    const belongs = spid === childPid || parentPidOf(spid) === childPid;
    if (!belongs) continue;
    if (!best || s.ts > best.ts) best = s;
  }
  return best;
}

/** Remove every per-session sample so the fresh account starts a clean epoch. */
function clearRateDir() {
  try {
    for (const n of fs.readdirSync(cfg.rateDir)) {
      try {
        fs.unlinkSync(path.join(cfg.rateDir, n));
      } catch (_) {}
    }
  } catch (_) {
    /* directory may not exist yet */
  }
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

async function run(forwardArgs, deps = {}) {
  // Route mode (SPEC 12.2): `run` no longer swaps; it is the launcher.
  if (cfg.config().mode === 'route') return (deps.exec || require('./exec')).main(forwardArgs);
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

  acquireRunLock();

  // Legacy single-file relay target: nothing writes it anymore, clean it up.
  try {
    fs.unlinkSync(cfg.rateFile);
  } catch (_) {}

  const c = cfg.config();
  statusline.install(); // idempotent; the relay stays installed permanently
  log(`run: started. active="${v.activeId}", accounts=${v.accounts.length}, policy=${c.selectionPolicy}`);

  let stopped = false;
  let lastSwapAt = 0;
  let swapInProgress = false;

  // One reconciler for the whole run so its throttle/cache persists across
  // relaunches. It defers while we are actively swapping.
  const reconciler = createReconciler({
    getActiveIntent: () => ({ swapping: swapInProgress }),
  });
  let reconcileBusy = false;
  function pumpReconciler() {
    if (reconcileBusy) return;
    reconcileBusy = true;
    Promise.resolve()
      .then(() => reconciler.tick())
      .catch((e) => log(`reconcile: tick error: ${e.message}`))
      .finally(() => {
        reconcileBusy = false;
      });
  }

  const cleanup = () => {
    releaseRunLock();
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

  // One launch → resolves with { pendingSwapId, code, sig } when the child exits.
  function launchOnce(launchArgs) {
    return new Promise((resolve) => {
      const vv = vault.load();
      const active = vault.activeAccount(vv);
      banner(`claude-switch → running as "${active.id}" (${creds.identityLabel(active.identity)})`);

      // Export the re-entry guard so a nested `claude` inside this session
      // runs the plain binary instead of spawning another wrapped runner.
      const childEnv = Object.assign({}, process.env, { CLAUDE_SWITCH_ACTIVE: '1' });
      const child = spawn(c.claudeCommand, launchArgs, { stdio: 'inherit', env: childEnv });
      let pendingSwapId = null;

      const timer = setInterval(() => {
        // The reconciler runs every tick (it self-throttles) so the login stays
        // stable even while other sessions are alive.
        pumpReconciler();

        if (stopped || pendingSwapId) return;
        // Debounce right after a swap so we don't act on the old account's stale state.
        if (nowMs() - lastSwapAt < c.swapDebounceMs) return;

        const state = readChildSample(child.pid, c);
        if (!state) return;
        if (state.ts && state.ts < lastSwapAt) return; // stale (pre-swap) sample

        const v2 = vault.load();
        const act = vault.activeAccount(v2);
        if (!act) return;
        // Feed the cross-session history + estimate, then decide with the full
        // signal set (hard / proactive-90% / burn-predicted).
        const nowTs = nowMs();
        // Estimate persists to its own per-account file — no vault rewrite here,
        // so the idle hot path stays cheap no matter how many accounts exist.
        estimate.record(act.id, state, nowTs);
        const decision = detect.decideSwitch(state, estimate.histories(act.id, nowTs), nowTs);
        if (!decision.switch) return;
        act.exhaustedUntil = decision.resetsAtMs || nowTs + c.fallbackWindowMs;
        vault.save(v2); // state actually changed → persist the vault
        const label = decision.reason === 'seven_day' ? 'weekly limit' : '5h limit';
        const how =
          decision.mode === 'predicted'
            ? `predicted to cap in ~${Math.round((decision.etaMs || 0) / 60000)}m`
            : decision.mode === 'proactive'
              ? 'proactive 90%'
              : 'hard limit';
        log(
          `Active "${act.id}" ${label} (used ${decision.blockingPct}%, ${how}). Frees ${fmtWhen(act.exhaustedUntil)}.`
        );

        let next = vault.pickNext(v2, { excludeId: act.id });
        if (!next) {
          // Nothing free yet. Park on whichever account frees SOONEST (if it
          // beats the current one by a worthwhile margin) so we resume the
          // moment a window opens instead of sitting on the latest-freeing one.
          const soonest = vault.soonestAccount(v2, { excludeId: act.id });
          const actUntil = act.exhaustedUntil || Infinity;
          const gain = soonest ? actUntil - (soonest.exhaustedUntil || 0) : 0;
          if (soonest && gain > c.parkSwitchMinGainMs) {
            log(
              `No account free; parking on soonest-freeing "${soonest.id}" ` +
                `(frees ${fmtWhen(soonest.exhaustedUntil)}, ${Math.round(gain / 60000)}m before "${act.id}").`
            );
            next = soonest;
          } else {
            log(
              `No account available now. Soonest free: ${
                soonest ? fmtWhen(soonest.exhaustedUntil) : 'unknown'
              }. Already on the soonest-freeing account; staying on "${act.id}".`
            );
            // Don't kill — this account frees first, so it's the best place to wait.
            return;
          }
        }

        pendingSwapId = next.id;
        swapInProgress = true;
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
  let nextArgs = forwardArgs;
  let resumeAttempt = false; // is nextArgs a post-swap --continue relaunch?
  // eslint-disable-next-line no-constant-condition
  while (!stopped) {
    const spawnedAt = nowMs();
    const { pendingSwapId, launchError, code } = await launchOnce(nextArgs);
    if (launchError) {
      cleanup();
      process.exit(1);
    }
    if (!pendingSwapId) {
      // The child exited without a pending swap. If this was a resume relaunch
      // that failed fast (a cwd with no prior conversation makes --continue
      // fail), fall back to a plain launch once.
      if (resumeAttempt && code && code !== 0 && nowMs() - spawnedAt < RESUME_FAST_FAIL_MS) {
        log(`Resume relaunch exited ${code} within 5s; relaunching without --continue.`);
        nextArgs = forwardArgs;
        resumeAttempt = false;
        continue;
      }
      log('run: child exited with no pending swap — done.');
      break;
    }
    // Perform the swap, then relaunch.
    try {
      const v3 = vault.load();
      await swap.applyAccount(v3, pendingSwapId);
      lastSwapAt = nowMs();
      swapInProgress = false;
      // Fresh epoch: clear every session's stale samples so the new account
      // isn't judged by old numbers.
      clearRateDir();
      try {
        fs.unlinkSync(cfg.rateFile);
      } catch (_) {}

      // Resume the interrupted conversation unless the user already drives the
      // session themselves.
      if (userForwardsSession(forwardArgs)) {
        nextArgs = forwardArgs;
        resumeAttempt = false;
      } else {
        nextArgs = ['--continue', c.childResumeMessage, ...forwardArgs];
        resumeAttempt = true;
      }
      if (c.notifyOnSwap) {
        log(`notify: ${c.notifyMessage}`);
        banner(c.notifyMessage);
      }
    } catch (e) {
      swapInProgress = false;
      process.stderr.write(`Swap failed: ${e.message}\n`);
      log(`Swap to "${pendingSwapId}" FAILED: ${e.message}`);
      break;
    }
  }

  cleanup();
}

module.exports = { run };
