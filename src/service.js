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
    process.stderr.write(msg + '\n');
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
function samplesForActiveAccount(samples, activatedAtMs, now = nowMs()) {
  const floor = (activatedAtMs || 0) - 5000;
  return (samples || []).filter((s) => {
    if (!s || !s.ppid) return true; // no process info: cannot attribute, keep
    const born = processStartMs(s.ppid, now);
    if (born == null) return true; // unknown start time: keep
    return born >= floor;
  });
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

/**
 * One poll of the watch loop. Reads state through `st` (a mutable object with
 * lastSwapAt / lastNoAccountLogAt) so the caller can carry it across ticks.
 */
async function tickOnce(st, reconciler, c) {
  // A wrapped `run` holds swap authority while it is alive; stay out of its way.
  const runLock = readJsonOrNull(cfg.runLockFile);
  if (runLock && runLock.pid && isAlive(runLock.pid)) return;

  // Keep the shared keychain login converged (the reconciler self-throttles).
  if (reconciler) {
    try {
      await reconciler.tick(nowMs());
    } catch (e) {
      logBoth(`watch: reconcile error: ${e.message}`);
    }
  }

  const now = nowMs();
  const fresh = freshSamples(readSamples(cfg.rateDir), now, c, st.lastSwapAt);
  if (fresh.length === 0) return;

  const v = vault.load();
  const active = vault.activeAccount(v);
  if (!active) return;

  // Only sessions born after this account became active describe ITS windows.
  const attributable = samplesForActiveAccount(fresh, active.lastActivatedAt || 0, now);
  if (attributable.length === 0) return;

  // Newest attributable sample drives history + the estimate. Recording here
  // (the always-on watcher) is what makes prediction cross-session: every live
  // `claude`, wrapped or not, feeds this one account-attributed trend. The
  // estimate writes its own per-account file, so no vault rewrite on this hot
  // path — the loop stays cheap with thousands of accounts.
  const newest = attributable.reduce((a, b) => (b.ts > a.ts ? b : a));
  estimate.record(active.id, newest, now);

  // Decide with the full signal set (hard / proactive-90% / burn-predicted).
  const decision = detect.decideSwitch(newest, estimate.histories(active.id, now), now);
  if (!decision.switch) return;

  const newUntil = decision.resetsAtMs || now + c.fallbackWindowMs;
  // Log the hit once per window, not on every poll while it persists.
  const changed = Math.abs((active.exhaustedUntil || 0) - newUntil) > 60000;
  active.exhaustedUntil = newUntil;
  vault.save(v);
  if (changed) {
    const label =
      decision.reason === 'seven_day' ? 'weekly limit' : '5h limit';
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

  let next = vault.pickNext(v, { excludeId: active.id });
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
      return;
    }
  }

  try {
    swap.applyAccount(v, next.id);
  } catch (e) {
    logBoth(`watch: swap to "${next.id}" FAILED: ${e.message}`);
    return;
  }
  st.lastSwapAt = nowMs();
  // Drop every stale sample so the fresh account is not judged by old numbers.
  clearDir(cfg.rateDir);

  if (c.notifyOnSwap) {
    try {
      const report = notify.notifySessions(c.notifyMessage, { excludePids: [] });
      const sent = report.filter((r) => r.ok).length;
      logBoth(`watch: swapped to "${next.id}"; notified ${sent}/${report.length} live session(s).`);
    } catch (e) {
      logBoth(`watch: swapped to "${next.id}"; notify error: ${e.message}`);
    }
  } else {
    logBoth(`watch: swapped to "${next.id}".`);
  }
}

/** The headless monitor loop. Installed as the launchd agent's entry point. */
async function watch() {
  const c = cfg.config();
  ensureSwitchHome();

  // Single instance: refuse to start if a live watcher already holds the lock.
  const existing = readJsonOrNull(cfg.watchLockFile);
  if (existing && existing.pid && existing.pid !== process.pid && isAlive(existing.pid)) {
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

  // The reconciler lives in a sibling module; degrade gracefully if it is absent.
  let reconciler = null;
  try {
    reconciler = require('./reconcile').createReconciler({});
  } catch (e) {
    logBoth(`watch: reconciler unavailable (${e.message}); continuing without it.`);
  }

  const st = { lastSwapAt: 0, lastNoAccountLogAt: 0 };
  logBoth(`watch: started (pid ${process.pid}). poll=${c.pollIntervalMs}ms`);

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

/** Write the plist and (re)load the agent so the watcher runs permanently. */
function serviceInstall() {
  const uid = process.getuid();
  const file = plistPath();
  const xml = renderPlist({
    execPath: process.execPath,
    binPath: BIN,
    uid,
    home: cfg.home,
    logFile: cfg.serviceLogFile,
  });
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
  // exported for tests / reuse
  freshSamples,
  renderPlist,
  readSamples,
};
