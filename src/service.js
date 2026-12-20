'use strict';

/**
 * Headless watch mode + the launchd user agent that keeps it running.
 *
 * `watch()` is a background monitor: it never wraps a child `claude`. It polls
 * the per-session rate samples, keeps the shared keychain login converged via
 * the reconciler, and when any live session reports its window exhausted it
 * marks the active account, swaps to an available one, and (best-effort) types
 * a resume message into the live sessions so they keep working.
 *
 * `serviceInstall/Uninstall/Status` manage a permanent per-user launchd agent so
 * the watcher survives logout and reboots. No secret value is ever logged.
 */

const fs = require('fs');
const path = require('path');
const cfg = require('./config');
const vault = require('./vault');
const swap = require('./swap');
const detect = require('./detect');
const estimate = require('./estimate');
const notify = require('./notify');
const health = require('./health');
const busyMod = require('./busy');
const {
  log,
  nowMs,
  fmtWhen,
  readJsonOrNull,
  writeJsonLocked,
  ensureSwitchHome,
  run,
} = require('./util');

const LABEL = 'com.claude-switch.watch';
const BIN = path.resolve(__dirname, '..', 'bin', 'claude-switch.js');

// --- small helpers ---------------------------------------------------------

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Mirror a log line to both the switch log and stderr (launchd captures it). */
function logBoth(msg) {
  log(msg);
  try {
    process.stderr.write(`[${new Date().toISOString()}] ${msg}\n`);
  } catch (_) {
    /* ignore a broken stderr */
  }
}

/** True if a pid is alive (EPERM still means it exists but is not ours to signal). */
function isAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

/** Read and parse every *.json rate sample in `dir`. Missing dir yields []. */
function readSamples(dir) {
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch (_) {
    return [];
  }
  const out = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    try {
      const obj = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
      if (obj && typeof obj === 'object') {
        obj.__file = path.join(dir, name);
        out.push(obj);
      }
    } catch (_) {
      /* skip a half-written or malformed sample */
    }
  }
  return out;
}

// pid -> { at, startMs }; short cache so we do not shell out to `ps` per tick.
const startCache = new Map();

/**
 * Approximate start time (epoch ms) of a process via `ps -o etime=`.
 * Formats: mm:ss, hh:mm:ss, dd-hh:mm:ss. Null when unknown or the pid is gone.
 */
function processStartMs(pid, now = nowMs()) {
  if (!pid) return null;
  const hit = startCache.get(pid);
  if (hit && now - hit.at < 30000) return hit.startMs;
  let startMs = null;
  const r = run('ps', ['-o', 'etime=', '-p', String(pid)]);
  if (r.status === 0) {
    const m = String(r.stdout).trim().match(/^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/);
    if (m) {
      const [, dd, hh, mm, ss] = m;
      const elapsedMs =
        ((Number(dd || 0) * 24 + Number(hh || 0)) * 3600 + Number(mm) * 60 + Number(ss)) * 1000;
      startMs = now - elapsedMs;
    }
  }
  startCache.set(pid, { at: now, startMs });
  if (startCache.size > 64) startCache.delete(startCache.keys().next().value);
  return startMs;
}

/**
 * Sessions launched before the active account was activated still report the
 * PREVIOUS login's rate windows, and acting on those cross-attributes one
 * account's exhaustion to another. Keep only samples whose reporting process
 * started after the activation floor (small slack for clock fuzz).
 */
function samplesForActiveAccount(samples, activatedAtMs, now = nowMs(), { activityAt, bornAt } = {}) {
  const floor = (activatedAtMs || 0) - 5000;
  const activity = typeof activityAt === 'function' ? activityAt : lastActivityMs;
  const born_ = typeof bornAt === 'function' ? bornAt : (pid) => processStartMs(pid, now);
  return (samples || []).filter((s) => {
    if (!s || !s.ppid) return true; // no process info: cannot attribute, keep
    // A window that already reset is an idle session's stale numbers, whatever
    // account they came from.
    const fh = s.five_hour;
    if (fh && typeof fh.resets_at === 'number' && fh.resets_at * 1000 < now) return false;
    const born = born_(s.ppid);
    if (born == null) return true; // unknown start time: keep
    if (born >= floor) return true;
    // Older session: Claude Code adopts the new keychain login on its next
    // request, so once the session has talked to the API after the activation
    // its numbers describe the ACTIVE account. The transcript's last write is
    // that evidence; without it the sample still belongs to the previous login.
    const seen = s.session_id ? activity(String(s.session_id)) : null;
    return seen != null && seen >= (activatedAtMs || 0) + 2000;
  });
}

/** Last write time (epoch ms) of a session's transcript, or null. */
function lastActivityMs(sessionId) {
  try {
    const r = busyMod.transcriptState(sessionId);
    if (!r.path) return null;
    return fs.statSync(r.path).mtimeMs;
  } catch (_) {
    return null;
  }
}

/**
 * The sample that describes the account: every live session reports the same
 * account-level windows, but a session that has not talked to the API for a
 * while still shows older (lower) numbers. Usage only rises inside a window,
 * so the highest fresh reading is the truth; ties go to the newest. Picking
 * "the newest" instead made the decision flicker between sessions and reset
 * the deferral clock every few seconds. Pure; exported for tests.
 */
function representativeSample(samples) {
  const pct = (s) => (s && s.five_hour && typeof s.five_hour.used_percentage === 'number' ? s.five_hour.used_percentage : -1);
  const sd = (s) => (s && s.seven_day && typeof s.seven_day.used_percentage === 'number' ? s.seven_day.used_percentage : -1);
  return (samples || []).reduce((best, s) => {
    if (!best) return s;
    if (pct(s) !== pct(best)) return pct(s) > pct(best) ? s : best;
    if (sd(s) !== sd(best)) return sd(s) > sd(best) ? s : best;
    return s.ts > best.ts ? s : best;
  }, null);
}

/** Remove every file in `dir` (used to drop stale samples after a swap). */
function clearDir(dir) {
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch (_) {
    return;
  }
  for (const name of names) {
    try {
      fs.unlinkSync(path.join(dir, name));
    } catch (_) {
      /* best-effort */
    }
  }
}

/**
 * Keep only samples that are still meaningful: recorded within `sampleFreshMs`
 * of `now`, and after the debounce window that follows the last swap (so we do
 * not act on the previous account's stale numbers). Pure and testable.
 */
function freshSamples(samples, now, config, lastSwapAt = 0) {
  const freshMs = (config && config.sampleFreshMs) || 30000;
  const debounce = (config && config.swapDebounceMs) || 0;
  const floor = lastSwapAt + debounce;
  return (samples || []).filter((s) => {
    if (!s || typeof s.ts !== 'number') return false;
    if (now - s.ts > freshMs) return false;
    if (s.ts <= floor) return false;
    return true;
  });
}

// --- watch loop ------------------------------------------------------------

/** Is a pid one of OUR watch processes (guards the lock against pid reuse)? */
function isWatchProcess(pid) {
  if (!isAlive(pid)) return false;
  const r = run('ps', ['-o', 'command=', '-p', String(pid)]);
  if (r.status !== 0) return true; // cannot tell: assume it is (safe side)
  return isWatchCommand(r.stdout);
}

/** Pure: does a ps command line look like `... claude-switch.js watch`? */
function isWatchCommand(cmdline) {
  const s = String(cmdline || '');
  return /claude-switch(\.js)?\b/.test(s) && /\bwatch\b/.test(s);
}

function dryRunEnabled(c) {
  return !!(c && c.dryRun) || /^(1|true|yes)$/i.test(String(process.env.CLAUDE_SWITCH_DRY_RUN || ''));
}

/**
 * Pure swap gate (exported for tests). Given the busy assessment and how long
 * the swap has already been deferred, say whether to proceed now.
 *   { proceed, reason }
 *   - nothing busy                                → proceed
 *   - a headless `claude -p` is running            → wait (never swap under it)
 *                                                    unless past headlessWaitMaxMs
 *   - interactive turns running                    → wait until the cap
 *                                                    (swapDeferMaxMs, or the
 *                                                    shorter swapDeferMaxHardMs
 *                                                    when already hard-blocked)
 */
function gateSwap({ busy, headless, deferredMs, mode, config }) {
  if (!config.swapWaitForIdle) return { proceed: true, reason: 'idle gate off' };
  if (!busy.length) return { proceed: true, reason: 'idle' };
  if (headless.length) {
    if (deferredMs >= config.headlessWaitMaxMs) {
      return { proceed: true, reason: `headless wait cap (${Math.round(deferredMs / 60000)}m) reached` };
    }
    return { proceed: false, reason: `headless claude running (${headless.map((h) => h.id).join(',')})` };
  }
  const cap = mode === 'hard' ? config.swapDeferMaxHardMs : config.swapDeferMaxMs;
  if (deferredMs >= cap) return { proceed: true, reason: `idle cap (${Math.round(cap / 1000)}s) reached` };
  return { proceed: false, reason: `${busy.length} busy session(s)` };
}

/**
 * Per-pane gate for /remote-control resends: backoff 1m, 5m, 30m, then stop;
 * and a pane where the command did not restore Remote Control under the
 * current login is left alone until the login changes again or its footer
 * changes (a retry would only type into it once a minute for nothing).
 */
function makeRcGate(st, c, now, activeId) {
  return (pane) => {
    const g = st.rcGiveUp.get(pane);
    if (g && (g.login === (activeId || '') || g.fails >= (c.rcMaxFailedLogins || 2))) return false;
    const rec = st.rcAttempts.get(pane) || { n: 0, nextAt: 0 };
    if (now < rec.nextAt) return false;
    const steps = c.rcRetryBackoffMs || [60000, 300000, 1800000];
    if (rec.n >= steps.length) return false;
    rec.nextAt = now + steps[Math.min(rec.n, steps.length - 1)];
    rec.n += 1;
    st.rcAttempts.set(pane, rec);
    return true;
  };
}

/**
 * Bookkeeping after a pass: forget backoff for panes whose footer is clean
 * again; remember panes where the command did not help (keyed by the login
 * it failed under).
 */
function settleRcAttempts(st, report, activeId) {
  let changed = false;
  for (const r of report || []) {
    if (r.action === 'skip' && r.reason === 'clean idle pane') {
      st.rcAttempts.delete(r.pane);
      if (st.rcGiveUp.delete(r.pane)) changed = true;
    }
    if (r.action === 'rc' && !r.ok && r.rcAfter === 'failed') {
      const prev = st.rcGiveUp.get(r.pane);
      const fails = prev && prev.login !== (activeId || '') ? prev.fails + 1 : prev ? prev.fails : 1;
      st.rcGiveUp.set(r.pane, { login: activeId || '', fails });
      changed = true;
    }
  }
  if (changed && st.persistRc) saveRcGiveUp(st.rcGiveUp);
}

/** The give-up map survives watcher restarts (a restart must not retype). */
function loadRcGiveUp() {
  const m = new Map();
  try {
    const obj = readJsonOrNull(cfg.rcStateFile);
    if (obj && typeof obj === 'object') {
      for (const [k, v] of Object.entries(obj)) {
        m.set(k, typeof v === 'string' ? { login: v, fails: 1 } : { login: String((v && v.login) || ''), fails: Number((v && v.fails) || 1) });
      }
    }
  } catch (_) {}
  return m;
}
function saveRcGiveUp(map) {
  try {
    writeJsonLocked(cfg.rcStateFile, Object.fromEntries(map));
  } catch (_) {}
}

/**
 * Re-run /remote-control where Claude Code dropped it. Runs right after a
 * swap and on a periodic pass (a manual /login drops RC too). Cheap: a few
 * local herdr socket calls; no-op without herdr or when disabled.
 */
function rcPass(st, c, now, { dryRun = false, force = false, deps } = {}) {
  if (!c.remoteControlReconnect) return null;
  if (!force && now - st.lastRcPassAt < c.rcReconcileIntervalMs) return null;
  st.lastRcPassAt = now;
  const activeId = vault.readActiveId() || '';
  let report = null;
  try {
    report = notify.reconnectRemoteControl({ config: c, dryRun, rcGate: makeRcGate(st, c, now, activeId), deps });
  } catch (e) {
    logBoth(`watch: rc pass error: ${e.message}`);
    return null;
  }
  if (!report) return null;
  settleRcAttempts(st, report, activeId);
  const sent = report.filter((r) => r.action === 'rc' && r.ok);
  if (sent.length) {
    logBoth(
      `watch: ${dryRun ? 'DRY RUN: would re-run' : 're-ran'} ${notify.RC_COMMAND} in ${sent.length} pane(s): ` +
        sent.map((r) => r.pane).join(', ')
    );
  }
  const gaveUp = report.filter((r) => r.action === 'rc' && !r.ok && r.rcAfter === 'failed');
  for (const r of gaveUp) {
    logBoth(`watch: ${notify.RC_COMMAND} did not restore Remote Control in ${r.pane} under "${activeId}"; leaving it alone until the login changes.`);
  }
  return report;
}

const ROUTE_MODE_LINE =
  'watch: route mode: the policy decides; the watcher does not swap. Exiting 0. ' +
  `A leftover launchd job (${LABEL}) has KeepAlive and launchd restarts it about every 10 s; ` +
  'remove it with `claude-switch service uninstall`.';

/**
 * One poll of the watch loop. Reads state through `st` (a mutable object
 * carried across ticks). Returns a small summary of what it decided, for
 * `watch --once` and tests.
 */
async function tickOnce(st, reconciler, c, deps = {}) {
  const summary = { action: 'none' };
  // Route mode (SPEC 12.2): the shared login is never rewritten by a watcher.
  if (c && c.mode === 'route') return Object.assign(summary, { action: 'route-mode' });
  const sw = deps.swap || swap;
  // A wrapped `run` holds swap authority while it is alive; stay out of its way.
  const runLock = readJsonOrNull(cfg.runLockFile);
  if (runLock && runLock.pid && isAlive(runLock.pid)) return Object.assign(summary, { action: 'run-lock' });

  // Keep the shared keychain login converged (the reconciler self-throttles).
  if (reconciler) {
    try {
      await reconciler.tick(nowMs());
    } catch (e) {
      logBoth(`watch: reconcile error: ${e.message}`);
    }
  }

  const now = nowMs();
  const dryRun = dryRunEnabled(c);

  // Periodic housekeeping: keep dormant logins alive, repair Remote Control.
  if (now - st.lastDormantCheckAt >= c.dormantCheckIntervalMs) {
    st.lastDormantCheckAt = now;
    try {
      if (!dryRun) {
        const acted = await health.keepDormantAlive(vault.load(), { now, config: c });
        if (acted.length) summary.dormant = acted;
      }
    } catch (e) {
      logBoth(`watch: dormant refresh error: ${e.message}`);
    }
  }
  rcPass(st, c, now, { dryRun });

  // Samples from another home describe another login (SPEC 12.1 item 8).
  const fresh = freshSamples(readSamples(cfg.rateDir), now, c, st.lastSwapAt).filter((s) => !s.home || s.home === 'shared');
  if (fresh.length === 0) return summary;

  const v = vault.load();
  const active = vault.activeAccount(v);
  if (!active) return summary;

  // Only sessions born after this account became active describe ITS windows.
  const attributable = samplesForActiveAccount(fresh, active.lastActivatedAt || 0, now);
  if (attributable.length === 0) return summary;

  // Newest attributable sample drives history + the estimate. Recording here
  // (the always-on watcher) is what makes prediction cross-session: every live
  // `claude`, wrapped or not, feeds this one account-attributed trend. The
  // estimate writes its own per-account file, so no vault rewrite on this hot
  // path — the loop stays cheap with thousands of accounts.
  const newest = representativeSample(attributable);
  estimate.record(active.id, newest, now);

  // Decide with the full signal set (hard / proactive-90% / burn-predicted).
  const decision = detect.decideSwitch(newest, estimate.histories(active.id, now), now);
  if (!decision.switch) {
    // Keep a pending deferral through a brief dip (a quieter sample from another
    // session) so the clock and the cap are not reset every few seconds; only a
    // sustained recovery clears it.
    if (st.deferral) {
      const pct = newest.five_hour && typeof newest.five_hour.used_percentage === 'number' ? newest.five_hour.used_percentage : '?';
      st.deferral.quietSince = st.deferral.quietSince || now;
      if (now - st.deferral.quietSince >= (c.deferGraceMs || 120000)) {
        logBoth(`watch: "${active.id}" recovered (${pct}%); swap no longer needed.`);
        st.deferral = null;
      }
    }
    return summary;
  }
  summary.decision = decision;

  const newUntil = decision.resetsAtMs || now + c.fallbackWindowMs;
  // Log the hit once per window, not on every poll while it persists.
  const changed = Math.abs((active.exhaustedUntil || 0) - newUntil) > 60000;
  active.exhaustedUntil = newUntil;
  vault.save(v);
  if (changed) {
    const label = decision.reason === 'seven_day' ? 'weekly limit' : '5h limit';
    const how =
      decision.mode === 'predicted'
        ? `predicted to cap in ~${Math.round((decision.etaMs || 0) / 60000)}m`
        : decision.mode === 'proactive'
          ? 'proactive 90%'
          : 'hard limit';
    logBoth(
      `watch: active "${active.id}" ${label} (used ${decision.blockingPct}%, ${how}). ` +
        `Frees ${fmtWhen(active.exhaustedUntil)}.`
    );
  }

  // Pick a target whose stored login actually works (dead ones are marked and
  // skipped; see health.js).
  let next = null;
  try {
    const picked = await health.ensureCandidate(v, { excludeId: active.id, now, verify: c.verifyBeforeSwap });
    next = picked.account;
    summary.checked = picked.checked;
  } catch (e) {
    logBoth(`watch: candidate check error: ${e.message}`);
    next = vault.pickNext(v, { excludeId: active.id, now });
  }
  if (!next) {
    // Nothing free yet. Park on whichever account frees SOONEST (if it beats the
    // current one by a worthwhile margin) so we resume as early as possible.
    const soonest = vault.soonestAccount(v, { excludeId: active.id });
    const actUntil = active.exhaustedUntil || Infinity;
    const gain = soonest ? actUntil - (soonest.exhaustedUntil || 0) : 0;
    if (soonest && gain > c.parkSwitchMinGainMs) {
      logBoth(
        `watch: no account free; parking on soonest-freeing "${soonest.id}" ` +
          `(frees ${fmtWhen(soonest.exhaustedUntil)}, ${Math.round(gain / 60000)}m sooner than "${active.id}").`
      );
      next = soonest;
    } else {
      if (now - st.lastNoAccountLogAt >= 60000) {
        st.lastNoAccountLogAt = now;
        const soon = vault.soonestFree(v, { excludeId: active.id });
        logBoth(
          `watch: no account available now. Soonest free: ${soon ? fmtWhen(soon) : 'unknown'}. ` +
            `Already on the soonest-freeing account.`
        );
      }
      return Object.assign(summary, { action: 'no-account' });
    }
  }
  summary.next = next.id;

  // Never break a running turn: defer while anything is mid-turn (herdr
  // "working" panes, headless `claude -p`, open-turn transcripts), up to a cap.
  const assessment = deps.assess ? deps.assess({ config: c, now }) : busyMod.assess({ config: c, now });
  if (!st.deferral || st.deferral.targetId !== next.id) {
    st.deferral = { since: now, targetId: next.id, lastLogAt: 0 };
  }
  st.deferral.quietSince = null;
  const deferredMs = now - st.deferral.since;
  const gate = gateSwap({
    busy: assessment.busy,
    headless: assessment.headless,
    deferredMs,
    mode: decision.mode,
    config: c,
  });
  summary.busy = assessment.busy;
  summary.gate = gate;
  if (!gate.proceed) {
    if (now - st.deferral.lastLogAt >= c.deferLogIntervalMs) {
      st.deferral.lastLogAt = now;
      logBoth(
        `watch: swap "${active.id}" -> "${next.id}" deferred ${Math.round(deferredMs / 1000)}s: ${gate.reason}` +
          ` [${busyMod.describe(assessment.busy)}]`
      );
    }
    return Object.assign(summary, { action: 'deferred' });
  }
  if (deferredMs > 0 && gate.reason !== 'idle') {
    logBoth(`watch: swapping after ${Math.round(deferredMs / 1000)}s of deferral: ${gate.reason}.`);
  }
  st.deferral = null;

  if (dryRun) {
    logBoth(`watch: DRY RUN: would swap "${active.id}" -> "${next.id}" now (${gate.reason}); keychain untouched.`);
    try {
      const report = notify.notifySessions(c.notifyMessage, { config: c, dryRun: true });
      logBoth(`watch: DRY RUN: notifier plan: ${notify.summarize(report)}.`);
      summary.notify = report;
    } catch (_) {}
    st.lastSwapAt = now; // debounce as if swapped, so a dry run does not spin
    return Object.assign(summary, { action: 'dry-run' });
  }

  try {
    await sw.applyAccount(v, next.id);
  } catch (e) {
    logBoth(`watch: swap to "${next.id}" FAILED: ${e.message}`);
    return Object.assign(summary, { action: 'swap-failed', error: e.message });
  }
  st.lastSwapAt = nowMs();
  // Drop every stale sample so the fresh account is not judged by old numbers.
  clearDir(cfg.rateDir);

  if (c.notifyOnSwap) {
    try {
      const report = notify.notifySessions(c.notifyMessage, { config: c, rcGate: makeRcGate(st, c, nowMs(), next.id) });
      logBoth(`watch: swapped to "${next.id}"; notifier: ${notify.summarize(report)}.`);
      summary.notify = report;
    } catch (e) {
      logBoth(`watch: swapped to "${next.id}"; notify error: ${e.message}`);
    }
  } else {
    logBoth(`watch: swapped to "${next.id}".`);
  }
  // Claude Code notices the new login within seconds and drops Remote Control;
  // the next periodic pass repairs it. Force one pass soon after the swap.
  st.lastRcPassAt = nowMs() - c.rcReconcileIntervalMs + 15000;
  return Object.assign(summary, { action: 'swapped' });
}

function freshState() {
  return {
    lastSwapAt: 0,
    lastNoAccountLogAt: 0,
    lastDormantCheckAt: 0,
    lastRcPassAt: 0,
    deferral: null,
    rcAttempts: new Map(),
    rcGiveUp: new Map(),
    persistRc: false,
  };
}

/** The headless monitor loop. Installed as the launchd agent's entry point. */
async function watch({ once = false, dryRun = false } = {}) {
  const c = cfg.config();
  if (dryRun) c.dryRun = true;
  ensureSwitchHome();

  if (c.mode === 'route') {
    // Logged once per day, not once per launchd respawn.
    const mark = path.join(cfg.switchHome, 'route-mode-watch.json');
    let prev = null;
    try {
      prev = readJsonOrNull(mark);
    } catch (_) {}
    if (!prev || !prev.at || nowMs() - prev.at > 24 * 3600 * 1000) {
      logBoth(ROUTE_MODE_LINE);
      try {
        writeJsonLocked(mark, { at: nowMs() });
      } catch (_) {}
    }
    if (once) return { action: 'route-mode' };
    process.exit(0);
    return;
  }

  if (once) {
    // A single evaluated tick (used for proofs and debugging). Does not take
    // the lock; with --dry-run it never touches the keychain.
    const st = freshState();
    st.lastDormantCheckAt = nowMs(); // one tick: skip the dormant sweep
    const reconciler = c.dryRun ? null : safeReconciler();
    const summary = await tickOnce(st, reconciler, c);
    return summary;
  }

  // Single instance: refuse to start if a live watcher already holds the lock.
  // The pid is checked against its command line, so a reused pid (some other
  // process that inherited the number after a reboot) cannot block us.
  const existing = readJsonOrNull(cfg.watchLockFile);
  if (existing && existing.pid && existing.pid !== process.pid && isWatchProcess(existing.pid)) {
    logBoth(`watch: already running (pid ${existing.pid}); exiting.`);
    process.exit(1);
    return;
  }
  writeJsonLocked(cfg.watchLockFile, { pid: process.pid, ts: nowMs() });

  let released = false;
  const releaseLock = () => {
    if (released) return;
    released = true;
    try {
      const cur = readJsonOrNull(cfg.watchLockFile);
      if (cur && cur.pid === process.pid) fs.unlinkSync(cfg.watchLockFile);
    } catch (_) {
      /* best-effort */
    }
  };
  let stopped = false;
  const onSignal = (sig) => {
    stopped = true;
    logBoth(`watch: received ${sig}, exiting.`);
    releaseLock();
    process.exit(0);
  };
  process.on('exit', releaseLock);
  process.on('SIGINT', () => onSignal('SIGINT'));
  process.on('SIGTERM', () => onSignal('SIGTERM'));

  const reconciler = safeReconciler();
  const st = freshState();
  st.rcGiveUp = loadRcGiveUp();
  st.persistRc = true;
  logBoth(
    `watch: started (pid ${process.pid}). poll=${c.pollIntervalMs}ms idle-gate=${c.swapWaitForIdle ? 'on' : 'off'}` +
      ` verify=${c.verifyBeforeSwap ? 'on' : 'off'} rc=${c.remoteControlReconnect ? 'on' : 'off'}${dryRunEnabled(c) ? ' DRY RUN' : ''}`
  );

  while (!stopped) {
    try {
      await tickOnce(st, reconciler, c);
    } catch (e) {
      logBoth(`watch: tick error: ${e.message}`);
    }
    await delay(c.pollIntervalMs);
  }
  releaseLock();
}

/** The reconciler lives in a sibling module; degrade gracefully if it is absent. */
function safeReconciler() {
  try {
    return require('./reconcile').createReconciler({});
  } catch (e) {
    logBoth(`watch: reconciler unavailable (${e.message}); continuing without it.`);
    return null;
  }
}

// --- launchd agent management ----------------------------------------------

/** Absolute path to the per-user LaunchAgents plist. */
function plistPath() {
  return path.join(cfg.home, 'Library', 'LaunchAgents', `${LABEL}.plist`);
}

/** Render the launchd user-agent plist. Pure so it can be asserted in tests. */
function renderPlist({ execPath, binPath, uid, home, logFile }) {
  const args = [execPath, binPath, 'watch'];
  const argXml = args.map((a) => `    <string>${a}</string>`).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${argXml}
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${logFile}</string>
  <key>StandardErrorPath</key>
  <string>${logFile}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin</string>
    <key>HOME</key>
    <string>${home}</string>
  </dict>
  <key>ProcessType</key>
  <string>Background</string>
</dict>
</plist>
`;
}

/** The plist text serviceInstall writes (exported for tests). */
function servicePlistXml(uid = process.getuid()) {
  return renderPlist({
    execPath: require('./util').stableNodePath(),
    binPath: BIN,
    uid,
    home: cfg.home,
    logFile: cfg.serviceLogFile,
  });
}

/** Write the plist and (re)load the agent so the watcher runs permanently. */
function serviceInstall() {
  const uid = process.getuid();
  const file = plistPath();
  const xml = servicePlistXml(uid);
  ensureSwitchHome();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, xml, { mode: 0o644 });
  try {
    fs.chmodSync(file, 0o644);
  } catch (_) {
    /* best-effort */
  }

  const domain = `gui/${uid}`;
  const target = `${domain}/${LABEL}`;
  run('launchctl', ['bootout', target]); // ignore failures (may not be loaded)
  const boot = run('launchctl', ['bootstrap', domain, file]);
  const kick = run('launchctl', ['kickstart', '-k', target]);

  process.stdout.write(
    `Installed watch service.\n  label: ${LABEL}\n  plist: ${file}\n  log:   ${cfg.serviceLogFile}\n`
  );
  if (boot.status !== 0 && (boot.stderr || '').trim()) {
    process.stdout.write(`  bootstrap: ${boot.stderr.trim()}\n`);
  }
  if (kick.status !== 0 && (kick.stderr || '').trim()) {
    process.stdout.write(`  kickstart: ${kick.stderr.trim()}\n`);
  }
  return { plistPath: file, label: LABEL };
}

/** Unload the agent and delete its plist. */
function serviceUninstall() {
  const uid = process.getuid();
  const target = `gui/${uid}/${LABEL}`;
  const file = plistPath();
  run('launchctl', ['bootout', target]); // ignore failures
  let removed = false;
  try {
    fs.unlinkSync(file);
    removed = true;
  } catch (_) {
    /* already gone */
  }
  process.stdout.write(
    `Uninstalled watch service.\n  label: ${LABEL}\n  plist: ${file}${
      removed ? ' (removed)' : ' (not present)'
    }\n`
  );
  return { removed };
}

/** Print a one-line status plus the tail of the service log. Always exits 0. */
function serviceStatus() {
  const uid = process.getuid();
  const target = `gui/${uid}/${LABEL}`;
  const r = run('launchctl', ['print', target]);
  let state = null;
  let pid = null;
  if (r.status === 0) {
    const ms = r.stdout.match(/state\s*=\s*(\S+)/);
    if (ms) state = ms[1];
    const mp = r.stdout.match(/pid\s*=\s*(\d+)/);
    if (mp) pid = mp[1];
    process.stdout.write(
      `Watch service: ${state || 'loaded'}${pid ? ` (pid ${pid})` : ''}.\n`
    );
  } else {
    process.stdout.write('Watch service: not loaded.\n');
  }

  try {
    const raw = fs.readFileSync(cfg.serviceLogFile, 'utf8');
    const lines = raw.split(/\r?\n/).filter((l) => l.length);
    const tail = lines.slice(-5);
    if (tail.length) {
      process.stdout.write('Recent log:\n');
      for (const l of tail) process.stdout.write(`  ${l}\n`);
    }
  } catch (_) {
    /* no log yet */
  }
  return { state, pid };
}

module.exports = {
  watch,
  serviceInstall,
  serviceUninstall,
  serviceStatus,
  tickOnce,
  // exported for tests / reuse
  freshSamples,
  renderPlist,
  servicePlistXml,
  readSamples,
  gateSwap,
  isWatchCommand,
  freshState,
  samplesForActiveAccount,
  rcPass,
  representativeSample,
};
